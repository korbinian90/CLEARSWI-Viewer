<script lang="ts">
  // NiiVue WebGL2 canvas. Loads / replaces the active volume when the `volume`
  // File prop changes and applies the chosen colormap. Reports the crosshair
  // location (voxel index + world mm + sampled value) back to the parent on
  // every move, and the full NiiVue colormap list once initialised.
  //
  // WebGL2 backend chosen explicitly for compatibility with browsers where
  // WebGPU is not available.
  import { onMount } from "svelte";
  import NiiVueGPU from "@niivue/niivue/webgl2";
  import type { NiiVueLocation, VolumeUpdatedDetail } from "@niivue/niivue/webgl2";

  export interface PickedLocation {
    voxel: [number, number, number];
    mm: [number, number, number];
    value: number | null;
  }

  /** Viewer layout. "multi" = multiplanar with the axial (transversal) pane
   *  enlarged as the hero and coronal/sagittal/render small beside it. */
  export type ViewMode = "multi" | "axial" | "coronal" | "sagittal" | "render";

  // NiiVue SLICE_TYPE numeric constants (stable): AXIAL 0, CORONAL 1,
  // SAGITTAL 2, MULTIPLANAR 3, RENDER 4. Used directly to avoid depending on the
  // value export from the webgl2 subpath.
  const SLICE_AXIAL = 0;
  const VIEW_SLICE: Record<Exclude<ViewMode, "multi">, number> = {
    axial: 0,
    coronal: 1,
    sagittal: 2,
    render: 4,
  };

  let {
    volume = null,
    volumeName = "",
    colormap = "gray",
    smooth = false,
    view = "multi",
    autoscale = false,
    showColorbar = false,
    radiological = true,
    dataset = 0,
    onColormaps = undefined,
    onLocation = undefined,
    onRange = undefined,
  }: {
    /** NIfTI File to display as the base volume (loaded output or recomputed). */
    volume: File | null;
    /** Identity key — when this changes the volume is reloaded. */
    volumeName: string;
    colormap?: string;
    smooth?: boolean;
    /** Viewer layout / slice orientation. */
    view?: ViewMode;
    /** Re-window the display to a robust intensity range after each load. Set for
     *  recomputed volumes, whose range shifts with the parameters. */
    autoscale?: boolean;
    /** Draw NiiVue's colorbar. Set for quantitative outputs, where the mapping
     *  from colour to value is the point rather than incidental. */
    showColorbar?: boolean;
    /** Radiological convention (patient left on screen right) in 2D slices. */
    radiological?: boolean;
    /** Changes when a new folder is loaded; drops the remembered windows. */
    dataset?: number;
    /** All colormap names, and the ones that are label tables: NiiVue draws no
     *  continuous colorbar for those. */
    onColormaps?: (names: string[], labelNames: string[]) => void;
    onLocation?: (loc: PickedLocation) => void;
    /** Reports the displayed window (cal_min/cal_max) after each load or
     *  re-window, so the caller can caption the colorbar with real numbers. */
    onRange?: (lo: number, hi: number) => void;
  } = $props();

  let canvas: HTMLCanvasElement;
  let nv: InstanceType<typeof NiiVueGPU> | null = null;
  let ready = $state(false);
  let loadedVolume: File | null = null;
  let loadedName = "";
  // Bumped to force a reload of the same File (window reset on a loaded output).
  let reloadTick = $state(0);

  // Display windows the user set by dragging, per volume name. A recompute
  // reuses its name, so the window survives parameter changes instead of being
  // re-autoscaled; switching outputs and back also keeps it.
  const userWindows = new Map<string, [number, number]>();
  // The window this component is applying itself, so the volumeUpdated event
  // it triggers is not mistaken for a user drag.
  let applyingWindow: [number, number] | null = null;

  // 2D zoom and pan, NiiVue's pan2Dxyzmm [x, y, z, zoom]. Kept here and
  // re-applied after every load so a recompute does not reset it.
  let pan2D: [number, number, number, number] = [0, 0, 0, 1];
  let crosshairMm: [number, number, number] | null = null;
  let zoomLevel = $state(1);

  // Re-window the displayed volume to a robust 2nd–98th-percentile intensity
  // range (subsampled), then refresh. This is the auto-window NiiVue applies to
  // a fresh load; we re-assert it for recomputed volumes because their range
  // moves with the parameters (e.g. softplus / strength), and the cal_min/cal_max
  // baked into the encoded header are the raw min/max, which a few bright voxels
  // can wash out. Low end is kept near the true minimum so dark SWI veins are not
  // clipped.
  function autoscaleWindow() {
    const v = nv?.volumes?.[0];
    if (!nv || !v?.img) return;
    const img = v.img;
    const slope = v.hdr?.scl_slope || 0;
    const inter = v.hdr?.scl_inter || 0;
    const scaled = slope !== 0 && (slope !== 1 || inter !== 0);
    const stride = Math.max(1, Math.floor(img.length / 100_000));
    const s: number[] = [];
    for (let i = 0; i < img.length; i += stride) {
      const val = scaled ? img[i] * slope + inter : img[i];
      if (Number.isFinite(val)) s.push(val);
    }
    if (s.length < 8) return;
    s.sort((a, b) => a - b);
    const q = (p: number) =>
      s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
    let lo = q(0.02);
    let hi = q(0.98);
    if (!(hi > lo)) {
      lo = s[0];
      hi = s[s.length - 1];
    }
    if (!(hi > lo)) return;
    applyWindow(lo, hi);
  }

  function applyWindow(lo: number, hi: number) {
    if (!nv) return;
    applyingWindow = [lo, hi];
    // setVolume emits volumeUpdated synchronously, before its first await.
    const done = nv.setVolume(0, { calMin: lo, calMax: hi });
    applyingWindow = null;
    done
      .then(() => onRange?.(lo, hi))
      .catch((err: unknown) => console.error("setVolume(window) failed:", err));
  }

  // Change the colormap but keep the window. NiiVue's CT presets carry their
  // own Hounsfield window (180..600 for Ct_bones), which would otherwise replace
  // the displayed one and be stored as if the user had dragged it.
  function applyColormap(cm: string): Promise<void> {
    const v = nv?.volumes?.[0];
    if (!nv || !v) return Promise.resolve();
    const lo = v.calMin;
    const hi = v.calMax;
    applyingWindow = [lo, hi];
    const done = nv.setVolume(0, { colormap: cm, calMin: lo, calMax: hi });
    applyingWindow = null;
    return done;
  }

  /** Drop the user's window for the shown volume and restore the automatic one. */
  function resetWindow() {
    userWindows.delete(loadedName);
    if (autoscale) autoscaleWindow();
    else {
      loadedVolume = null;
      reloadTick++;
    }
  }

  function applyPan() {
    if (!nv) return;
    nv.pan2Dxyzmm = [...pan2D];
    zoomLevel = pan2D[3];
  }

  /** Zoom the 2D slices by `factor`, keeping the crosshair point fixed on screen. */
  function zoomBy(factor: number) {
    if (!nv) return;
    const cur = Array.from(nv.pan2Dxyzmm);
    const z = Math.max(1, Math.min(10, Math.round(cur[3] * factor * 10) / 10));
    if (z === 1) return resetZoom();
    // NiiVue shows the window [c - R/z - pan, c + R/z - pan] about the volume
    // centre c, so the crosshair offset d = p - c stays put on screen when
    // (d + pan) * z is unchanged.
    const v = nv.volumes?.[0];
    const p = crosshairMm;
    const d = [0, 1, 2].map((i) =>
      v && p ? p[i] - (v.extentsMin[i] + v.extentsMax[i]) / 2 : 0,
    );
    const k = cur[3] / z;
    pan2D = [
      (d[0] + cur[0]) * k - d[0],
      (d[1] + cur[1]) * k - d[1],
      (d[2] + cur[2]) * k - d[2],
      z,
    ];
    applyPan();
  }

  function resetZoom() {
    pan2D = [0, 0, 0, 1];
    applyPan();
  }

  // The window NiiVue is actually displaying. Read back rather than assumed:
  // on a plain load NiiVue derives cal_min/cal_max itself, and after
  // autoscaleWindow() they are the percentile clip. Either way this is what the
  // colorbar gradient spans, so it is what the caption must quote.
  function reportRange() {
    const v = nv?.volumes?.[0];
    if (!v) return;
    const lo = v.calMin;
    const hi = v.calMax;
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) onRange?.(lo, hi);
  }

  onMount(() => {
    nv = new NiiVueGPU({
      backgroundColor: [0.06, 0.06, 0.06, 1],
      crosshairColor: [1, 0, 0, 1],
      is3DCrosshairVisible: true,
      volumeIsNearestInterpolation: !smooth,
      // Snap the crosshair to voxel centres. Without it NiiVue uses a continuous
      // sub-voxel position, so on oblique / anisotropic acquisitions the shown
      // slice flips between adjacent voxels as the crosshair crosses boundaries
      // (the "jumping between two slices" / back-and-forth shift). Snapping steps
      // cleanly one voxel at a time.
      isSnapToVoxelCenters: true,
      // Letterbox a single 2D view to its mm aspect ratio, as zoomBy() assumes,
      // instead of stretching the tile (and its scroll area) over the canvas.
      isSingleViewFillCanvas: false,
    });

    const onLocationChange = (event: CustomEvent<NiiVueLocation>) => {
      const d = event.detail;
      if (!d?.mm || !d?.vox) return;
      crosshairMm = [d.mm[0], d.mm[1], d.mm[2]];
      onLocation?.({
        voxel: [d.vox[0], d.vox[1], d.vox[2]],
        mm: [d.mm[0], d.mm[1], d.mm[2]],
        value: d.values?.[0]?.value ?? null,
      });
    };

    // A contrast / windowing drag (right mouse button) on volume 0.
    const onVolumeUpdated = (event: CustomEvent<VolumeUpdatedDetail>) => {
      const d = event.detail;
      if (applyingWindow || d?.volumeIndex !== 0 || !loadedName) return;
      const lo = Number(d.changes?.calMin);
      const hi = Number(d.changes?.calMax);
      if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)) return;
      userWindows.set(loadedName, [lo, hi]);
      onRange?.(lo, hi);
    };

    // Ctrl + wheel zooms; the plain wheel keeps stepping through slices.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      // NiiVue's own wheel listener sits on the same canvas; this one is registered
      // first, so the immediate stop keeps it from also stepping the slice.
      e.stopImmediatePropagation();
      zoomBy(e.deltaY < 0 ? 1.25 : 0.8);
    };
    canvas.addEventListener("wheel", onWheel, { capture: true, passive: false });

    nv.attachToCanvas(canvas).then(() => {
      nv!.addEventListener("locationChange", onLocationChange);
      nv!.addEventListener("volumeUpdated", onVolumeUpdated);
      ready = true;
      onColormaps?.(nv!.colormaps, nv!.colormapNames("label"));
    });

    return () => {
      nv?.removeEventListener("locationChange", onLocationChange);
      nv?.removeEventListener("volumeUpdated", onVolumeUpdated);
      canvas.removeEventListener("wheel", onWheel, { capture: true });
    };
  });

  // (Re)load the base volume when a different File is passed. We key on the
  // File reference, NOT volumeName: recomputed volumes reuse the same display
  // name, so keying on the name would skip the reload and the view would never
  // refresh on a parameter change. Each recompute hands us a fresh File object,
  // so the reference is the correct identity. loadVolumes replaces the whole
  // volume set, so switching outputs needs no explicit removal.
  $effect(() => {
    void reloadTick;
    if (!nv || !ready) return;
    if (volume === loadedVolume) return;
    if (!volume) {
      loadedVolume = null;
      return;
    }
    const reloaded = volume;
    const name = volumeName;
    nv
      // NaN bounds ask for the image's own window rather than a CT preset's.
      .loadVolumes([{ url: volume, name, colormap, calMin: NaN, calMax: NaN }])
      .then(() => {
        loadedVolume = reloaded;
        loadedName = name;
        const kept = userWindows.get(name);
        if (kept) applyWindow(kept[0], kept[1]);
        else if (autoscale) autoscaleWindow();
        else reportRange();
        // Re-assert view, orientation and zoom in case loadVolumes reset them.
        nv!.isRadiological = radiological;
        applyView(view);
        applyPan();
      })
      .catch((err: unknown) => console.error("loadVolumes failed:", err));
  });

  // NiiVue draws the colorbar itself, so the gradient always matches the active
  // colormap -- including any the user picks from the dropdown, which a
  // hand-rolled CSS gradient could not follow (this NiiVue build exports no
  // colormap LUT accessor). The units caption is ours and lives in App.svelte.
  $effect(() => {
    const want = showColorbar;
    if (!nv || !ready) return;
    try {
      nv.isColorbarVisible = want;
    } catch {
      /* older NiiVue without the colorbar toggle — no caption, no harm */
    }
  });

  // Apply the colormap in place when it changes (no reload).
  $effect(() => {
    const cm = colormap;
    if (!nv || !ready || nv.volumes.length === 0) return;
    applyColormap(cm).catch((err: unknown) =>
      console.error("setVolume(colormap) failed:", err),
    );
  });

  $effect(() => {
    const r = radiological;
    if (!nv || !ready) return;
    nv.isRadiological = r;
    nv.drawScene?.();
  });

  $effect(() => {
    void dataset;
    userWindows.clear();
    // a drag on the previous folder's image must not be stored for the new one
    loadedName = "";
  });

  // Toggle trilinear (smooth) / nearest interpolation.
  $effect(() => {
    if (!nv || !ready) return;
    nv.volumeIsNearestInterpolation = !smooth;
    nv.drawScene?.();
  });

  // Apply the view. "multi" is multiplanar with the axial pane enlarged as the
  // hero (transversal large, coronal/sagittal/render small); the others are a
  // single full-pane orientation or the 3D render. heroFraction must be reset to
  // 0 off multi or NiiVue keeps enlarging a pane in the single-plane views.
  function applyView(v: ViewMode) {
    if (!nv) return;
    const n = nv as unknown as {
      sliceType: number;
      heroSliceType: number;
      heroFraction: number;
      drawScene?: () => void;
    };
    if (v === "multi") {
      n.heroSliceType = SLICE_AXIAL;
      n.heroFraction = 0.6;
      n.sliceType = 3; // MULTIPLANAR
    } else {
      n.heroFraction = 0;
      n.sliceType = VIEW_SLICE[v];
    }
    n.drawScene?.();
  }

  $effect(() => {
    const v = view;
    if (!nv || !ready) return;
    applyView(v);
  });
</script>

<div class="brain">
  <canvas bind:this={canvas}></canvas>
  {#if volume}
    <div class="view-ctl">
      <button type="button" onclick={() => zoomBy(0.8)} title="Zoom out (Ctrl + wheel)">-</button>
      <button type="button" onclick={resetZoom} title="Reset zoom">{zoomLevel.toFixed(1)}x</button>
      <button type="button" onclick={() => zoomBy(1.25)} title="Zoom in about the crosshair (Ctrl + wheel)">+</button>
      <button
        type="button"
        onclick={resetWindow}
        title="Reset the intensity window (set it by dragging with the right mouse button)"
        >Auto window</button
      >
    </div>
  {/if}
  {#if !volume}
    <div class="overlay-msg">no volume selected</div>
  {/if}
</div>

<style>
  .brain {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 400px;
    background: #0a0a0a;
    border-radius: 8px;
    overflow: hidden;
  }
  canvas {
    width: 100%;
    height: 100%;
    display: block;
  }
  .view-ctl {
    position: absolute;
    top: 6px;
    right: 6px;
    display: flex;
    gap: 4px;
  }
  .view-ctl button {
    background: rgba(30, 30, 30, 0.8);
    color: #ccc;
    border: 1px solid #444;
    border-radius: 4px;
    padding: 2px 8px;
    font-size: 12px;
    cursor: pointer;
  }
  .view-ctl button:hover {
    color: #fff;
    border-color: #777;
  }
  .overlay-msg {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #555;
    pointer-events: none;
  }
</style>
