<script lang="ts">
  // Rectangular (voxel-box) ROI tool. The ROI is defined as index ranges in
  // the active volume's grid; stats (n / mean / std / min / max) are computed
  // over the volume's voxels inside the box and update live as the box or the
  // displayed volume changes. A "centre on crosshair" button seeds a small box
  // at the current NiiVue location.
  import type { PickedLocation, VolumeData } from "./BrainView.svelte";

  export interface Roi {
    enabled: boolean;
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    z0: number;
    z1: number;
  }

  let {
    volume,
    location,
    roi = $bindable(),
  }: {
    /** Displayed volume's voxels + scaling (read back from NiiVue), or null. */
    volume: VolumeData | null;
    location: PickedLocation | null;
    roi: Roi;
  } = $props();

  const dims = $derived(volume?.dims ?? null);

  function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
  }

  const stats = $derived.by(() => {
    if (!roi.enabled || !volume) return null;
    const { img, slope, inter } = volume;
    const [nx, ny, nz] = volume.dims;
    const x0 = clamp(Math.min(roi.x0, roi.x1), 0, nx - 1);
    const x1 = clamp(Math.max(roi.x0, roi.x1), 0, nx - 1);
    const y0 = clamp(Math.min(roi.y0, roi.y1), 0, ny - 1);
    const y1 = clamp(Math.max(roi.y0, roi.y1), 0, ny - 1);
    const z0 = clamp(Math.min(roi.z0, roi.z1), 0, nz - 1);
    const z1 = clamp(Math.max(roi.z0, roi.z1), 0, nz - 1);
    const sliceSize = nx * ny;
    let n = 0;
    let sum = 0;
    let sumSq = 0;
    let mn = Infinity;
    let mx = -Infinity;
    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) {
        const row = z * sliceSize + y * nx;
        for (let x = x0; x <= x1; x++) {
          const v = img[row + x] * slope + inter;
          if (!Number.isFinite(v)) continue;
          n++;
          sum += v;
          sumSq += v * v;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
    }
    if (n === 0) return { n: 0, mean: 0, std: 0, min: 0, max: 0 };
    const mean = sum / n;
    const variance = Math.max(0, sumSq / n - mean * mean);
    return { n, mean, std: Math.sqrt(variance), min: mn, max: mx };
  });

  function centreOnCrosshair() {
    if (!location || !dims) return;
    const [vx, vy, vz] = location.voxel;
    const [nx, ny, nz] = dims;
    const r = 8;
    roi.x0 = clamp(vx - r, 0, nx - 1);
    roi.x1 = clamp(vx + r, 0, nx - 1);
    roi.y0 = clamp(vy - r, 0, ny - 1);
    roi.y1 = clamp(vy + r, 0, ny - 1);
    roi.z0 = clamp(vz, 0, nz - 1);
    roi.z1 = clamp(vz, 0, nz - 1);
    roi.enabled = true;
  }

  function fmt(v: number): string {
    if (!Number.isFinite(v)) return "—";
    const a = Math.abs(v);
    if (a !== 0 && (a < 0.01 || a >= 1e5)) return v.toExponential(2);
    return v.toFixed(3);
  }
</script>

<div class="roi">
  <div class="head">
    <label class="enable">
      <input type="checkbox" bind:checked={roi.enabled} disabled={!volume} />
      ROI stats
    </label>
    <button
      type="button"
      class="ch-btn"
      onclick={centreOnCrosshair}
      disabled={!location || !volume}
      title="Seed a box centred on the current crosshair voxel"
    >
      Centre on crosshair
    </button>
    {#if location}
      <span class="loc">
        vox [{location.voxel[0]}, {location.voxel[1]}, {location.voxel[2]}]
        {#if location.value !== null}= {fmt(location.value)}{/if}
      </span>
    {/if}
  </div>

  {#if roi.enabled && volume && dims}
    <div class="ranges">
      {#each [["X", "x0", "x1", 0], ["Y", "y0", "y1", 1], ["Z", "z0", "z1", 2]] as [axis, lo, hi, di]}
        <label class="range">
          {axis}
          <input
            type="number"
            min="0"
            max={dims[di as number] - 1}
            bind:value={roi[lo as keyof Roi] as number}
          />
          –
          <input
            type="number"
            min="0"
            max={dims[di as number] - 1}
            bind:value={roi[hi as keyof Roi] as number}
          />
        </label>
      {/each}
    </div>

    {#if stats}
      <div class="grid">
        <div><span>n</span>{stats.n}</div>
        <div><span>mean</span>{fmt(stats.mean)}</div>
        <div><span>std</span>{fmt(stats.std)}</div>
        <div><span>min</span>{fmt(stats.min)}</div>
        <div><span>max</span>{fmt(stats.max)}</div>
      </div>
    {/if}
  {:else if !volume}
    <p class="hint">Select an output to enable ROI stats.</p>
  {/if}
</div>

<style>
  .roi {
    font-size: 0.82rem;
    color: #ccc;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .enable {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-weight: 600;
    color: #fff;
  }
  .ch-btn {
    background: #202024;
    color: #ccc;
    border: 1px solid #2c2c33;
    border-radius: 4px;
    padding: 0.2rem 0.5rem;
    font: inherit;
    font-size: 0.74rem;
    cursor: pointer;
  }
  .ch-btn:hover:not(:disabled) {
    border-color: #4a4a55;
    color: #fff;
  }
  .ch-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .loc {
    color: #888;
    font-variant-numeric: tabular-nums;
    font-size: 0.76rem;
  }
  .ranges {
    display: flex;
    gap: 1rem;
    flex-wrap: wrap;
    margin: 0.6rem 0;
  }
  .range {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    color: #aaa;
  }
  .range input {
    width: 3.5rem;
    background: #202024;
    color: #eee;
    border: 1px solid #2c2c33;
    border-radius: 4px;
    padding: 0.15rem 0.3rem;
    font: inherit;
  }
  .grid {
    display: flex;
    gap: 1.25rem;
    flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
  }
  .grid div {
    display: flex;
    flex-direction: column;
  }
  .grid span {
    color: #777;
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .hint {
    color: #888;
    margin: 0.4rem 0 0;
  }
</style>
