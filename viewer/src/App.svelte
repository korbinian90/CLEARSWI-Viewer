<script lang="ts">
  // CLEAR-SWI viewer shell. Folder pick -> classify NIfTI outputs -> display a
  // selected output in NiiVue. When a multi-echo combined magnitude + phase are
  // present, the right panel drives a live client-side SWI recomputation.
  import {
    classify,
    OUTPUT_CATALOG,
    OUTPUT_GROUPS,
    type ClassifiedOutput,
    type OutputKind,
  } from "./ingest/classify";
  import { parseNifti, type NiftiVolume } from "./ingest/nifti";
  import { type SwiParams } from "./processing/swi";
  import RecomputeWorker from "./processing/recompute.worker?worker&inline";
  import BrainView, { type PickedLocation } from "./ui/BrainView.svelte";
  import OutputList from "./ui/OutputList.svelte";
  import ParamPanel from "./ui/ParamPanel.svelte";
  import RoiStats, { type Roi } from "./ui/RoiStats.svelte";
  import VersionBadge from "./ui/VersionBadge.svelte";

  // ---- ingestion state -----------------------------------------------------
  let folderName = $state<string | null>(null);
  let outputs = $state<ClassifiedOutput[]>([]);
  let error = $state<string | null>(null);
  let loading = $state(false);

  // First file per matched catalogue id; NIfTI files matching no kind.
  const presentMap = $derived.by(() => {
    const m = new Map<string, ClassifiedOutput>();
    for (const o of outputs) {
      if (o.kind && !m.has(o.kind.id)) m.set(o.kind.id, o);
    }
    return m;
  });
  const presentIds = $derived(new Set(presentMap.keys()));
  const unmatched = $derived(outputs.filter((o) => !o.kind));

  // ---- display state -------------------------------------------------------
  let selectedKey = $state<string | null>(null);
  let availableColormaps = $state<string[]>([]);
  let colormapOverride = $state(""); // "" = use the output's default
  let smooth = $state(false);
  let location = $state<PickedLocation | null>(null);

  let roi = $state<Roi>({
    enabled: false,
    x0: 0,
    x1: 0,
    y0: 0,
    y1: 0,
    z0: 0,
    z1: 0,
  });

  // What BrainView renders, plus the parsed 3D data behind it (for ROI stats).
  let activeFile = $state<File | null>(null);
  let activeName = $state("");
  let activeDefaultColormap = $state("gray");
  let activeData = $state<Float32Array | null>(null);
  let activeDims = $state<[number, number, number] | null>(null);

  const effectiveColormap = $derived(colormapOverride || activeDefaultColormap);

  // ---- recomputation state -------------------------------------------------
  let params = $state<SwiParams>({
    magCombine: "SNR",
    echoIndex: 0,
    softplus: false,
    phaseStrength: 4,
    phaseType: "tanh",
    mipSlices: 7,
  });
  let viewRecomputed = $state(false);
  let showMip = $state(false);
  let computing = $state(false);

  let recomputed = $state<{
    file: File;
    data: Float32Array;
    dims: [number, number, number];
    showMip: boolean;
  } | null>(null);

  // The recompute pipeline runs in a Web Worker (recompute.worker.ts) so the
  // ~2s compute never blocks the UI. The worker reference is a plain (non-$state)
  // variable so assigning it does not retrigger the effects that read it.
  let worker: Worker | null = null;
  let workerReady = $state(false);
  let workerNt = $state(0);
  // Monotonic id so stale results (superseded by a newer parameter change) are
  // ignored when they arrive.
  let recomputeToken = 0;

  function teardownWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
    workerReady = false;
    workerNt = 0;
  }

  function handleWorkerMessage(e: MessageEvent) {
    const m = e.data;
    if (m.type === "ready") {
      workerNt = m.nt;
      workerReady = true;
      preparing = false;
    } else if (m.type === "result") {
      if (m.reqId !== recomputeToken) return; // superseded
      recomputed = {
        file: new File(
          [m.niftiBuffer],
          m.showMip ? "recomputed_CLEAR-SWI_mIP.nii" : "recomputed_CLEAR-SWI.nii",
        ),
        data: m.roi as Float32Array,
        dims: m.dims as [number, number, number],
        showMip: m.showMip,
      };
      computing = false;
    } else if (m.type === "error") {
      error = `Recompute failed: ${m.message}`;
      preparing = false;
      computing = false;
    }
  }

  const magInputItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "magnitude") return o;
    }
    return null;
  });
  const phaseInputItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "phase") return o;
    }
    return null;
  });
  // Recompute is *available* (panel active) as soon as a magnitude + phase
  // input are classified - this needs no parsing. The heavy 4D parse + pipeline
  // build is deferred until the user first turns on "View recomputed result".
  const recomputeAvailable = $derived(
    magInputItem !== null && phaseInputItem !== null,
  );
  // True while the deferred 4D parse / pipeline build is running.
  let preparing = $state(false);

  // Parsed-volume cache keyed by file name (dedupes ROI + pipeline parses).
  const parsedCache = new Map<string, NiftiVolume>();
  async function getParsed(file: File): Promise<NiftiVolume> {
    const hit = parsedCache.get(file.name);
    if (hit) return hit;
    const v = await parseNifti(file);
    parsedCache.set(file.name, v);
    return v;
  }

  function defaultSelection(): string | null {
    if (presentMap.has("clearswi")) return "clearswi";
    const firstKind = presentMap.keys().next().value;
    if (firstKind) return firstKind;
    if (unmatched.length > 0) return `other:${unmatched[0].stem}`;
    return null;
  }

  function resolveSelected(
    key: string | null,
  ): { file: File; name: string; kind: OutputKind | null } | null {
    if (!key) return null;
    if (key.startsWith("other:")) {
      const stem = key.slice(6);
      const item = unmatched.find((u) => u.stem === stem);
      return item ? { file: item.file, name: stem, kind: null } : null;
    }
    const item = presentMap.get(key);
    return item ? { file: item.file, name: item.stem, kind: item.kind } : null;
  }

  async function onPick(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    if (files.length === 0) return;

    folderName = files[0].webkitRelativePath.split("/")[0] ?? "(root)";
    // Reset everything.
    outputs = [];
    selectedKey = null;
    activeFile = null;
    activeData = null;
    activeDims = null;
    teardownWorker();
    preparing = false;
    computing = false;
    recomputed = null;
    viewRecomputed = false;
    location = null;
    roi = { enabled: false, x0: 0, x1: 0, y0: 0, y1: 0, z0: 0, z1: 0 };
    parsedCache.clear();
    error = null;
    loading = true;

    try {
      const classified = classify(files);
      if (classified.length === 0) {
        throw new Error("No NIfTI (.nii / .nii.gz) files found in the folder.");
      }
      outputs = classified;
      selectedKey = defaultSelection();
    } catch (e: unknown) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  // Reset the colormap override to "(auto)" whenever the picked output changes.
  $effect(() => {
    selectedKey;
    colormapOverride = "";
  });

  // Spin up the recompute worker lazily: only on the first "View recomputed
  // result" toggle. The worker parses the (large) 4D magnitude + phase off the
  // main thread, so the initial folder load stays fast and the parse never
  // freezes the UI. The worker is reused while the folder is loaded.
  $effect(() => {
    if (!viewRecomputed || worker) return;
    const magItem = magInputItem;
    const phaseItem = phaseInputItem;
    if (!magItem || !phaseItem) return;
    const w = new RecomputeWorker();
    w.onmessage = handleWorkerMessage;
    w.onerror = (ev) => {
      error = `Recompute worker error: ${ev.message}`;
      preparing = false;
      computing = false;
    };
    worker = w;
    preparing = true;
    w.postMessage({
      type: "init",
      magFile: magItem.file,
      phaseFile: phaseItem.file,
    });
  });

  // Terminate the worker when the component is destroyed.
  $effect(() => () => teardownWorker());

  // Re-run the recomputation (debounced) on parameter / input change by posting
  // to the worker. The worker computes only the displayed volume, encodes it,
  // and transfers the result back; results are tagged with a token so a stale
  // one (superseded by a newer change) is ignored.
  $effect(() => {
    if (!viewRecomputed || !workerReady) return;
    // Track every parameter so a change retriggers the effect.
    const mip = showMip;
    const p: SwiParams = {
      magCombine: params.magCombine,
      echoIndex: params.echoIndex,
      softplus: params.softplus,
      phaseStrength: params.phaseStrength,
      phaseType: params.phaseType,
      // Only read (depend on) mipSlices when the mIP view is active, so changing
      // it while viewing the SWI does not trigger a recompute.
      mipSlices: mip ? params.mipSlices : 0,
    };
    computing = true;
    const handle = setTimeout(() => {
      const reqId = ++recomputeToken;
      worker?.postMessage({ type: "compute", reqId, params: p, showMip: mip });
    }, 120);
    return () => clearTimeout(handle);
  });

  // Resolve the active display volume (recomputed result or a loaded output)
  // and the 3D data behind it for ROI stats.
  $effect(() => {
    if (viewRecomputed && recomputed) {
      activeFile = recomputed.file;
      activeName = recomputed.showMip
        ? "recomputed CLEAR-SWI mIP"
        : "recomputed CLEAR-SWI";
      activeDefaultColormap = "gray";
      activeData = recomputed.data;
      activeDims = recomputed.dims;
      return;
    }
    const sel = resolveSelected(selectedKey);
    if (!sel) {
      activeFile = null;
      activeData = null;
      activeDims = null;
      return;
    }
    activeFile = sel.file;
    activeName = sel.name;
    activeDefaultColormap = sel.kind?.defaultColormap ?? "gray";

    // Parse (cached) for ROI stats — take the first echo if 4D.
    let cancelled = false;
    activeData = null;
    activeDims = null;
    getParsed(sel.file)
      .then((v) => {
        if (cancelled) return;
        const nxyz = v.nxyz;
        activeData =
          v.data.length > nxyz ? v.data.subarray(0, nxyz) : v.data;
        activeDims = [v.dims[0], v.dims[1], v.dims[2]];
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          error = `Failed to read ${sel.name}: ${e instanceof Error ? e.message : String(e)}`;
        }
      });
    return () => {
      cancelled = true;
    };
  });
</script>

<VersionBadge />

<div class="app">
  <header>
    <h1>CLEAR-SWI Viewer</h1>
    <p class="tagline">
      Load a folder of CLEAR-SWI ICE outputs. Everything runs locally in the
      browser — no upload, no network.
    </p>
  </header>

  <div class="workspace">
    <!-- LEFT: picker + outputs ------------------------------------------- -->
    <aside class="left">
      <section class="dropzone">
        <label>
          <input type="file" webkitdirectory multiple onchange={onPick} />
          <span>Choose a folder…</span>
        </label>
        {#if folderName}
          <p class="folder">📁 <code>{folderName}</code></p>
        {/if}
        {#if loading}<p class="info">Loading…</p>{/if}
        {#if error}<p class="err">⚠ {error}</p>{/if}
      </section>

      {#if outputs.length > 0}
        <p class="count">
          {presentMap.size + unmatched.length} NIfTI volume{presentMap.size +
            unmatched.length ===
          1
            ? ""
            : "s"} detected
        </p>
        <OutputList
          catalog={OUTPUT_CATALOG}
          groups={OUTPUT_GROUPS}
          {presentIds}
          {unmatched}
          bind:selectedKey
        />
      {/if}
    </aside>

    <!-- CENTER: viewer --------------------------------------------------- -->
    <main class="center">
      <div class="view-toolbar">
        <span class="name" title={activeName}>{activeName || "—"}</span>
        <label class="cmap">
          Colormap
          <select bind:value={colormapOverride} disabled={!activeFile}>
            <option value="">(auto: {activeDefaultColormap})</option>
            {#each availableColormaps as cm}
              <option value={cm}>{cm}</option>
            {/each}
          </select>
        </label>
        <button
          type="button"
          class="toggle-btn"
          class:active={smooth}
          aria-pressed={smooth}
          onclick={() => (smooth = !smooth)}
          title="Trilinear interpolation (off = crisp per-voxel blocks)"
        >
          SMOOTH
        </button>
      </div>
      <div class="canvas-wrap">
        <BrainView
          volume={activeFile}
          volumeName={activeName}
          colormap={effectiveColormap}
          {smooth}
          onColormaps={(names) => (availableColormaps = [...names].sort())}
          onLocation={(loc) => (location = loc)}
        />
      </div>
    </main>

    <!-- RIGHT: parameter tuning ------------------------------------------ -->
    <aside class="right">
      <ParamPanel
        enabled={recomputeAvailable}
        {preparing}
        nt={workerNt}
        magLabel={magInputItem?.kind?.label ?? null}
        phaseLabel={phaseInputItem?.kind?.label ?? null}
        {computing}
        bind:params
        bind:viewRecomputed
        bind:showMip
      />
    </aside>
  </div>

  <!-- BOTTOM: ROI stats ---------------------------------------------------- -->
  <section class="roibar">
    <RoiStats dims={activeDims} data={activeData} {location} bind:roi />
  </section>
</div>

<style>
  :global(body) {
    margin: 0;
    background: #111;
    color: #eee;
    font-family: system-ui, sans-serif;
  }
  .app {
    max-width: 1500px;
    margin: 0 auto;
    padding: 1.25rem;
  }
  header h1 {
    margin: 0 0 0.25rem;
  }
  .tagline {
    color: #888;
    margin: 0 0 1rem;
  }

  .workspace {
    display: grid;
    grid-template-columns: 290px 1fr 310px;
    gap: 1rem;
    align-items: start;
  }
  @media (max-width: 1100px) {
    .workspace {
      grid-template-columns: 1fr;
    }
  }

  aside.left,
  aside.right {
    background: #1a1a1a;
    border-radius: 8px;
    padding: 0.85rem;
  }

  .dropzone {
    border: 1px dashed #444;
    border-radius: 8px;
    padding: 0.75rem;
    margin-bottom: 0.75rem;
  }
  .dropzone input {
    display: block;
    margin-bottom: 0.4rem;
    max-width: 100%;
  }
  .folder {
    margin: 0.25rem 0;
    color: #ccc;
    word-break: break-all;
  }
  .info {
    color: #6bd;
    margin: 0.25rem 0;
  }
  .err {
    color: #f77;
    margin: 0.25rem 0;
  }
  .count {
    color: #999;
    font-size: 0.78rem;
    margin: 0 0 0.6rem;
  }

  .center {
    background: #1a1a1a;
    border-radius: 8px;
    padding: 0.6rem;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .view-toolbar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-bottom: 0.5rem;
    flex-wrap: wrap;
  }
  .view-toolbar .name {
    font-weight: 600;
    color: #fff;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .cmap {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    color: #aaa;
    font-size: 0.82rem;
  }
  .cmap select {
    background: #222;
    color: #eee;
    border: 1px solid #333;
    border-radius: 4px;
    padding: 0.2rem 0.4rem;
    font: inherit;
    max-width: 11rem;
  }
  .cmap select:disabled {
    opacity: 0.5;
  }
  .toggle-btn {
    background: #222;
    color: #bbb;
    border: 1px solid #333;
    padding: 0.25rem 0.6rem;
    border-radius: 4px;
    font: inherit;
    cursor: pointer;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    font-size: 0.72rem;
  }
  .toggle-btn:hover {
    color: #fff;
    border-color: #555;
  }
  .toggle-btn.active {
    background: #335;
    color: #fff;
    border-color: #5a86c2;
  }
  .canvas-wrap {
    height: 560px;
    position: relative;
  }
  @media (max-width: 1100px) {
    .canvas-wrap {
      height: 440px;
    }
  }

  .roibar {
    background: #1a1a1a;
    border-radius: 8px;
    padding: 0.7rem 0.85rem;
    margin-top: 1rem;
  }
</style>
