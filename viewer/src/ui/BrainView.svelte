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

  /** Voxels of the loaded volume, read back from NiiVue (no extra parse) so
   *  ROI stats reuse NiiVue's own parse. `img` is the raw typed array in NIfTI
   *  voxel order; physical value = img[i] * slope + inter. */
  export interface VolumeData {
    img: ArrayLike<number>;
    dims: [number, number, number];
    nVox3D: number;
    slope: number;
    inter: number;
  }

  let {
    volume = null,
    volumeName = "",
    colormap = "gray",
    smooth = false,
    onColormaps = undefined,
    onLocation = undefined,
    onVolumeData = undefined,
  }: {
    /** NIfTI File to display as the base volume (loaded output or recomputed). */
    volume: File | null;
    /** Identity key — when this changes the volume is reloaded. */
    volumeName: string;
    colormap?: string;
    smooth?: boolean;
    onColormaps?: (names: string[]) => void;
    onLocation?: (loc: PickedLocation) => void;
    /** Reports the loaded volume's voxels (for ROI stats), or null when cleared. */
    onVolumeData?: (data: VolumeData | null) => void;
  } = $props();

  let canvas: HTMLCanvasElement;
  let nv: InstanceType<typeof NiiVueGPU> | null = null;
  let ready = $state(false);
  let loadedVolume: File | null = null;

  // Hand the base volume's voxels (already parsed by NiiVue) to the parent for
  // ROI stats, so we never re-parse the file ourselves.
  function reportVolumeData() {
    const v = nv?.volumes[0];
    if (!v || !v.img) {
      onVolumeData?.(null);
      return;
    }
    const d = v.dims;
    const dims: [number, number, number] = [d[1] || 1, d[2] || 1, d[3] || 1];
    const slope = v.hdr.scl_slope || 0;
    const inter = v.hdr.scl_inter || 0;
    const scaled = slope !== 0 && (slope !== 1 || inter !== 0);
    onVolumeData?.({
      img: v.img,
      dims,
      nVox3D: v.nVox3D ?? dims[0] * dims[1] * dims[2],
      slope: scaled ? slope : 1,
      inter: scaled ? inter : 0,
    });
  }

  onMount(() => {
    nv = new NiiVueGPU({
      backgroundColor: [0.06, 0.06, 0.06, 1],
      crosshairColor: [1, 0, 0, 1],
      is3DCrosshairVisible: true,
      volumeIsNearestInterpolation: !smooth,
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
      onVolumeData?.(null);
      return;
    }
    const reloaded = volume;
    nv
      .loadVolumes([{ url: volume, name: volumeName, colormap }])
      .then(() => {
        loadedVolume = reloaded;
        reportVolumeData();
      })
      .catch((err: unknown) => console.error("loadVolumes failed:", err));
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
