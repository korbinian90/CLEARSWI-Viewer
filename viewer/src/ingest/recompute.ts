// Client-side re-implementation of CLEAR-SWI's "later part": the steps that
// turn a multi-echo combined magnitude + phase into an SWI and its mIP. This
// is what the live tuning panel drives.
//
// Pipeline (all in JS, on Float32 voxel data):
//   1. combine echoes (RSS / average / last / echo_n)          -> combined mag
//   2. optionally softplus-scale the combined magnitude        -> scaled mag
//   3. build a phase mask from the (filtered) phase + strength  -> mask
//   4. SWI = magnitude * mask
//   5. mIP = minimum intensity projection over N slices
//
// The two expensive, parameter-stable boundaries (echo-combined magnitude and
// the combined phase) are cached by SwiPipeline; everything downstream
// (softplus, mask, multiply, mIP) recomputes on every slider change.
//
// NB: the SNR/RSS combination and the tanh phase mask are implemented to match
// CLEAR-SWI. The softplus and the non-tanh phase-scaling variants are
// proof-of-concept approximations to be refined against the Julia reference.

import type { NiftiVolume } from "./nifti";

export type MagCombine = "SNR" | "average" | "last" | "echo";
export type PhaseScalingType =
  | "tanh"
  | "negativetanh"
  | "positive"
  | "negative"
  | "triangular";

export interface SwiParams {
  magCombine: MagCombine;
  /** 0-based echo index, used when magCombine === "echo". */
  echoIndex: number;
  softplus: boolean;
  /** Continuous 1..10; higher = stronger vein darkening (tanh). */
  phaseStrength: number;
  phaseType: PhaseScalingType;
  /** Number of slices in the minimum-intensity projection window. */
  mipSlices: number;
}

export interface SwiResult {
  swi: Float32Array;
  mip: Float32Array;
  dims: [number, number, number];
}

// ---- echo combination ------------------------------------------------------

/** Combine the echoes of a (possibly 4D) magnitude into one 3D volume. */
export function combineEchoes(
  mag: NiftiVolume,
  mode: MagCombine,
  echoIndex: number,
): Float32Array {
  const { data, dims, nxyz } = mag;
  const nt = dims[3];
  const out = new Float32Array(nxyz);

  switch (mode) {
    case "SNR": {
      // Root-sum-of-squares: the SNR-optimal magnitude combination when echo
      // weights are uniform.
      for (let e = 0; e < nt; e++) {
        const off = e * nxyz;
        for (let s = 0; s < nxyz; s++) {
          const v = data[off + s];
          out[s] += v * v;
        }
      }
      for (let s = 0; s < nxyz; s++) out[s] = Math.sqrt(out[s]);
      break;
    }
    case "average": {
      for (let e = 0; e < nt; e++) {
        const off = e * nxyz;
        for (let s = 0; s < nxyz; s++) out[s] += data[off + s];
      }
      const inv = 1 / Math.max(1, nt);
      for (let s = 0; s < nxyz; s++) out[s] *= inv;
      break;
    }
    case "last": {
      const off = (nt - 1) * nxyz;
      for (let s = 0; s < nxyz; s++) out[s] = data[off + s];
      break;
    }
    case "echo": {
      const e = Math.min(Math.max(0, echoIndex), nt - 1);
      const off = e * nxyz;
      for (let s = 0; s < nxyz; s++) out[s] = data[off + s];
      break;
    }
  }
  return out;
}

/** A representative single-echo / combined phase from a (possibly 4D) phase
 *  volume. CLEAR-SWI works on a high-pass-filtered combined phase; for this
 *  proof of concept we take the last echo (highest phase contrast). */
export function combinePhase(phase: NiftiVolume): Float32Array {
  const { data, dims, nxyz } = phase;
  const nt = dims[3];
  const off = (nt - 1) * nxyz;
  return data.slice(off, off + nxyz);
}

// ---- magnitude scaling -----------------------------------------------------

/** Robust quantile of a Float32Array, estimated from a subsample so we don't
 *  sort the whole brain on every recompute. */
function sampledQuantile(arr: Float32Array, q: number): number {
  const target = 50_000;
  const stride = Math.max(1, Math.floor(arr.length / target));
  const sample: number[] = [];
  for (let i = 0; i < arr.length; i += stride) {
    const v = arr[i];
    if (v > 0 && Number.isFinite(v)) sample.push(v);
  }
  if (sample.length === 0) return 0;
  sample.sort((a, b) => a - b);
  const idx = Math.min(
    sample.length - 1,
    Math.max(0, Math.round(q * (sample.length - 1))),
  );
  return sample[idx];
}

/**
 * Smooth soft-thresholding (softPLUS, not softmax). Suppresses the noise floor
 * while preserving bright structure:
 *   y = f * (x - offset)
 *   out = (log(1 + exp(-|y|)) + max(0, y)) / f
 * with offset a low quantile and f set from the magnitude's dynamic range.
 */
export function softplusScale(mag: Float32Array): Float32Array {
  const offset = sampledQuantile(mag, 0.1);
  const hi = sampledQuantile(mag, 0.95);
  const f = 4 / Math.max(1e-6, hi - offset);
  const out = new Float32Array(mag.length);
  for (let i = 0; i < mag.length; i++) {
    const y = f * (mag[i] - offset);
    out[i] = (Math.log1p(Math.exp(-Math.abs(y))) + Math.max(0, y)) / f;
  }
  return out;
}

// ---- phase mask ------------------------------------------------------------

/** Median of the strictly-positive entries (subsampled), used for the tanh
 *  threshold. Falls back to 0 when there are none. */
function medianPositive(phase: Float32Array): number {
  const target = 50_000;
  const stride = Math.max(1, Math.floor(phase.length / target));
  const pos: number[] = [];
  for (let i = 0; i < phase.length; i += stride) {
    const v = phase[i];
    if (v > 0 && Number.isFinite(v)) pos.push(v);
  }
  if (pos.length === 0) return 0;
  pos.sort((a, b) => a - b);
  return pos[pos.length >> 1];
}

/**
 * Build the phase mask. The tanh form follows CLEAR-SWI:
 *   m    = median(positive phase) * 10 / strength
 *   mask = (1 + tanh(1 - x/m)) / 2
 * The other types are simple variations on the same threshold m.
 */
export function phaseMask(
  phase: Float32Array,
  strength: number,
  type: PhaseScalingType,
): Float32Array {
  const med = medianPositive(phase) || 1e-6;
  const m = (med * 10) / Math.max(0.1, strength);
  const out = new Float32Array(phase.length);

  for (let i = 0; i < phase.length; i++) {
    const x = phase[i];
    let v: number;
    switch (type) {
      case "tanh":
        v = (1 + Math.tanh(1 - x / m)) / 2;
        break;
      case "negativetanh":
        // Mirror: emphasise negative phase instead of positive.
        v = (1 + Math.tanh(1 + x / m)) / 2;
        break;
      case "positive":
        // Linearly darken positive phase, clamp to [0, 1].
        v = clamp01(1 - Math.max(0, x) / m);
        break;
      case "negative":
        v = clamp01(1 - Math.max(0, -x) / m);
        break;
      case "triangular":
        v = clamp01(1 - Math.abs(x) / m);
        break;
    }
    out[i] = v;
  }
  return out;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ---- compose ---------------------------------------------------------------

function multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] * b[i];
  return out;
}

/** Minimum-intensity projection over a centred window of `n` slices in z. */
export function minIP(
  vol: Float32Array,
  dims: [number, number, number],
  n: number,
): Float32Array {
  const [nx, ny, nz] = dims;
  const sliceSize = nx * ny;
  const half = Math.floor(Math.max(1, n) / 2);
  const out = new Float32Array(vol.length);
  for (let z = 0; z < nz; z++) {
    const z0 = Math.max(0, z - half);
    const z1 = Math.min(nz - 1, z - half + n - 1);
    const base = z * sliceSize;
    for (let s = 0; s < sliceSize; s++) {
      let mn = Infinity;
      for (let zz = z0; zz <= z1; zz++) {
        const v = vol[zz * sliceSize + s];
        if (v < mn) mn = v;
      }
      out[base + s] = mn;
    }
  }
  return out;
}

/**
 * Caches the two parameter-stable boundaries (echo-combined magnitude and the
 * combined phase) so a slider drag only re-runs the cheap downstream steps.
 */
export class SwiPipeline {
  readonly dims: [number, number, number];
  readonly nt: number;
  private readonly mag: NiftiVolume;
  private readonly phase: NiftiVolume;
  private magCache: { key: string; data: Float32Array } | null = null;
  private phaseCache: Float32Array | null = null;

  constructor(mag: NiftiVolume, phase: NiftiVolume) {
    if (
      mag.dims[0] !== phase.dims[0] ||
      mag.dims[1] !== phase.dims[1] ||
      mag.dims[2] !== phase.dims[2]
    ) {
      throw new Error(
        "magnitude and phase have different spatial dimensions; cannot recompute SWI",
      );
    }
    this.mag = mag;
    this.phase = phase;
    this.dims = [mag.dims[0], mag.dims[1], mag.dims[2]];
    this.nt = mag.dims[3];
  }

  private combinedMag(p: SwiParams): Float32Array {
    const key = `${p.magCombine}:${p.echoIndex}`;
    if (this.magCache && this.magCache.key === key) return this.magCache.data;
    const data = combineEchoes(this.mag, p.magCombine, p.echoIndex);
    this.magCache = { key, data };
    return data;
  }

  private combinedPhase(): Float32Array {
    if (!this.phaseCache) this.phaseCache = combinePhase(this.phase);
    return this.phaseCache;
  }

  /** Run the full recompute for the given parameters. */
  compute(p: SwiParams): SwiResult {
    let mag = this.combinedMag(p);
    if (p.softplus) mag = softplusScale(mag);
    const mask = phaseMask(this.combinedPhase(), p.phaseStrength, p.phaseType);
    const swi = multiply(mag, mask);
    const mip = minIP(swi, this.dims, p.mipSlices);
    return { swi, mip, dims: this.dims };
  }
}
