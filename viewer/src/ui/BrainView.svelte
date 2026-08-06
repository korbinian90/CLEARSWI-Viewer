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
  import type { NiiVueLocation } from "@niivue/niivue/webgl2";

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
    onColormaps?: (names: string[]) => void;
    onLocation?: (loc: PickedLocation) => void;
    /** Reports the displayed window (cal_min/cal_max) after each load or
     *  re-window, so the caller can caption the colorbar with real numbers. */
    onRange?: (lo: number, hi: number) => void;
  } = $props();

  let canvas: HTMLCanvasElement;
  let nv: InstanceType<typeof NiiVueGPU> | null = null;
  let ready = $state(false);
  let loadedVolume: File | null = null;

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
    nv.setVolume(0, { calMin: lo, calMax: hi })
      .then(() => onRange?.(lo, hi))
      .catch((err: unknown) =>
        console.error("autoscale setVolume failed:", err),
      );
  }

  // The window NiiVue is actually displaying. Read back rather than assumed:
  // on a plain load NiiVue derives cal_min/cal_max itself, and after
  // autoscaleWindow() they are the percentile clip. Either way this is what the
  // colorbar gradient spans, so it is what the caption must quote.
  function reportRange() {
    const v = nv?.volumes?.[0];
    if (!v) return;
    // cal_min / cal_max are loosely typed in this NiiVue build, so coerce
    // rather than trust the declaration.
    const lo = Number(v.cal_min);
    const hi = Number(v.cal_max);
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
    });

    const onLocationChange = (event: CustomEvent<NiiVueLocation>) => {
      const d = event.detail;
      if (!d?.mm || !d?.vox) return;
      onLocation?.({
        voxel: [d.vox[0], d.vox[1], d.vox[2]],
        mm: [d.mm[0], d.mm[1], d.mm[2]],
        value: d.values?.[0]?.value ?? null,
      });
    };

    nv.attachToCanvas(canvas).then(() => {
      nv!.addEventListener("locationChange", onLocationChange);
      ready = true;
      try {
        onColormaps?.(nv!.colormaps);
      } catch {
        /* older NiiVue without the colormaps getter — parent keeps its default */
      }
    });

    return () => {
      nv?.removeEventListener("locationChange", onLocationChange);
    };
  });

  // (Re)load the base volume when a different File is passed. We key on the
  // File reference, NOT volumeName: recomputed volumes reuse the same display
  // name, so keying on the name would skip the reload and the view would never
  // refresh on a parameter change. Each recompute hands us a fresh File object,
  // so the reference is the correct identity. loadVolumes replaces the whole
  // volume set, so switching outputs needs no explicit removal.
  $effect(() => {
    if (!nv || !ready) return;
    if (volume === loadedVolume) return;
    if (!volume) {
      loadedVolume = null;
      return;
    }
    const reloaded = volume;
    nv
      .loadVolumes([{ url: volume, name: volumeName, colormap }])
      .then(() => {
        loadedVolume = reloaded;
        if (autoscale) autoscaleWindow();
        else reportRange();
        // Re-assert the view in case loadVolumes reset the slice type.
        applyView(view);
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
    nv.setVolume(0, { colormap: cm }).catch((err: unknown) =>
      console.error("setVolume(colormap) failed:", err),
    );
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
