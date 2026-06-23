// CLEAR-SWI "later part", in native TypeScript on Float32Arrays.
//
// Architecture decision: all voxel math lives here as direct typed-array
// operations, NOT delegated to niimath WASM. niimath operates file-in/file-out,
// which would mean (de)serialising a NIfTI on every slider change; our pipeline
// is purely per-voxel elementwise math that is trivial and faster in TS on the
// typed arrays NiiVue already hands us. There are NO spatial operations here:
// the phase input is assumed to have been high-pass filtered upstream (in ICE
// or the Julia reference) before export, so the viewer never smooths or filters
// spatially - it just maps the pre-filtered phase through the tanh mask.
//
// Pipeline (all per-voxel except the local min for the projection):
//   1. combine echoes (RSS / average / last / echo_n)            -> combined mag
//   2. optional softplus scaling                                  -> scaled mag
//   3. tanh phase mask from the (pre-filtered) phase + strength   -> mask
//   4. SWI = magnitude * mask
//   5. mIP = minimum-intensity projection over N slices
//
// SwiPipeline caches the two parameter-stable boundaries (echo-combined
// magnitude and the selected phase); everything downstream recomputes per
// change. The module works purely on voxel arrays + dims - it does not know
// about NIfTI files; serialising a result for NiiVue is the caller's job.
//
// NB: the RSS combination and the tanh phase mask follow CLEAR-SWI. The softplus
// and the non-tanh phase-scaling variants are proof-of-concept approximations to
// be refined against the Julia reference.

/** A 3D/4D voxel volume in NIfTI order (x fastest; echoes as the 4th dim). */
export interface Volume4D {
  data: Float32Array;
  /** [nx, ny, nz, nt]; nt is the echo count (1 for 3D). */
  dims: [number, number, number, number];
  /** nx * ny * nz. */
  nxyz: number;
}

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
  /** Apply the recovered coil-sensitivity correction to each echo before
   *  combining. Only takes effect when a sensitivity field was supplied to the
   *  pipeline (see `sensitivityFactor`); a no-op otherwise. */
  correctSensitivity: boolean;
}

// ---- echo combination ------------------------------------------------------

/**
 * Combine the echoes of a (possibly 4D) magnitude into one 3D volume.
 *
 * When `sensFactor` is supplied (length nxyz), each echo voxel is multiplied by
 * it before combination - this is the recovered coil-sensitivity correction
 * (`sensitivityFactor`). Because the field is echo-independent and RSS is
 * degree-1 homogeneous, correcting per echo then RSS-combining equals combining
 * then correcting, so this reproduces the ICE recon's corrected magnitude. The
 * multiply stays inside the existing per-voxel loop, so there is no extra 4D
 * allocation - still inside the no-spatial-ops contract.
 */
export function combineEchoes(
  mag: Volume4D,
  mode: MagCombine,
  echoIndex: number,
  sensFactor: Float32Array | null = null,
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
          let v = data[off + s];
          if (sensFactor) v *= sensFactor[s];
          out[s] += v * v;
        }
      }
      for (let s = 0; s < nxyz; s++) out[s] = Math.sqrt(out[s]);
      break;
    }
    case "average": {
      for (let e = 0; e < nt; e++) {
        const off = e * nxyz;
        for (let s = 0; s < nxyz; s++) {
          let v = data[off + s];
          if (sensFactor) v *= sensFactor[s];
          out[s] += v;
        }
      }
      const inv = 1 / Math.max(1, nt);
      for (let s = 0; s < nxyz; s++) out[s] *= inv;
      break;
    }
    case "last": {
      const off = (nt - 1) * nxyz;
      for (let s = 0; s < nxyz; s++) {
        const v = data[off + s];
        out[s] = sensFactor ? v * sensFactor[s] : v;
      }
      break;
    }
    case "echo": {
      const e = Math.min(Math.max(0, echoIndex), nt - 1);
      const off = e * nxyz;
      for (let s = 0; s < nxyz; s++) {
        const v = data[off + s];
        out[s] = sensFactor ? v * sensFactor[s] : v;
      }
      break;
    }
  }
  return out;
}

// ---- sensitivity correction (recovered field) ------------------------------

/** Signal floor for the field recovery, as a fraction of the echo-combined
 *  magnitude's high quantile. Below it (the background, where both source
 *  magnitudes go toward zero / a fill value and the ratio is meaningless) no
 *  correction is applied. */
const SENS_SIGNAL_FRACTION = 1e-3;

/**
 * Recover the per-voxel coil-sensitivity correction *factor* from the two
 * magnitudes ICE already exports, with no ICE changes. ICE divides a smooth
 * sensitivity field `b(x)` out of the echo-combined magnitude:
 *
 *   field  b = echoCombined / corrected            (the divided-out field)
 *   factor f = 1 / b = corrected / echoCombined    (what each echo is multiplied by)
 *
 * Multiplying each per-echo magnitude by `f` then RSS-combining reproduces the
 * recon's `corrected` magnitude, because `b` is echo-independent and RSS is
 * degree-1 homogeneous (`RSS(m_e / b) = RSS(m_e) / b`).
 *
 * Scaling caveat: the two ICE series use different display scalings
 * (`_EchoCombined` carries a RescaleSlope; `_sensitivity_corrected_mag` does
 * not), so `f` is recovered only up to a global constant. That is benign here -
 * `f` is only ever a multiplier and the downstream softplus rescale is quantile
 * based (scale-relative), so a constant factor shifts absolute intensity but
 * not contrast or structure.
 *
 * Guards: outside the brain both magnitudes approach zero (or a fill value) and
 * the ratio is undefined, so where `echoCombined` is below a small fraction of
 * its high quantile we leave the voxel uncorrected (factor 1). `echoCombined`
 * and `corrected` must share the per-echo magnitude's spatial grid; the caller
 * slices any stray 4th dimension off first.
 */
export function sensitivityFactor(
  echoCombined: Float32Array,
  corrected: Float32Array,
): Float32Array {
  const n = Math.min(echoCombined.length, corrected.length);
  const floor = SENS_SIGNAL_FRACTION * sampledQuantile(echoCombined, 0.99);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const c = echoCombined[i];
    const f = c > floor ? corrected[i] / c : 1;
    out[i] = Number.isFinite(f) ? f : 1;
  }
  return out;
}

/** Representative phase: the last (highest-contrast) echo of a possibly-4D
 *  phase volume. The phase is assumed to be pre-high-pass-filtered upstream. */
export function selectPhase(phase: Volume4D): Float32Array {
  const { data, dims, nxyz } = phase;
  const off = (dims[3] - 1) * nxyz;
  return data.slice(off, off + nxyz);
}

/** Siemens 12-bit phase resolution. The recon stores phase
 *  as `pixel = phase_rad * 4096/(2π) + 2048`, i.e. [-π,π] -> [0,4096]. */
const PHASE_PIXEL_RANGE = 4096;

/**
 * Convert a phase map to radians, auto-detecting the stored convention. ICE
 * writes phase scaled to a 12-bit pixel range,
 * and a DICOM->NIfTI conversion may or may not have applied
 * the RescaleSlope/Intercept. We detect from the value range:
 *   - already radians (|x| <= ~4)            -> unchanged
 *   - raw pixels [0, 4096]                    -> x * 2π/4096 − π   (0=-π, 4096=+π)
 *   - legacy signed [-4096, 4096] (4096 == π) -> x * π/4096
 * The tanh phase-mask math expects radians, so this runs at the phase boundary.
 */
export function phaseToRadians(phase: Float32Array): Float32Array {
  let mn = Infinity;
  let mx = -Infinity;
  const stride = Math.max(1, Math.floor(phase.length / 100_000));
  for (let i = 0; i < phase.length; i += stride) {
    const v = phase[i];
    if (!Number.isFinite(v)) continue;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  if (!Number.isFinite(mn)) return phase;

  const maxAbs = Math.max(Math.abs(mn), Math.abs(mx));
  // Combined/wrapped phase in radians lives in [-π, π]; allow headroom for
  // filtered/unwrapped phase before treating values as a scaled pixel range.
  if (maxAbs <= 4) return phase;

  const out = new Float32Array(phase.length);
  if (mn >= -1) {
    // Raw Siemens 12-bit pixels [0, 4096] -> [-π, π].
    const slope = (2 * Math.PI) / PHASE_PIXEL_RANGE;
    for (let i = 0; i < phase.length; i++) out[i] = phase[i] * slope - Math.PI;
  } else {
    // Legacy signed Siemens phase [-4096, 4096] -> [-π, π] (4096 ≡ π).
    const slope = Math.PI / PHASE_PIXEL_RANGE;
    for (let i = 0; i < phase.length; i++) out[i] = phase[i] * slope;
  }
  return out;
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

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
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
 * selected phase) so a slider drag only re-runs the cheap downstream steps.
 * Operates purely on voxel arrays - no NIfTI knowledge, no spatial filtering
 * (phase is assumed pre-high-pass-filtered upstream).
 */
export class SwiPipeline {
  readonly dims: [number, number, number];
  readonly nt: number;
  /** True when a recovered sensitivity field was supplied, so the
   *  `correctSensitivity` parameter has an effect. */
  readonly hasField: boolean;
  private readonly mag: Volume4D;
  private readonly phase: Volume4D;
  /** Per-voxel sensitivity-correction multiplier (length nxyz), or null. */
  private readonly sensFactor: Float32Array | null;
  private magCache: { key: string; data: Float32Array } | null = null;
  private phaseCache: Float32Array | null = null;
  private swiCache: { key: string; data: Float32Array } | null = null;
  private mipCache: { key: string; data: Float32Array } | null = null;

  constructor(
    mag: Volume4D,
    phase: Volume4D,
    sensFactor: Float32Array | null = null,
  ) {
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
    // Only honour a sensitivity field that matches the magnitude grid.
    this.sensFactor =
      sensFactor && sensFactor.length >= mag.nxyz ? sensFactor : null;
    this.hasField = this.sensFactor !== null;
    this.dims = [mag.dims[0], mag.dims[1], mag.dims[2]];
    this.nt = mag.dims[3];
  }

  /** The active sensitivity factor for these params (null = no correction). */
  private activeSens(p: SwiParams): Float32Array | null {
    return p.correctSensitivity ? this.sensFactor : null;
  }

  private combinedMag(p: SwiParams): Float32Array {
    const sens = this.activeSens(p);
    const key = `${p.magCombine}:${p.echoIndex}:${sens ? "c" : "u"}`;
    if (this.magCache && this.magCache.key === key) return this.magCache.data;
    const data = combineEchoes(this.mag, p.magCombine, p.echoIndex, sens);
    this.magCache = { key, data };
    return data;
  }

  /** The (pre-filtered) phase used for the mask, in radians, selected once and
   *  cached. Auto-rescales Siemens pixel-scaled phase back to radians. */
  private combinedPhase(): Float32Array {
    if (!this.phaseCache) {
      this.phaseCache = phaseToRadians(selectPhase(this.phase));
    }
    return this.phaseCache;
  }

  /** Parameters that affect the SWI (everything except the mIP window). */
  private swiKey(p: SwiParams): string {
    const sens = this.activeSens(p) ? "c" : "u";
    return `${p.magCombine}:${p.echoIndex}:${p.softplus}:${p.phaseStrength}:${p.phaseType}:${sens}`;
  }

  /** Compute (or return the cached) SWI for the given parameters. */
  computeSwi(p: SwiParams): Float32Array {
    const key = this.swiKey(p);
    if (this.swiCache && this.swiCache.key === key) return this.swiCache.data;
    let mag = this.combinedMag(p);
    if (p.softplus) mag = softplusScale(mag);
    const mask = phaseMask(this.combinedPhase(), p.phaseStrength, p.phaseType);
    const swi = multiply(mag, mask);
    this.swiCache = { key, data: swi };
    return swi;
  }

  /** Minimum-intensity projection of the SWI. Reuses the cached SWI, so when
   *  only mipSlices changes the SWI is not recomputed; cached on (swi, slices)
   *  so toggling the mIP view back on is instant. */
  computeMip(p: SwiParams): Float32Array {
    const swi = this.computeSwi(p);
    const key = `${this.swiKey(p)}|${p.mipSlices}`;
    if (this.mipCache && this.mipCache.key === key) return this.mipCache.data;
    const mip = minIP(swi, this.dims, p.mipSlices);
    this.mipCache = { key, data: mip };
    return mip;
  }
}
