<script lang="ts">
  // CLEAR-SWI viewer shell. Folder pick -> classify NIfTI outputs -> display a
  // selected output in NiiVue. When a multi-echo combined magnitude + phase are
  // present, the right panel drives a live client-side SWI recomputation.
  import {
    classify,
    detectJuliaWritesteps,
    readJuliaStrength,
    relaxationFromImageType,
    strengthFromImageType,
    OUTPUT_CATALOG,
    OUTPUT_GROUPS,
    unitsFor,
    wantsColorbar,
    type ClassifiedOutput,
    type OutputKind,
    type OutputUnits,
    type DicomMeta,
  } from "./ingest/classify";
  import { convertDicomFolder, isDicomName } from "./ingest/dcm2niix";
  import {
    groupDicomSeries,
    orderForDisplay,
    type DicomSeries,
  } from "./ingest/dicomSeries";
  import {
    DEFAULT_SWI_PARAMS,
    type ProductionStatus,
    type SwiParams,
  } from "./processing/swi";
  import RecomputeWorker from "./processing/recompute.worker?worker&inline";
  import BrainView, {
    type PickedLocation,
    type ViewMode,
  } from "./ui/BrainView.svelte";
  import OutputList from "./ui/OutputList.svelte";
  import ParamPanel from "./ui/ParamPanel.svelte";
  import VersionBadge from "./ui/VersionBadge.svelte";
  import { formatVoxelValue } from "./ui/format";

  // ---- ingestion state -----------------------------------------------------
  let folderName = $state<string | null>(null);
  let outputs = $state<ClassifiedOutput[]>([]);
  let error = $state<string | null>(null);
  let loading = $state(false);
  // Status text shown while loading (e.g. the DICOM -> NIfTI conversion step).
  let loadingMsg = $state("Loading…");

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
  let radiological = $state(true);
  let datasetId = $state(0);
  let location = $state<PickedLocation | null>(null);
  // Viewer layout: default to the axial-hero multiplanar (transversal large).
  let view = $state<ViewMode>("multi");
  // Left sidebar accordion: exactly one of the two panels open at a time.
  let openPanel = $state<"load" | "recompute">("load");

  const VIEW_OPTIONS: { value: ViewMode; label: string }[] = [
    { value: "multi", label: "Multi (axial large)" },
    { value: "axial", label: "Axial" },
    { value: "coronal", label: "Coronal" },
    { value: "sagittal", label: "Sagittal" },
    { value: "render", label: "3D render" },
  ];

  // What BrainView renders.
  let activeFile = $state<File | null>(null);
  let activeName = $state("");
  let activeDefaultColormap = $state("gray");
  /** Units of the active output, or null when it carries none. */
  let activeUnits = $state<OutputUnits | null>(null);
  /** Whether the active output earns a colorbar (quantitative / field map). */
  let activeIsQuantitative = $state(false);
  /** [cal_min, cal_max] NiiVue is displaying, reported back by BrainView. */
  let activeRange = $state<[number, number] | null>(null);

  // ---- staged DICOM conversion ---------------------------------------------
  /** Series held back from the first paint, converted in the background. */
  let pendingSeries: DicomSeries[] = [];
  /** Progress of that background pass, or null when idle. */
  let converting = $state<{ done: number; total: number } | null>(null);
  /** Header metadata accumulated across every series converted so far. */
  let dicomMetaAll = $state<Map<string, DicomMeta>>(new Map());

  const effectiveColormap = $derived(colormapOverride || activeDefaultColormap);

  // ---- recomputation state -------------------------------------------------
  let params = $state<SwiParams>({ ...DEFAULT_SWI_PARAMS });
  /** Provenance of the folder, and the settings it declares. */
  let juliaFolder = $state(false);
  let declaredStrength = $state<number | null>(null);
  /** The relaxation mode of the loaded run, from its `RELAX_<n>` tag. */
  let sourceRelaxation = $state<number | null>(null);
  // View the recomputed result whenever the "Recompute SWI" sidebar panel is the
  // open one; "Load image" open means view the selected loaded output. (Replaces
  // the old explicit "View recomputed result" checkbox.)
  const viewRecomputed = $derived(openPanel === "recompute");
  let showMip = $state(false);
  /** Render the phase mask itself instead of the SWI (the thing the strength
   *  slider actually acts on, so it is worth being able to look at directly). */
  let showMask = $state(false);
  let computing = $state(false);

  let recomputed = $state<{
    file: File;
    showMip: boolean;
    maskOnly: boolean;
  } | null>(null);

  // The recompute pipeline runs in a Web Worker (recompute.worker.ts) so the
  // ~2s compute never blocks the UI. The worker reference is a plain (non-$state)
  // variable so assigning it does not retrigger the effects that read it.
  let worker: Worker | null = null;
  let workerReady = $state(false);
  let workerNt = $state(0);
  // True once the worker has recovered a sensitivity field from the
  // echo-combined + sensitivity-corrected magnitude pair.
  let workerHasField = $state(false);
  // The resolved production state (tanh scale, where it came from, whether the
  // relaxation weight is present and does anything), reported by the worker on
  // "ready" so the panel can state it rather than let the user assume.
  let workerProduction = $state<ProductionStatus | null>(null);
  // Monotonic id so stale results (superseded by a newer parameter change) are
  // ignored when they arrive.
  let recomputeToken = 0;

  /** ICE's scaling strength, read off the filtered-phase series' image type. The
   *  filtered phase is the only series that carries it, so the lookup is by
   *  recompute role rather than over every sidecar. */
  function iceDeclaredStrength(
    classified: ClassifiedOutput[],
    meta: Map<string, DicomMeta> | undefined,
  ): number | null {
    for (const o of classified) {
      if (o.kind?.recomputeInput !== "filteredPhase") continue;
      const s = strengthFromImageType(meta?.get(o.file.name)?.imageTypeText);
      if (s != null) return s;
    }
    return null;
  }

  /** The relaxation mode the loaded run used. Unlike the strength, the tag is
   *  not tied to one series, so every sidecar is checked and the first answer
   *  taken - they all describe the same reconstruction. */
  function iceSourceRelaxation(
    classified: ClassifiedOutput[],
    meta: Map<string, DicomMeta> | undefined,
  ): number | null {
    for (const o of classified) {
      const m = relaxationFromImageType(meta?.get(o.file.name)?.imageTypeText);
      if (m != null) return m;
    }
    return null;
  }

  function teardownWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
    workerReady = false;
    workerNt = 0;
    workerHasField = false;
    workerProduction = null;
  }

  function handleWorkerMessage(e: MessageEvent) {
    const m = e.data;
    if (m.type === "ready") {
      workerNt = m.nt;
      workerHasField = !!m.hasField;
      workerProduction = m.production ?? null;
      // Open on the strength the recon actually ran with, so the first thing
      // shown is what the scanner produced and the slider moves away from it
      // rather than toward it. The slider is in CLEAR-SWI.jl units, ICE's / 10.
      const shipped = workerProduction?.strength;
      if (shipped != null && shipped > 0) {
        params.phaseStrength =
          workerProduction?.convention === "julia" ? shipped : shipped / 10;
      }
      workerReady = true;
      preparing = false;
    } else if (m.type === "result") {
      if (m.reqId !== recomputeToken) return; // superseded
      recomputed = {
        file: new File(
          [m.niftiBuffer],
          m.maskOnly
            ? "recomputed_CLEAR-SWI_phasemask.nii"
            : m.showMip
              ? "recomputed_CLEAR-SWI_mIP.nii"
              : "recomputed_CLEAR-SWI.nii",
        ),
        showMip: m.showMip,
        maskOnly: !!m.maskOnly,
      };
      computing = false;
    } else if (m.type === "error") {
      error = `Recompute failed: ${m.message}`;
      preparing = false;
      computing = false;
    }
  }

  // Download the current recomputed volume (the displayed SWI or mIP) as a
  // single-file NIfTI. The worker already encoded it with the input geometry, so
  // it loads back aligned in any viewer. Works offline under file:// (object URL,
  // no network).
  function saveRecomputed() {
    if (!recomputed) return;
    const url = URL.createObjectURL(recomputed.file);
    const a = document.createElement("a");
    a.href = url;
    a.download = recomputed.file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  /** Every per-echo magnitude that could feed the recompute, best guess first.
   *  _Aspire_M is preferred when present; the Siemens product magnitude is the
   *  fallback the worker switches to when the field turns out to belong to it
   *  (PNAC). The choice is made from the data, never by the user. */
  const MAG_PREFERENCE = ["combined_mag", "input_mag_echoes", "product_mag"];
  const magCandidates = $derived.by(() => {
    const found: ClassifiedOutput[] = [];
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "magnitude") found.push(o);
    }
    return found.sort(
      (a, b) =>
        MAG_PREFERENCE.indexOf(a.kind!.id) - MAG_PREFERENCE.indexOf(b.kind!.id),
    );
  });
  const magInputItem = $derived(magCandidates[0] ?? null);
  // Phase for the mask: prefer the pre-tanh high-pass-filtered combined phase
  // (`filteredPhase`), which reproduces the recon's phase mask. Fall back to the
  // raw combined phase (`phase`, e.g. _Aspire_P) only when no filtered phase was
  // exported - the tanh mask of a raw wrapped phase is not the recon's mask.
  const filteredPhaseItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "filteredPhase") return o;
    }
    return null;
  });
  const combinedPhaseItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "phase") return o;
    }
    return null;
  });
  const phaseInputItem = $derived(filteredPhaseItem ?? combinedPhaseItem);
  const phaseIsFiltered = $derived(filteredPhaseItem !== null);
  // The recon's own coil-sensitivity field, when it exports one (CLEAR-SWI.jl
  // always, ICE with the sensitivity-field export). Preferred over the pair below, which
  // recovers the same field only while both of its inputs descend from the same
  // magnitude - PNAC breaks that. See `sensitivityFactorFromField`.
  const sensitivityFieldItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "sensitivityField") return o;
    }
    return null;
  });
  // The pair that yields the coil-sensitivity field (field = echoCombined /
  // correctedMag). Both optional; when present, the worker recovers the field
  // and the recompute can apply it per echo before combining.
  const echoCombinedItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "echoCombined") return o;
    }
    return null;
  });
  const correctedMagItem = $derived.by(() => {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === "correctedMag") return o;
    }
    return null;
  });
  // The production set: the products of the recon's spatial stages,
  // which the viewer may not recompute. With them the phase mask is reproduced
  // rather than approximated; without them the exploratory path still runs.
  function byRole(role: NonNullable<OutputKind["recomputeInput"]>) {
    for (const o of presentMap.values()) {
      if (o.kind?.recomputeInput === role) return o;
    }
    return null;
  }
  const voxelQualityItem = $derived.by(() => byRole("voxelQuality"));
  const estimatorMaskItem = $derived.by(() => byRole("estimatorMask"));
  const displayMaskItem = $derived.by(() => byRole("displayMask"));
  const relaxWeightItem = $derived.by(() => byRole("relaxWeight"));
  const phaseTrustWeightItem = $derived.by(() => byRole("phaseTrustWeight"));
  const weightVqItem = $derived.by(() => byRole("weightVq"));
  const weightKeepDarkItem = $derived.by(() => byRole("weightKeepDark"));
  // The shipped phase mask. Not a recompute input - it is the thing being
  // reproduced - but inverting it recovers the tanh scale without a header.
  const shippedMaskItem = $derived.by(
    () => presentMap.get("clearswi_phasemask") ?? null,
  );
  // Recompute is *available* (panel active) as soon as a magnitude + phase
  // input are classified - this needs no parsing. The heavy 4D parse + pipeline
  // build is deferred until the user first turns on "View recomputed result".
  const recomputeAvailable = $derived(
    magInputItem !== null && phaseInputItem !== null,
  );
  // True while the deferred 4D parse / pipeline build is running.
  let preparing = $state(false);

  function defaultSelection(): string | null {
    if (presentMap.has("clearswi")) return "clearswi";
    const firstKind = presentMap.keys().next().value;
    if (firstKind) return firstKind;
    if (unmatched.length > 0) return `other:${unmatched[0].stem}`;
    return null;
  }

  // Background pre-decompression. After a folder loads, we gunzip the smaller
  // outputs off the main thread (native DecompressionStream) and hand NiiVue the
  // raw .nii on later selections, so subsequent loads skip gzip decoding. The
  // big 4D recompute inputs are skipped (the worker parses those itself, and
  // they would cost too much memory to cache).
  const DECOMPRESS_MAX_BYTES = 80 * 1024 * 1024; // skip the large 4D inputs
  const DECOMPRESS_CACHE_CAP = 400 * 1024 * 1024; // bound total cached bytes
  const decompressedCache = new Map<string, File>();
  let preloadToken = 0;

  /** Decompressed .nii for `file` if it was preloaded, else the original. */
  function displayFile(file: File): File {
    return decompressedCache.get(file.name) ?? file;
  }

  async function preloadDecompressed(items: ClassifiedOutput[], token: number) {
    if (typeof DecompressionStream === "undefined") return; // older browser
    let cached = 0;
    for (const o of items) {
      if (token !== preloadToken) return; // superseded by a new folder
      const f = o.file;
      if (!/\.nii\.gz$/i.test(f.name)) continue;
      if (f.size > DECOMPRESS_MAX_BYTES) continue;
      if (decompressedCache.has(f.name)) continue;
      try {
        const stream = f.stream().pipeThrough(new DecompressionStream("gzip"));
        const buf = await new Response(stream).arrayBuffer();
        if (token !== preloadToken) return;
        decompressedCache.set(f.name, new File([buf], f.name.replace(/\.gz$/i, "")));
        cached += buf.byteLength;
        if (cached > DECOMPRESS_CACHE_CAP) return;
      } catch {
        /* not gzip / decode failed - leave the original .nii.gz in place */
      }
    }
  }

  function resolveSelected(
    key: string | null,
  ): { file: File; name: string; kind: OutputKind | null } | null {
    if (!key) return null;
    if (key.startsWith("other:")) {
      const stem = key.slice(6);
      const item = unmatched.find((u) => u.stem === stem);
      return item ? { file: displayFile(item.file), name: stem, kind: null } : null;
    }
    const item = presentMap.get(key);
    return item
      ? { file: displayFile(item.file), name: item.stem, kind: item.kind }
      : null;
  }

  async function onPick(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    if (files.length === 0) return;

    folderName = files[0].webkitRelativePath.split("/")[0] ?? "(root)";
    // Reset everything.
    datasetId++;
    outputs = [];
    selectedKey = null;
    activeFile = null;
    teardownWorker();
    preparing = false;
    computing = false;
    recomputed = null;
    openPanel = "load";
    location = null;
    decompressedCache.clear();
    const token = ++preloadToken; // cancels any in-flight preload
    error = null;
    loading = true;
    loadingMsg = "Loading…";

    try {
      // DICOM ingest: the CLEAR-SWI ICE export writes Enhanced-MR `.dcm` files.
      // Convert them to NIfTI up front with dcm2niix-wasm (merging per-echo
      // series into 4D, naming by SeriesDescription so the CLEAR-SWI postfix
      // survives), then classify the result exactly as for a NIfTI folder. The
      // raw ICE `.ima` dumps that may sit alongside are ignored.
      const dicomFiles = files.filter((f) => isDicomName(f.name));
      let niftiFiles = files.filter(
        (f) => /\.nii(\.gz)?$/i.test(f.name),
      );
      // DICOM-header metadata (ImageType, ...) keyed by converted NIfTI name,
      // for header-based classification; direct NIfTI files have no entry and
      // fall back to filename matching.
      let dicomMeta: Map<string, DicomMeta> | undefined;
      if (dicomFiles.length > 0) {
        // STAGED CONVERSION. Converting the whole folder before rendering meant
        // 60+ series of "Converting…" before the one image anybody wants first.
        // The ICE export encodes the SeriesDescription in the filename, so the
        // series split is known WITHOUT converting; convert the CLEAR-SWI series
        // alone, render it, and bring the rest up in the background.
        const series = orderForDisplay(groupDicomSeries(dicomFiles));
        const head = series[0];
        const rest = series.slice(1);
        loadingMsg =
          series.length > 1
            ? `Converting ${head.stem}… (${rest.length} more to follow)`
            : `Converting ${dicomFiles.length} DICOM file${
                dicomFiles.length === 1 ? "" : "s"
              } to NIfTI…`;
        const converted = await convertDicomFolder(head.files);
        if (converted.files.length === 0 && niftiFiles.length === 0 && rest.length === 0) {
          throw new Error(
            "dcm2niix produced no NIfTI output from the DICOM files.",
          );
        }
        dicomMeta = converted.meta;
        dicomMetaAll = converted.meta;
        // Converted volumes first so they win as the default selection.
        niftiFiles = [...converted.files, ...niftiFiles];
        // Queue the remainder; it starts after this handler has rendered.
        pendingSeries = rest;
      } else {
        pendingSeries = [];
        dicomMetaAll = new Map();
      }

      // `files` (not `niftiFiles`) as the provenance sample: CLEAR-SWI.jl's
      // decisive marker is `settings_swi.txt`, which the NIfTI filter above drops.
      const classified = classify(niftiFiles, dicomMeta, files);
      if (classified.length === 0) {
        throw new Error(
          "No NIfTI (.nii / .nii.gz) or DICOM (.dcm) files found in the folder.",
        );
      }
      outputs = classified;
      // The scaling strength is the one phase-mask input the voxels never carry.
      // CLEAR-SWI.jl writes it into settings_swi.txt, so read it while the raw
      // selection (which still holds non-NIfTI files) is in hand. On the ICE side
      // it is recovered from the header instead (see `resolveProduction`).
      juliaFolder = detectJuliaWritesteps(files);
      // The scaling strength, from whichever side wrote it down. ICE records it
      // on the filtered-phase series' image type (`STRENGTH_15`), which survives
      // DICOM conversion in dcm2niix's `ImageTypeText` even though the standard
      // ImageType element 4 collapses to NONE. CLEAR-SWI.jl writes it into
      // settings_swi.txt instead, in Julia units.
      declaredStrength = juliaFolder
        ? await readJuliaStrength(files)
        : iceDeclaredStrength(classified, dicomMeta);
      sourceRelaxation = iceSourceRelaxation(classified, dicomMeta);
      selectedKey = defaultSelection();
      // Pre-decompress the smaller outputs in the background for fast switching.
      void preloadDecompressed(classified, token);
      // Bring up the remaining DICOM series behind the first paint.
      void convertRemainingSeries(token, files);
    } catch (e: unknown) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  /**
   * Convert the series that were held back from the first paint, one at a time,
   * appending each to the output list as it lands.
   *
   * One series per dcm2niix call rather than one big call for the remainder:
   * that is what makes the list fill in progressively instead of arriving in a
   * single late lump, and it keeps any one failure contained to its own series.
   *
   * Not on-click-only, deliberately. The classifier's authoritative signal is
   * the DICOM ImageType from the sidecar, which only exists AFTER conversion --
   * a purely lazy list would have to label every unconverted entry from its
   * filename and silently correct itself on click. Converting eagerly in the
   * background keeps one source of truth, and because it runs in the dcm2niix
   * worker it never blocks the UI. Clicking an output that has already landed is
   * instant; the only wait is for one that has not been reached yet.
   */
  async function convertRemainingSeries(token: number, rawFiles: File[]) {
    const queue = pendingSeries;
    pendingSeries = [];
    if (queue.length === 0) return;
    converting = { done: 0, total: queue.length };
    try {
      for (const s of queue) {
        if (token !== preloadToken) return; // a new folder was picked
        try {
          const c = await convertDicomFolder(s.files);
          if (token !== preloadToken) return;
          if (c.files.length > 0) {
            // Merge this series' header metadata into the map the classifier
            // already holds, then reclassify only the new files and append.
            const meta = new Map(dicomMetaAll);
            for (const [k, v] of c.meta) meta.set(k, v);
            dicomMetaAll = meta;
            const added = classify(c.files, meta, rawFiles);
            outputs = [...outputs, ...added];
            // The strength / relaxation the recompute panel needs live on the
            // filtered-phase series, which is usually not the first one.
            if (declaredStrength === null)
              declaredStrength = iceDeclaredStrength(outputs, meta);
            if (sourceRelaxation === null)
              sourceRelaxation = iceSourceRelaxation(outputs, meta);
            void preloadDecompressed(added, token);
          }
        } catch (e: unknown) {
          // A series that will not convert must not take the rest down with it.
          console.error(`series "${s.stem}" failed to convert:`, e);
        }
        converting = { done: converting.done + 1, total: converting.total };
      }
    } finally {
      if (token === preloadToken) converting = null;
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
    // Wait for the staged DICOM conversion to finish first. The worker is built
    // ONCE from whatever inputs exist at that moment and never re-evaluates, so
    // starting it mid-conversion silently locks in the inputs that happened to
    // have landed: the coil-sensitivity field, EchoCombined and
    // sensitivity_corrected_mag are usually not in the first series, so they
    // arrive as undefined, hasField stays false and the sensitivity-correction
    // checkbox never appears. Before the staged conversion this could not happen,
    // because the whole folder was converted before anything rendered.
    if (converting) return;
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
      altMagFiles: magCandidates.slice(1).map((o) => o.file),
      phaseFile: phaseItem.file,
      sensitivityFieldFile: sensitivityFieldItem?.file,
      echoCombinedFile: echoCombinedItem?.file,
      correctedMagFile: correctedMagItem?.file,
      voxelQualityFile: voxelQualityItem?.file,
      estimatorMaskFile: estimatorMaskItem?.file,
      displayMaskFile: displayMaskItem?.file,
      relaxWeightFile: relaxWeightItem?.file,
      phaseTrustWeightFile: phaseTrustWeightItem?.file,
      weightVqFile: weightVqItem?.file,
      weightKeepDarkFile: weightKeepDarkItem?.file,
      shippedMaskFile: shippedMaskItem?.file,
      declaredStrength,
      sourceRelaxation,
      convention: juliaFolder ? "julia" : "ice",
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
    const maskOnly = showMask;
    const mip = showMip && !maskOnly;
    const p: SwiParams = {
      magCombine: params.magCombine,
      echoIndex: params.echoIndex,
      softplus: params.softplus,
      phaseStrength: params.phaseStrength,
      phaseType: params.phaseType,
      correctSensitivity: params.correctSensitivity,
      relaxation: params.relaxation,
      relaxMethod: params.relaxMethod,
      shellStrength: params.shellStrength,
      shellSizeMm: params.shellSizeMm,
      magnitudeGate: params.magnitudeGate,
      // Only read (depend on) mipSlices when the mIP view is active, so changing
      // it while viewing the SWI does not trigger a recompute.
      mipSlices: mip ? params.mipSlices : 0,
    };
    computing = true;
    const handle = setTimeout(() => {
      const reqId = ++recomputeToken;
      worker?.postMessage({
        type: "compute",
        reqId,
        params: p,
        showMip: mip,
        maskOnly,
      });
    }, 120);
    return () => clearTimeout(handle);
  });

  // Resolve the active display volume (recomputed result or a loaded output).
  $effect(() => {
    if (viewRecomputed && recomputed) {
      activeFile = recomputed.file;
      activeName = recomputed.maskOnly
        ? "recomputed CLEAR-SWI phase mask"
        : recomputed.showMip
          ? "recomputed CLEAR-SWI mIP"
          : "recomputed CLEAR-SWI";
      activeDefaultColormap = "gray";
      // A recomputed SWI is a derived composite with no physical unit, and the
      // recomputed phase mask is a 0-1 weight. Neither is a measurement, so
      // neither claims a unit.
      activeUnits = recomputed.maskOnly
        ? { unit: null, note: "dimensionless, 0-1" }
        : null;
      activeIsQuantitative = false;
      return;
    }
    const sel = resolveSelected(selectedKey);
    if (!sel) {
      activeFile = null;
      activeUnits = null;
      activeIsQuantitative = false;
      return;
    }
    activeFile = sel.file;
    activeName = sel.name;
    activeDefaultColormap = sel.kind?.defaultColormap ?? "gray";
    activeUnits = unitsFor(sel.kind);
    activeIsQuantitative = wantsColorbar(sel.kind);
  });

  // Colorbar caption. The range comes back from NiiVue (what the gradient
  // actually spans), the unit from the catalogue.
  const colorbarCaption = $derived.by(() => {
    if (!activeIsQuantitative || !activeRange) return null;
    const [lo, hi] = activeRange;
    const u = activeUnits?.unit;
    const span = `${formatVoxelValue(lo)} … ${formatVoxelValue(hi)}`;
    return u ? `${span} ${u}` : span;
  });
</script>

<VersionBadge />

<div class="app">
  <header>
    <h1>CLEAR-SWI Viewer</h1>
    <p class="ruo-notice">Research use only. Not a medical device. Not intended for diagnosis, treatment or clinical decisions.</p>
    <p class="tagline">
      Load a folder of CLEAR-SWI ICE outputs. Everything runs locally in the
      browser — no upload, no network.
    </p>
  </header>

  <div class="workspace">
    <!-- LEFT: collapsible Load / Recompute accordion --------------------- -->
    <aside class="left">
      <section class="panel">
        <button
          type="button"
          class="panel-head"
          class:open={openPanel === "load"}
          aria-expanded={openPanel === "load"}
          onclick={() => (openPanel = "load")}
        >
          <span class="chevron">▾</span> Load image
        </button>
        {#if openPanel === "load"}
          <div class="panel-body">
            <section class="dropzone">
              <label>
                <input type="file" webkitdirectory multiple onchange={onPick} />
                <span>Choose a folder…</span>
              </label>
              {#if folderName}
                <p class="folder">📁 <code>{folderName}</code></p>
              {/if}
              {#if loading}<p class="info">{loadingMsg}</p>{/if}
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
          </div>
        {/if}
      </section>

      <section class="panel">
        <button
          type="button"
          class="panel-head"
          class:open={openPanel === "recompute"}
          aria-expanded={openPanel === "recompute"}
          onclick={() => (openPanel = "recompute")}
        >
          <span class="chevron">▾</span> Recompute SWI
          {#if converting}
            <!-- The recompute waits for every series, not just the displayed
                 one: its inputs are built once and cannot pick up a late
                 arrival. Say so rather than looking stalled. -->
            <span class="busy"
              >waiting for outputs… {converting.done}/{converting.total}</span
            >
          {:else if preparing}<span class="busy">preparing…</span>
          {:else if computing}<span class="busy">computing…</span>{/if}
        </button>
        {#if openPanel === "recompute"}
          <div class="panel-body">
            <ParamPanel
              enabled={recomputeAvailable}
              {preparing}
              nt={workerNt}
              magLabel={magInputItem?.kind?.label ?? null}
              phaseLabel={phaseInputItem?.kind?.label ?? null}
              {phaseIsFiltered}
              sensitivityAvailable={workerHasField}
              production={workerProduction}
              canSave={recomputed !== null}
              onSave={saveRecomputed}
              bind:params
              bind:showMip
              bind:showMask
            />
          </div>
        {/if}
      </section>
    </aside>

    <!-- CENTER: viewer --------------------------------------------------- -->
    <main class="center">
      <div class="view-toolbar">
        <span class="name" title={activeName}>{activeName || "—"}</span>
        {#if converting}
          <!-- The first series is already on screen; this is the rest arriving. -->
          <span
            class="converting"
            title="Remaining DICOM series are still converting. Outputs appear in the list as they land."
            >loading {converting.done}/{converting.total}</span
          >
        {/if}
        <label class="cmap">
          View
          <select bind:value={view}>
            {#each VIEW_OPTIONS as o}
              <option value={o.value}>{o.label}</option>
            {/each}
          </select>
        </label>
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
        <button
          type="button"
          class="toggle-btn"
          class:active={radiological}
          aria-pressed={radiological}
          onclick={() => (radiological = !radiological)}
          title="Radiological convention: patient left on screen right (off = neurological)"
        >
          RADIOLOGICAL
        </button>
      </div>
      <div class="canvas-wrap">
        <BrainView
          volume={activeFile}
          volumeName={activeName}
          colormap={effectiveColormap}
          {smooth}
          {view}
          {radiological}
          dataset={datasetId}
          autoscale={viewRecomputed && recomputed !== null}
          showColorbar={activeIsQuantitative}
          onColormaps={(names) => (availableColormaps = [...names].sort())}
          onLocation={(loc) => (location = loc)}
          onRange={(lo, hi) => (activeRange = [lo, hi])}
        />
        {#if colorbarCaption}
          <!-- Caption for NiiVue's colorbar. NiiVue draws the gradient and its
               tick numbers but knows nothing about units, so the unit and the
               scaling caveat are added here. -->
          <div class="colorbar-caption">
            <span class="range">{colorbarCaption}</span>
            {#if activeUnits?.note}
              <span class="note">{activeUnits.note}</span>
            {/if}
          </div>
        {/if}
      </div>
    </main>
  </div>

  <!-- BOTTOM: value at the crosshair --------------------------------------- -->
  <section class="statusbar">
    {#if location}
      <span class="stat">
        <span class="k">value</span>
        <span class="v big">{formatVoxelValue(location.value)}</span>
        {#if activeUnits?.unit}
          <span class="unit">{activeUnits.unit}</span>
        {/if}
      </span>
      <span class="stat">
        <span class="k">voxel</span>
        <span class="v"
          >{location.voxel[0]}, {location.voxel[1]}, {location.voxel[2]}</span
        >
      </span>
      <span class="stat">
        <span class="k">mm</span>
        <span class="v">
          {location.mm[0].toFixed(1)}, {location.mm[1].toFixed(1)}, {location.mm[2].toFixed(
            1,
          )}
        </span>
      </span>
      {#if activeName}
        <span class="stat vol"><span class="v">{activeName}</span></span>
      {/if}
    {:else}
      <span class="hint">
        {activeFile
          ? "Click in the image to read the voxel value."
          : "No volume loaded."}
      </span>
    {/if}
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
    max-width: 1700px;
    margin: 0 auto;
    padding: 1.25rem;
  }
  header h1 {
    margin: 0 0 0.25rem;
  }
  .ruo-notice {
    margin: 0 0 0.35rem;
    color: #f0c674;
    font-size: 0.85rem;
    font-weight: 600;
  }
  .tagline {
    color: #888;
    margin: 0 0 1rem;
  }

  .workspace {
    display: grid;
    grid-template-columns: 320px 1fr;
    gap: 1rem;
    align-items: start;
  }
  @media (max-width: 1100px) {
    .workspace {
      grid-template-columns: 1fr;
    }
  }

  /* Left sidebar: stacked collapsible panels (Load image / Recompute SWI). */
  aside.left {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    align-self: start;
  }
  .panel {
    background: #1a1a1a;
    border-radius: 8px;
    overflow: hidden;
  }
  .panel-head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    text-align: left;
    background: #202024;
    color: #fff;
    border: none;
    padding: 0.55rem 0.85rem;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .panel-head:hover {
    background: #25252b;
  }
  .panel-head .chevron {
    display: inline-block;
    color: #8ab4f8;
    font-size: 0.8rem;
    transform: rotate(-90deg);
    transition: transform 0.15s ease;
  }
  .panel-head.open .chevron {
    transform: rotate(0deg);
  }
  .panel-head .busy {
    margin-left: auto;
    font-size: 0.72rem;
    font-weight: 400;
    color: #e0b341;
  }
  .panel-body {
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
    height: 72vh;
    min-height: 480px;
    position: relative;
  }

  /* Sits over the bottom-left of the canvas, clear of NiiVue's own colorbar
     (which it draws along the bottom edge, right-aligned). pointer-events off so
     it never steals a crosshair click. */
  .colorbar-caption {
    position: absolute;
    left: 8px;
    bottom: 6px;
    display: flex;
    flex-direction: column;
    gap: 1px;
    pointer-events: none;
    font-size: 11px;
    line-height: 1.35;
    text-shadow: 0 1px 2px #000;
  }
  .colorbar-caption .range {
    color: #e8e8e8;
    font-variant-numeric: tabular-nums;
  }
  .colorbar-caption .note {
    color: #9aa4ad;
  }
  .statusbar .unit {
    margin-left: 4px;
    color: #9aa4ad;
    font-size: 12px;
  }
  .view-toolbar .converting {
    margin-left: 8px;
    padding: 1px 6px;
    border-radius: 3px;
    background: #24303a;
    color: #9ec5e8;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  @media (max-width: 1100px) {
    .canvas-wrap {
      height: 60vh;
      min-height: 420px;
    }
  }

  /* Single-line readout of the voxel under the crosshair. Deliberately shallow:
     it replaced a multi-row ROI panel, and the point was to give that vertical
     space back to the image. */
  .statusbar {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0 1.4rem;
    background: #1a1a1a;
    border-radius: 8px;
    padding: 0.42rem 0.85rem;
    margin-top: 0.6rem;
    font-size: 0.82rem;
  }
  .stat {
    display: inline-flex;
    align-items: baseline;
    gap: 0.4rem;
    min-width: 0;
  }
  .stat .k {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #8ab4f8;
  }
  .stat .v {
    color: #ddd;
    font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .stat .v.big {
    font-size: 1.02rem;
    color: #fff;
    font-weight: 600;
  }
  .stat.vol {
    flex: 1;
    justify-content: flex-end;
    overflow: hidden;
  }
  .stat.vol .v {
    color: #777;
    font-size: 0.74rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .statusbar .hint {
    color: #777;
    font-style: italic;
  }
</style>
