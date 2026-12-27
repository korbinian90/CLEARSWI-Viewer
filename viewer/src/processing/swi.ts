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
  | "symmetrictanh"
  | "positive"
  | "negative"
  | "triangular";

export interface SwiParams {
  magCombine: MagCombine;
  /** 0-based echo index, used when magCombine === "echo". */
  echoIndex: number;
  softplus: boolean;
  /** Continuous 0..10; 0 = no phase weighting (SWI = magnitude), higher =
   *  stronger vein darkening (tanh). */
  phaseStrength: number;
  phaseType: PhaseScalingType;
  /** Number of slices in the minimum-intensity projection window. */
  mipSlices: number;
  /** Apply the recovered coil-sensitivity correction to each echo before
   *  combining. Only takes effect when a sensitivity field was supplied to the
   *  pipeline; a no-op otherwise. */
  correctSensitivity: boolean;
  /** Soft phase-mask relaxation, in ICE's own vocabulary. Only takes effect on
   *  the production path (a resolvable tanh scale plus an exported weight); a
   *  no-op otherwise. */
  relaxation: RelaxationMode;
  /** Which family of border correction to apply once the relaxation is on.
   *  `ice` reproduces an ICE relaxation mode; `vqShell` is the viewer-only
   *  method, which has no ICE equivalent. */
  relaxMethod: RelaxMethod;
  /** `vqShell` only: how far to take the correction, 0 to 1. */
  shellStrength: number;
  /** `vqShell` only: shell width in mm, measured inward from the mask edge. */
  shellSizeMm: number;
  /**
   * The magnitude gate (`w_keepdark`), the term that keeps genuine signal
   * dropout dark. TRUE is the safe state and the default. Turning it off drops
   * `w_keepdark` out of the weight, leaving `w_vq` alone, which shows on the
   * image exactly what that term was protecting.
   *
   * **A preview with this off does not correspond to any ICE setting** - ICE
   * always applies the gate - so the UI must withdraw its `wipParam` claim while
   * it is off.
   */
  magnitudeGate: boolean;
}

/** The border-correction family. `ice` transfers to the scanner; `vqShell` does
 *  not, and the UI must not imply otherwise. */
export type RelaxMethod = "ice" | "vqShell";

/**
 * Defaults for the viewer-only shell method. `strength` 1.0 (full) takes the
 * mask to the same neutral level ICE's own blend reaches wherever its weight is
 * 0. `size` 10 mm covers the dark border band without reaching far enough
 * inward to weaken the bounded-shell property that is the point of the method.
 */
export const DEFAULT_SHELL_STRENGTH = 1;
export const DEFAULT_SHELL_SIZE_MM = 10;

/**
 * The parameter set the viewer opens with. Kept here rather than inline in
 * App.svelte so it is unit-testable: a defaults change is a product decision
 * (see the border correction below), and one has already been lost once to an
 * edit that silently matched nothing.
 */
export const DEFAULT_SWI_PARAMS: SwiParams = {
  magCombine: "SNR",
  echoIndex: 0,
  // The recon always softplus-scales and projects 8 slices, so the
  // out-of-the-box recompute matches `_CLEAR-SWI`.
  softplus: true,
  phaseStrength: 4,
  phaseType: "tanh",
  mipSlices: 8,
  // On when a sensitivity field is recoverable; a no-op otherwise, and also a
  // no-op on the exported path, where the magnitude is already corrected.
  correctSensitivity: true,
  // OFF, matching ICE (an unset relaxation mode now means off). The dark border
  // band this corrects for is scan-dependent and the correction costs contrast
  // on punctate findings, so it is not a price to pay on every scan.
  relaxation: "off",
  // The ICE family by default: its settings transfer to the scanner, and the
  // viewer-only shell method deliberately does not.
  relaxMethod: "ice",
  shellStrength: DEFAULT_SHELL_STRENGTH,
  shellSizeMm: DEFAULT_SHELL_SIZE_MM,
  // Protection ON. Turning it off is a diagnostic, and it makes the preview
  // correspond to no ICE setting at all.
  magnitudeGate: true,
};

/**
 * ICE's relaxation mode, using the words the recon logs
 * and the values a user takes to the scanner:
 *
 *   off      = 1   the stock tanh mask, w = 1 everywhere
 *   balanced = 2   ICE's default: relax only where the darkness is clustered
 *   strong   = 3   relax wherever the phase is untrustworthy, no clustering gate
 *   extended = 4   as balanced, but the magnitude gate is stood down where the
 *                  low-signal region is itself EXTENDED (see
 *                  `releaseExtendedLowSignal`) - experimental, and it weakens
 *                  the protection of focal low-signal findings by design
 *
 * "Strong", "Extended" and a re-gated "Balanced" all need the UNGATED weight.
 * Without it only "off" and the exported weight are available, and the exported
 * weight is only valid at the strength it was computed at - see
 * `clusteringGate`.
 */
export type RelaxationMode = "off" | "balanced" | "strong" | "extended";

/** The ICE relaxation-mode value for each mode, for display next to the control. */
export const RELAXATION_WIP: Record<RelaxationMode, number> = {
  off: 1,
  balanced: 2,
  strong: 3,
  extended: 4,
};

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

/** Bound on the recovered sensitivity correction factor (and its reciprocal).
 *  A receive-bias field is smooth and O(1); anything beyond this is the ratio
 *  diverging where one magnitude approaches zero, not a real correction. */
const SENS_FACTOR_LIMIT = 32;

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
 *
 * The ratio is then divided by its own in-signal median before use. That median
 * IS the arbitrary global constant described above, and normalising it away fixes
 * a real discontinuity: guarded (out-of-signal) voxels are assigned factor 1,
 * which is only the neutral value if the in-signal factors are themselves ~1.
 * With ICE's two series that roughly held. It does not hold for CLEAR-SWI.jl,
 * whose `combined_mag` (~5e-4 on the reference fixture) and
 * `sensitivity_corrected_mag` (~1) differ by the un-normalised `sensitivity`
 * field, giving a raw factor of ~3e3 in-brain against 1 outside - a step of three
 * orders of magnitude at the brain edge. After normalisation both sides are ~1.
 *
 * Only then is the (now scale-free) factor clamped to
 * `[1/SENS_FACTOR_LIMIT, SENS_FACTOR_LIMIT]`, which catches the genuine
 * divergence just above the signal floor where a large numerator meets a tiny
 * denominator. A receive-bias correction is smooth and O(1) once normalised, so
 * anything beyond this deliberately generous range is a blow-up, not a measurement.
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
    const f = c > floor ? corrected[i] / c : NaN;
    out[i] = Number.isFinite(f) ? f : NaN;
  }

  // Median of the in-signal ratios = the global scale between the two series.
  // Sampled so this stays cheap on full-resolution volumes.
  const stride = Math.max(1, Math.floor(n / 200_000));
  const sample: number[] = [];
  for (let i = 0; i < n; i += stride) {
    if (Number.isFinite(out[i])) sample.push(out[i]);
  }
  sample.sort((a, b) => a - b);
  const scale = sample.length ? sample[sample.length >> 1] : 1;
  const norm = Number.isFinite(scale) && scale > 0 ? 1 / scale : 1;

  for (let i = 0; i < n; i++) {
    const f = out[i];
    out[i] = Number.isFinite(f)
      ? Math.min(SENS_FACTOR_LIMIT, Math.max(1 / SENS_FACTOR_LIMIT, f * norm))
      : 1;
  }
  return out;
}

/**
 * The same correction factor, taken from the recon's own exported sensitivity
 * field `b(x)` rather than reconstructed from a ratio: `f = 1/b`.
 *
 * Prefer this whenever the field is present. `sensitivityFactor` above divides
 * two exported magnitudes, which recovers `b` only while both descend from the
 * same magnitude. PNAC broke that: there the prescan-normalized magnitude feeds
 * the CLEAR-SWI chain (and so both `echoCombined` and `correctedMag`) while the
 * per-echo export this factor gets applied to does not. The prescan step then
 * cancels out of the ratio, so the recovered factor carries only the smoothing
 * correction and applying it to the un-normalized echoes leaves - in fact
 * deepens - the receive bias it was supposed to remove. The field itself has no
 * such assumption baked in.
 *
 * Same conventions as `sensitivityFactor`: normalised by its own in-signal
 * median (the field's absolute scale is arbitrary and the downstream softplus
 * rescale is quantile based), background left uncorrected at factor 1, and the
 * result clamped to `[1/SENS_FACTOR_LIMIT, SENS_FACTOR_LIMIT]`.
 */
export function sensitivityFactorFromField(field: Float32Array): Float32Array {
  const n = field.length;
  const floor = SENS_SIGNAL_FRACTION * sampledQuantile(field, 0.99);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const b = field[i];
    const f = b > floor ? 1 / b : NaN;
    out[i] = Number.isFinite(f) ? f : NaN;
  }

  const stride = Math.max(1, Math.floor(n / 200_000));
  const sample: number[] = [];
  for (let i = 0; i < n; i += stride) {
    if (Number.isFinite(out[i])) sample.push(out[i]);
  }
  sample.sort((a, b) => a - b);
  const scale = sample.length ? sample[sample.length >> 1] : 1;
  const norm = Number.isFinite(scale) && scale > 0 ? 1 / scale : 1;

  for (let i = 0; i < n; i++) {
    const f = out[i];
    out[i] = Number.isFinite(f)
      ? Math.min(SENS_FACTOR_LIMIT, Math.max(1 / SENS_FACTOR_LIMIT, f * norm))
      : 1;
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

/**
 * Robust quantile of a Float32Array, estimated from a subsample (linear
 * interpolation, matching Julia's default `quantile`) so we don't sort the whole
 * brain on every recompute. By default only strictly-positive values count; pass
 * `positiveOnly = false` to include the background (zeros), which is what
 * CLEAR-SWI's `estimatequantile` does over the whole volume.
 */
function sampledQuantile(arr: Float32Array, q: number, positiveOnly = true): number {
  const target = 100_000;
  const stride = Math.max(1, Math.floor(arr.length / target));
  const sample: number[] = [];
  for (let i = 0; i < arr.length; i += stride) {
    const v = arr[i];
    if (!Number.isFinite(v)) continue;
    if (positiveOnly && !(v > 0)) continue;
    sample.push(v);
  }
  if (sample.length === 0) return 0;
  sample.sort((a, b) => a - b);
  const h = (sample.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, sample.length - 1);
  return sample[lo] + (h - lo) * (sample[hi] - sample[lo]);
}

/**
 * CLEAR-SWI magnitude softplus scaling (the recon / CLEARSWI.jl
 * `softplus_scaling(mag, true)`). Exactly:
 *   q      = quantile(mag, 0.8)        over the whole volume (background included)
 *   offset = q / 2,  factor = 2,  f = factor / offset
 *   sp(x)  = softplus(f·(x − offset)) / f       (numerically stable)
 *   out    = sp(x) − sp(0)             so background (0) maps to 0
 * Validated against CLEAR-SWI.jl `swimag`.
 *
 * NB: this must match exactly, not just up to a scale/offset - Pearson r is blind
 * to the `factor` (knee sharpness) and the `sp(0)` baseline, but the final SWI
 * intensities are not, so an approximation here makes the default look wrong even
 * at r ≈ 1.
 */
export function softplusScale(mag: Float32Array): Float32Array {
  const q = sampledQuantile(mag, 0.8, false);
  const offset = q / 2;
  const out = new Float32Array(mag.length);
  if (offset <= 0) {
    out.set(mag);
    return out;
  }
  const f = 2 / offset; // factor = 2
  const core = (arg: number) =>
    Math.log1p(Math.exp(-Math.abs(arg))) + Math.max(0, arg);
  const sp = (x: number) => core(f * (x - offset)) / f;
  const sp0 = sp(0);
  for (let i = 0; i < mag.length; i++) out[i] = sp(mag[i]) - sp0;
  return out;
}

/**
 * Per-voxel in-brain signal mask from the (echo-combined) magnitude: voxels
 * brighter than `frac` of a high (99th-percentile) magnitude quantile. Purely
 * elementwise - no spatial morphology, so it stays inside the no-spatial-ops
 * contract - it is just a brightness threshold that approximates CLEAR-SWI's
 * `robustmask`. Its only use is to confine the tanh phase-mask median to brain
 * tissue (see `phaseMask`): the combined high-pass-filtered phase is a B0-like
 * field whose out-of-brain values would otherwise skew the median. `frac = 0.1`
 * reproduces CLEAR-SWI's in-brain median (phase mask r ≈ 0.9999).
 */
export function signalMask(mag: Float32Array, frac = 0.1): Float32Array {
  const thr = frac * sampledQuantile(mag, 0.99);
  const out = new Float32Array(mag.length);
  for (let i = 0; i < mag.length; i++) out[i] = mag[i] > thr ? 1 : 0;
  return out;
}

// ---- phase mask ------------------------------------------------------------

/** Median of the strictly-positive entries (subsampled), used for the tanh
 *  threshold. When `mask` is given, only voxels with `mask > 0` count, matching
 *  CLEAR-SWI's `median(phase[brainmask & phase>0])`. `sign` multiplies each value
 *  before the positivity test, so `sign = -1` yields the median over the
 *  originally-*negative* phase (as the magnitude of the negated phase) - what the
 *  `negativetanh` scaling needs, mirroring CLEAR-SWI's `swiphase = -swiphase`
 *  before its median. Falls back to 0 when there are none. */
function medianPositive(
  phase: Float32Array,
  mask?: Float32Array,
  sign = 1,
): number {
  const target = 50_000;
  const stride = Math.max(1, Math.floor(phase.length / target));
  const pos: number[] = [];
  for (let i = 0; i < phase.length; i += stride) {
    if (mask && !(mask[i] > 0)) continue;
    const v = sign === 0 ? Math.abs(phase[i]) : sign * phase[i];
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
 *   m    = median(positive phase over the brain mask) * 10 / strength
 *   mask = (1 + tanh(1 - x/m)) / 2
 * The other types are simple variations on the same threshold m.
 *
 * `signal` is the in-brain magnitude mask (see `signalMask`): the median is
 * taken only over its voxels, matching CLEAR-SWI's `median(phase[mask & >0])`.
 * Without it the median would include the out-of-brain B0 field and the mask
 * would be too weak (phase mask r drops from ~0.9999 to ~0.975 vs the recon).
 *
 * The phase here must be the combined, unwrapped, high-pass-filtered phase
 * (what CLEAR-SWI feeds its mask). Applied to a raw *wrapped* phase the tanh
 * mask is meaningless (it correlates ~0 with the recon mask) - that is the
 * "corrupted phase" failure mode, not a bug in this function.
 *
 * Strength 0 means *no phase weighting*: the mask is identically 1, so
 * SWI = magnitude (the phase contributes nothing). This is a deliberate special
 * case, independent of `type`, not the limit of the tanh as strength -> 0.
 */
export function phaseMask(
  phase: Float32Array,
  strength: number,
  type: PhaseScalingType,
  signal?: Float32Array,
): Float32Array {
  const out = new Float32Array(phase.length);
  if (strength <= 0) {
    out.fill(1);
    return out;
  }
  // CLEAR-SWI's negativetanh negates the phase before taking the tanh median
  // (`swiphase = -swiphase`), so its scale `m` comes from the originally-negative
  // values, not the positive phase. Sample the median with the matching sign; the
  // negativetanh curve in the loop below is already the negated-phase tanh.
  const medSign = type === "negativetanh" ? -1 : type === "symmetrictanh" ? 0 : 1;
  const med = medianPositive(phase, signal, medSign) || 1e-6;
  const m = (med * 10) / strength;

  for (let i = 0; i < phase.length; i++) {
    const x = phase[i];
    let v: number;
    switch (type) {
      case "tanh":
        v = (1 + Math.tanh(1 - x / m)) / 2;
        break;
      case "negativetanh":
        // tanh of the negated phase: (1 + tanh(1 - (-x)/m))/2, with m taken over
        // the negative side (see medSign). Emphasises negative instead of
        // positive phase.
        v = (1 + Math.tanh(1 + x / m)) / 2;
        break;
      case "symmetrictanh":
        // the darkening of tanh and negative tanh added: both phase signs darken
        v = (Math.tanh(1 - x / m) + Math.tanh(1 + x / m)) / 2;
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

// ---- production phase mask ------
//
// The functions above (`phaseMask`, `signalMask`, `medianPositive`) are the
// exploratory path: they approximate the recon's tanh scale from the magnitude
// alone, because early exports carried nothing else. Everything below is the
// EXACT production tail, which needs the volumes the recon now exports
// (`_Romeo_VoxelQuality`, `_Romeo_Estimator_Mask`, `_Romeo_Mask`,
// `_CLEAR-SWI_relaxation_weight`). When those are present the production path
// is used and the exploratory one is not.
//
// Still strictly inside the viewer's contract: ONE whole-volume reduction (the
// weighted median) and then pure voxelwise arithmetic. No convolution, no
// morphology, no unwrapping - all of that arrived as an exported volume.

/** Reconciles the voxelquality-weighted median with the plain positive median
 *  used before it, so the scaling strength keeps its meaning. Identical in ICE
 *  and CLEARSWI.jl. */
export const WEIGHTED_MEDIAN_CALIB = 0.785;

/** `(1 + tanh(1)) / 2` - the phase-mask value of tissue with zero field, and the
 *  level the soft relaxation blends toward. */
export const NEUTRAL_LEVEL = 0.8807970779778823;

/** Where the ICE filtered-phase export puts the display half-range: the tanh has
 *  saturated by `3m`, so the export maps `[-3m, +3m]` onto `[0, 4095]` with
 *  `RescaleSlope = 3m/2048` and `RescaleIntercept = -3m`. */
const FIELD_EXPORT_HALFRANGE_IN_M = 3;
const FIELD_EXPORT_HALF_LEVELS = 2048;

/**
 * Recover the tanh scale `m` from the filtered-phase series' own RescaleSlope.
 *
 * The recon derives the export's display range and the tanh normalisation from
 * the SAME number, so the header and the mask can never disagree about it:
 *
 *   RescaleSlope = 3m / 2048     ->    m = slope * 2048 / 3
 *   RescaleIntercept = -3m       ->    slope * 2048 == -intercept   (free check)
 *
 * Returns null when the header carries no usable slope, or when the intercept
 * contradicts it (that means a converter rewrote the scaling, and a silently
 * wrong `m` would rescale the whole tanh). Raw Siemens phase passes the check
 * too, so call this for the filtered phase only. The identity scaling (slope 1, intercept 0) is "no scaling", as
 * CLEARSWI.jl writes its float `filtered_phase`, and carries no `m` either.
 */
export function scaleFromRescale(
  slope: number | undefined,
  intercept: number | undefined,
): number | null {
  if (!Number.isFinite(slope as number) || !((slope as number) > 0)) return null;
  const s = slope as number;
  if (s === 1 && !intercept) return null;
  const m = (s * FIELD_EXPORT_HALF_LEVELS) / FIELD_EXPORT_HALFRANGE_IN_M;
  if (Number.isFinite(intercept as number) && (intercept as number) !== 0) {
    const expected = -(s * FIELD_EXPORT_HALF_LEVELS);
    // float32 header round-trip: allow a relative slop of 1e-5.
    if (Math.abs((intercept as number) - expected) > 1e-5 * Math.abs(expected)) {
      return null;
    }
  }
  return m > 0 ? m : null;
}

/**
 * Weighted median of `|field|` with weight `clamp(vq, 0, 1)` over the estimator
 * mask, i.e. the recon's scaling median before its
 * `/ WEIGHTED_MEDIAN_CALIB`. Voxels count when `estimatorMask != 0 && vq > 0`,
 * as the recon does.
 *
 * "Weighted median" here is exactly ICE's definition: sort by value, accumulate
 * weight, return the first value at which the running weight reaches half the
 * total. Falls back to the plain median when the weights sum to zero.
 *
 * Computed by histogram narrowing rather than a full sort: a comparator sort of
 * ~5M value/weight pairs takes seconds on the main thread, while two linear
 * passes per refinement step plus one small exact sort give the identical
 * element in well under a second. Each pass narrows the value range by 1024x, so
 * the survivors collapse below the float32 spacing within a handful of rounds -
 * this is a faster route to the same answer, not an approximation.
 */
export function weightedMedianScale(
  field: Float32Array,
  vq: Float32Array,
  estimatorMask: Float32Array,
): number {
  const n = Math.min(field.length, vq.length, estimatorMask.length);

  // Masks arrive either as 0/1 or as the raw 0/4095 display units, depending on
  // whether the converter applied a RescaleSlope. Normalise on the observed max
  // so the "is this voxel in the mask" test is scale-free.
  let maskMax = 0;
  for (let i = 0; i < n; i++) if (estimatorMask[i] > maskMax) maskMax = estimatorMask[i];
  const maskThr = maskMax > 0 ? 0.5 * maskMax : 0.5;

  let count = 0;
  for (let i = 0; i < n; i++) {
    if (estimatorMask[i] > maskThr && vq[i] > 0) count++;
  }
  if (count === 0) return 0;

  const vals = new Float64Array(count);
  const wts = new Float64Array(count);
  let k = 0;
  let total = 0;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    if (!(estimatorMask[i] > maskThr) || !(vq[i] > 0)) continue;
    const v = Math.abs(field[i]);
    let w = vq[i];
    if (w > 1) w = 1;
    vals[k] = v;
    wts[k] = w;
    total += w;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    k++;
  }

  if (!(total > 0)) {
    // Plain median fallback, matching the recon.
    const plain = Array.from(vals).sort((a, b) => a - b);
    return plain[plain.length >> 1];
  }
  const half = total / 2;

  // Narrow to the bin holding the crossing point, keeping the exact weight that
  // sits strictly below it so the final accumulation starts from the true count.
  const BINS = 1024;
  let active = new Uint32Array(count);
  for (let i = 0; i < count; i++) active[i] = i;
  let nActive = count;
  let cumBelow = 0;

  for (let round = 0; round < 16 && nActive > 4096; round++) {
    const span = hi - lo;
    if (!(span > 0)) break;
    const hist = new Float64Array(BINS);
    const scale = BINS / span;
    for (let a = 0; a < nActive; a++) {
      const i = active[a];
      let b = Math.floor((vals[i] - lo) * scale);
      if (b < 0) b = 0;
      else if (b >= BINS) b = BINS - 1;
      hist[b] += wts[i];
    }
    let acc = cumBelow;
    let target = 0;
    for (let b = 0; b < BINS; b++) {
      if (acc + hist[b] >= half) {
        target = b;
        break;
      }
      acc += hist[b];
      target = b + 1;
    }
    if (target >= BINS) target = BINS - 1;
    // Re-select with the SAME bin formula so the survivors and `cumBelow` agree.
    const next = new Uint32Array(nActive);
    let m2 = 0;
    for (let a = 0; a < nActive; a++) {
      const i = active[a];
      let b = Math.floor((vals[i] - lo) * scale);
      if (b < 0) b = 0;
      else if (b >= BINS) b = BINS - 1;
      if (b === target) next[m2++] = i;
    }
    if (m2 === 0 || m2 === nActive) break; // no progress; fall through to the sort
    active = next;
    nActive = m2;
    cumBelow = acc;
    lo = lo + (target * span) / BINS;
    hi = lo + span / BINS;
  }

  const survivors = Array.from(active.subarray(0, nActive));
  survivors.sort((a, b) => vals[a] - vals[b]);
  let acc = cumBelow;
  for (let a = 0; a < survivors.length; a++) {
    acc += wts[survivors[a]];
    if (acc >= half) return vals[survivors[a]];
  }
  return vals[survivors[survivors.length - 1]];
}

/**
 * Recover `m` by inverting a phase mask the recon already shipped:
 *
 *   y = (1 + tanh(1 - F/m)) / 2   ->   F/m = 1 - atanh(2y - 1)   ->   m = F / that
 *
 * A per-voxel division followed by a median, so it is one reduction and stays
 * inside the viewer's contract. It needs no header and no declared strength,
 * which makes it the fallback when neither is available - and a free cross-check
 * when they are.
 *
 * Restrictions, all necessary:
 *  - the mask must be a tanh one: the other scaling types also give a value here,
 *    but a wrong one;
 *  - `y` near 0 or 1 sends `atanh` to infinity, so only the mid-range counts;
 *  - `F/m` near 0 makes the ratio ill-conditioned, so a minimum is imposed;
 *  - where the soft relaxation has moved the mask, the inversion is measuring
 *    the blend rather than the tanh, so `weight` (the exported relaxation
 *    weight) excludes those voxels;
 *  - `mask` confines it to the brain, since the recon forces the neutral value
 *    outside.
 *
 * Accuracy: exact on float CLEAR-SWI.jl output; on an ICE export the shipped
 * mask is quantised to 4095 levels, which limits it. Good enough to anchor a
 * slider, not good enough to prefer over the header.
 */
export function scaleFromShippedMask(
  field: Float32Array,
  shippedMask: Float32Array,
  mask?: Float32Array,
  weight?: Float32Array,
): number | null {
  const n = Math.min(field.length, shippedMask.length);
  let maskThr = 0.5;
  if (mask) {
    let mx = 0;
    for (let i = 0; i < n; i++) if (mask[i] > mx) mx = mask[i];
    if (mx > 0) maskThr = 0.5 * mx;
  }
  // The shipped mask may arrive as [0,1] or as raw 0..4095 display units.
  let ymax = 0;
  for (let i = 0; i < n; i++) if (shippedMask[i] > ymax) ymax = shippedMask[i];
  const yScale = ymax > 1.5 ? 1 / ymax : 1;

  const ratios: number[] = [];
  for (let i = 0; i < n; i++) {
    if (mask && !(mask[i] > maskThr)) continue;
    if (weight && !(weight[i] >= 0.999)) continue;
    const y = shippedMask[i] * yScale;
    if (!(y > 0.05) || !(y < 0.95)) continue;
    const t = 1 - Math.atanh(2 * y - 1);
    if (!(Math.abs(t) > 0.05)) continue;
    const r = field[i] / t;
    if (Number.isFinite(r) && r > 0) ratios.push(r);
  }
  if (ratios.length < 32) return null;
  ratios.sort((a, b) => a - b);
  const m = ratios[ratios.length >> 1];
  return m > 0 ? m : null;
}

// ---- the clustering gate (the one spatial operation) -----------------------
//
// The viewer's rule is voxelwise arithmetic and whole-volume reductions only.
// This is the single, deliberate exception, and it is worth stating why.
//
// ICE's soft relaxation is `w = max(w_vq, w_keepdark)` gated by
// `w <- 1 - (1 - w) * ramp(dens, 0.10, 0.35)`, where `dens` is the local density
// of DARK phase-mask voxels. The gate exists so only spatially extended darkness
// is relaxed - a vein or a microbleed is isolated and must stay dark. But "dark"
// means `phasemask < 0.5`, and the phase mask depends on the tanh scale, which
// depends on the scaling strength. So the exported weight is only valid at the
// strength the recon ran at: raising the strength makes many in-mask voxels
// newly dark, and ICE's exported weight on exactly those barely relaxes,
// because it was recorded when they were not dark.
//
// Recomputing the gate is therefore the difference between a slider that
// previews the relaxation and one that silently stops working as soon as it
// moves. It needs a 3 mm in-plane blur of a binary map - the cheapest spatial
// operation in the pipeline, and nothing like the 7.5 mm masked bias field or
// the unwrapping, which stay firmly out of scope.
//
// The ungated weight `max(w_vq, w_keepdark)` touches neither the scale nor the
// strength, so it is valid at every slider position. That is `phaseTrustWeight`.

/**
 * Box widths whose repeated application approximates a Gaussian, matching
 * the recon's box sizes (the standard Kovesi construction, which is
 * also what MriResearchTools' `getboxsizes` uses). Reproducing ICE's box cascade
 * rather than convolving a true Gaussian is deliberate: they differ by a few
 * percent at these widths, and the ramp this feeds has sharp thresholds.
 */
function boxesForGauss(sigma: number, n: number): number[] {
  if (!(sigma > 0)) return new Array(n).fill(1);
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal =
    (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  // Round half to even, as ICE and Julia both do.
  let m = Math.round(mIdeal);
  if (Math.abs(mIdeal - Math.floor(mIdeal) - 0.5) < 1e-9 && m % 2 !== 0) m -= 1;
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(i < m ? wl : wu);
  return out;
}

/** One box pass along a strided line, with ICE's shrinking-window edges (a
 *  partial window is divided by its own count, not zero-padded). */
function boxPass(
  src: Float32Array,
  dst: Float32Array,
  width: number,
  stride: number,
  lineLength: number,
  lineStarts: Int32Array,
): void {
  if (width < 3 || lineLength < width) {
    dst.set(src);
    return;
  }
  const radius = width >> 1;
  const rp1 = radius + 1;
  for (let k = 0; k < lineStarts.length; k++) {
    const base = lineStarts[k];
    let win = 0;
    for (let i = 0; i < radius; i++) win += src[base + i * stride];
    for (let i = 0; i < rp1; i++) {
      win += src[base + (radius + i) * stride];
      dst[base + i * stride] = win / (rp1 + i);
    }
    for (let i = rp1; i < lineLength - radius; i++) {
      win += src[base + (radius + i) * stride];
      win -= src[base + (i - rp1) * stride];
      dst[base + i * stride] = win / width;
    }
    for (let i = lineLength - radius; i < lineLength; i++) {
      win -= src[base + (i - rp1) * stride];
      dst[base + i * stride] = win / (radius + lineLength - i);
    }
  }
}

/**
 * In-plane Gaussian smoothing by ICE's three-box cascade. IN-PLANE ONLY: the
 * recon's mask stage is handed one slice per call, so every kernel it applies
 * is 2-D. Smoothing in 3D here would be a different filter, not a refinement.
 */
export function smoothInPlane(
  data: Float32Array,
  dims: [number, number, number],
  sigmaMm: number,
  pixdimMm: [number, number, number],
  /** Box passes. ICE uses 3 for a plain smooth and 4 for a masked one
   *  (plain vs masked smoothing). */
  passes = 3,
): Float32Array {
  const [nx, ny, nz] = dims;
  const boxesX = boxesForGauss(sigmaMm / (pixdimMm[0] || 1), passes);
  const boxesY = boxesForGauss(sigmaMm / (pixdimMm[1] || 1), passes);

  const rowStarts = new Int32Array(nz * ny);
  for (let z = 0, k = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) rowStarts[k++] = z * nx * ny + y * nx;
  }
  const colStarts = new Int32Array(nz * nx);
  for (let z = 0, k = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) colStarts[k++] = z * nx * ny + x;
  }

  let a = new Float32Array(data);
  let b = new Float32Array(data.length);
  for (let i = 0; i < passes; i++) {
    boxPass(a, b, boxesX[i], 1, nx, rowStarts);
    [a, b] = [b, a];
    boxPass(a, b, boxesY[i], nx, ny, colStarts);
    [a, b] = [b, a];
  }
  return a;
}

/**
 * Mask-normalised in-plane smoothing: `smooth(a*mask) / smooth(mask)`, zero
 * where no in-mask voxel is in reach.
 *
 * ICE instead fills outside the mask with NaN and runs a four-pass extrapolating
 * smoother that continues the local gradient. Normalised convolution
 * is a different, more conservative estimator; the two agree in the interior and
 * differ within about a kernel width of the mask edge. That is an approximation,
 * and it is why the recomputed gate is checked against ICE's own exported weight
 * rather than assumed correct.
 */
function smoothInPlaneMasked(
  data: Float32Array,
  mask: Float32Array,
  maskThr: number,
  dims: [number, number, number],
  sigmaMm: number,
  pixdimMm: [number, number, number],
): Float32Array {
  const n = data.length;
  const num = new Float32Array(n);
  const den = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const inside = mask[i] > maskThr ? 1 : 0;
    den[i] = inside;
    num[i] = inside && Number.isFinite(data[i]) ? data[i] : 0;
  }
  // Four passes, matching ICE's masked smoother (its plain smoother uses
  // three).
  const sn = smoothInPlane(num, dims, sigmaMm, pixdimMm, 4);
  const sd = smoothInPlane(den, dims, sigmaMm, pixdimMm, 4);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = sd[i] > 1e-6 ? sn[i] / sd[i] : 0;
  return out;
}

function ramp01(x: number, lo: number, hi: number): number {
  const t = (x - lo) / (hi - lo);
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/** ICE's soft-weighting constants. */
const DENS_LO = 0.1;
const DENS_HI = 0.35;
const DARK_LEVEL = 0.5;
const SIGMA_DENS_MM = 3;
const SIGMA_W_MM = 1;

/**
 * ICE's closing move on the relaxation weight, applied identically whichever
 * mode produced it: force the neutral value
 * outside the processed mask, smooth 1 mm in-plane so the relaxation has no
 * visible steps, and clamp.
 *
 * This is NOT optional for the ungated ("Strong") path. ICE exports its weight
 * after this step, so skipping it is measurably wrong: the smoothed weight
 * matches a Strong export closely, the raw ungated weight does not.
 */
function finishWeight(
  w: Float32Array,
  displayMask: Float32Array,
  thr: number,
  dims: [number, number, number],
  pixdimMm: [number, number, number],
): Float32Array {
  const n = w.length;
  const staged = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    staged[i] = displayMask[i] > thr && Number.isFinite(w[i]) ? w[i] : 1;
  }
  const sm = smoothInPlane(staged, dims, SIGMA_W_MM, pixdimMm);
  for (let i = 0; i < n; i++) sm[i] = sm[i] < 0 ? 0 : sm[i] > 1 ? 1 : sm[i];
  return sm;
}

/** The mask threshold that treats a 0/1 and a 0/4095 mask alike. */
function maskThreshold(displayMask: Float32Array, n: number): number {
  let mx = 0;
  for (let i = 0; i < n; i++) if (displayMask[i] > mx) mx = displayMask[i];
  return mx > 0 ? 0.5 * mx : 0.5;
}

/**
 * Re-run ICE's clustering gate against the phase mask at the CURRENT strength:
 *
 *   dens = maskedSmooth(phaseMask < 0.5, 3 mm)
 *   w    = 1 - (1 - wPre) * ramp(dens, 0.10, 0.35)
 *   w    = 1 outside the display mask, then smoothed 1 mm and clamped
 *
 * `wPre` is the ungated `max(w_vq, w_keepdark)`. Gated, this is ICE's "Balanced"
 * (relaxation mode = 2); `wPre` used directly is "Strong" (`= 3`).
 *
 * NB ICE exports its weight AFTER the final 1 mm smoothing, so a `wPre` taken
 * from a relaxation mode = 3 run has already been smoothed once and this smooths
 * it again. That is a real difference from a natively-exported ungated weight,
 * and it is why the parity check on this function matters.
 */
export function clusteringGate(
  wPre: Float32Array,
  phaseMask: Float32Array,
  displayMask: Float32Array,
  dims: [number, number, number],
  pixdimMm: [number, number, number],
): Float32Array {
  const n = Math.min(wPre.length, phaseMask.length, displayMask.length);
  const thr = maskThreshold(displayMask, n);

  const dark = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    dark[i] = Number.isFinite(phaseMask[i]) && phaseMask[i] < DARK_LEVEL ? 1 : 0;
  }
  const dens = smoothInPlaneMasked(
    dark,
    displayMask,
    thr,
    dims,
    SIGMA_DENS_MM,
    pixdimMm,
  );

  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = Number.isFinite(wPre[i]) ? wPre[i] : 1;
    const v = 1 - (1 - p) * ramp01(dens[i], DENS_LO, DENS_HI);
    w[i] = Number.isFinite(v) ? v : 1;
  }
  return finishWeight(w, displayMask, thr, dims, pixdimMm);
}

/** The ungated weight as ICE emits it for relaxation mode = 3: the same closing
 *  step, without the gate. */
export function strongWeight(
  wPre: Float32Array,
  displayMask: Float32Array,
  dims: [number, number, number],
  pixdimMm: [number, number, number],
): Float32Array {
  const n = Math.min(wPre.length, displayMask.length);
  return finishWeight(wPre, displayMask, maskThreshold(displayMask, n), dims, pixdimMm);
}

/**
 * The value `w_keepdark` takes once `norm_mag` has fallen to or below `mag_lo`,
 * accounting for the uint12 export. `w_keepdark = 1 - ramp(norm_mag, 0.40, 0.65)`
 * saturates at exactly 1 there, and the export quantises to 4095 levels, so
 * "saturated" is "stored 4095", i.e. within half a step of 1.
 */
const KEEPDARK_SATURATED = 1 - 0.5 / 4095;

/**
 * Stand the magnitude gate down where the low-signal region is itself EXTENDED.
 * ICE's Extended relaxation mode (4), an experimental option.
 *
 *   dens_lowmag = maskedSmooth(norm_mag < mag_lo, 3 mm)
 *   w_keepdark <- w_keepdark * (1 - ramp(dens_lowmag, 0.10, 0.35))
 *
 * Why it is needed: the relaxation is `max(w_vq, w_keepdark)`, and on the dark
 * border shell the two terms disagree - most of those voxels have
 * `w_vq = 0` ("relax me, the phase here is unreliable") while many have
 * `w_keepdark = 1` ("keep me dark, there is no signal"). `max` takes the second,
 * and the clustering gate downstream can only move `w` toward 1, never away, so
 * nothing rescues them. The magnitude gate structurally overrides the
 * reliability term.
 *
 * That gate exists to protect FOCAL low-signal findings - a microbleed must not
 * be brightened away. A border shell is not focal, so applying the same
 * clustering logic to the gate itself keeps the protection where it was aimed
 * and withdraws it where it was not.
 *
 * **This weakens microbleed protection, by design.** It is precisely the
 * mechanism that protects focal low-signal findings being stood down, on a
 * spatial-extent test that has not been validated against cases with real focal
 * findings. It is an experiment, not an improvement.
 *
 * `norm_mag` is not exported, and does not need to be: `norm_mag <= mag_lo` is
 * exactly `w_keepdark == 1`, so the indicator comes straight from the exported
 * term and this stays voxelwise apart from the one 3 mm blur.
 */
export function releaseExtendedLowSignal(
  weightKeepDark: Float32Array,
  displayMask: Float32Array,
  dims: [number, number, number],
  pixdimMm: [number, number, number],
): Float32Array {
  const n = Math.min(weightKeepDark.length, displayMask.length);
  let maskMax = 0;
  for (let i = 0; i < n; i++) if (displayMask[i] > maskMax) maskMax = displayMask[i];
  const thr = maskMax > 0 ? 0.5 * maskMax : 0.5;

  const lowMag = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    lowMag[i] = weightKeepDark[i] >= KEEPDARK_SATURATED ? 1 : 0;
  }
  const dens = smoothInPlaneMasked(
    lowMag,
    displayMask,
    thr,
    dims,
    SIGMA_DENS_MM,
    pixdimMm,
  );

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const k = Number.isFinite(weightKeepDark[i]) ? weightKeepDark[i] : 0;
    out[i] = k * (1 - ramp01(dens[i], DENS_LO, DENS_HI));
  }
  return out;
}

/** Elementwise max, the way ICE combines the two relaxation terms. */
function maxOf(a: Float32Array, b: Float32Array): Float32Array {
  const n = Math.min(a.length, b.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = a[i] > b[i] ? a[i] : b[i];
  return out;
}

// ---- the voxelquality shell method (viewer-only) ---------------------------
//
// NOT an ICE mode: there is no scanner setting for it, so it lets a reader
// compare a different trade on real images. Anything chosen here does NOT
// transfer to the scanner, and the UI must keep saying so.
//
//   w = 1 - strength * shell(size) * (1 - w_vq)
//
// Two properties motivate it, both of which the ICE modes lack:
//
//  1. **Bounded by construction.** `shell` is zero outside a band of width
//     `size` inside the brain mask, so no voxel deeper than that can change,
//     whatever the other terms do. ICE's Balanced has no such guarantee - it
//     relies on the clustering gate happening not to fire in the interior.
//
//  2. **No 7.5 mm masked bias field anywhere.** It needs only the voxelquality
//     and the mask, plus the magnitude term when the gate is left on. It
//     honours the same `magnitudeGate` switch as the ICE modes, ON by default.
//
// Limitation: inside the border shell `w_vq` alone does not separate a focal
// low-signal finding from interface artefact - both have low voxelquality
// there - so the method relaxes such findings too and costs punctate contrast
// in the shell. What does separate them is the CLUSTERING gate that Balanced
// has and this method does not, which is why Balanced protects punctate
// findings better. So this is a trade: it clears the border and provably
// cannot touch the interior, at a cost in punctate contrast within the band.
// Every option is monotone toward `F0`, so none of them can introduce a BRIGHT
// artefact.

/**
 * A soft border shell: 1 at the edge of the display mask, tapering to 0 at
 * depth `sizeMm` inside it, and 0 everywhere outside.
 *
 * Built by smoothing the binary mask in-plane and ramping the result, which is
 * an approximate erosion - no distance transform, no morphology. Smoothing a
 * step edge with width sigma gives roughly an erf profile through the boundary:
 * about 0.5 at the edge, about 0.977 two sigma inside. Taking sigma = size/2 and
 * ramping the smoothed mask from 0.5 to 0.977 therefore fades the shell out at
 * approximately `size` mm of depth.
 *
 * Ramped rather than hard-thresholded on purpose: a hard edge puts a visible
 * step in the middle of the cortex, and the ramp costs nothing.
 */
export function borderShell(
  displayMask: Float32Array,
  dims: [number, number, number],
  pixdimMm: [number, number, number],
  sizeMm: number,
): Float32Array {
  const n = displayMask.length;
  const thr = maskThreshold(displayMask, n);
  const binary = new Float32Array(n);
  for (let i = 0; i < n; i++) binary[i] = displayMask[i] > thr ? 1 : 0;

  if (!(sizeMm > 0)) return binary; // degenerate: the shell is the whole mask

  const smoothed = smoothInPlane(binary, dims, sizeMm / 2, pixdimMm);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (binary[i] === 0) continue; // never act outside the brain
    out[i] = 1 - ramp01(smoothed[i], SHELL_EDGE, SHELL_DEPTH);
  }
  return out;
}

/** Smoothed-mask values marking the mask edge and one shell depth in. Erf
 *  quantiles at 0 and 2 sigma; see `borderShell`. */
const SHELL_EDGE = 0.5;
const SHELL_DEPTH = 0.9772;

/**
 * `w = 1 - strength * shell * (1 - w_vq)`.
 *
 * `strength` 0 is the identity and 1 relaxes fully (to the neutral tissue level)
 * wherever the shell is solid and the phase is untrustworthy. `w_vq` is ICE's
 * own reliability term: taken from `_Romeo_WeightVq` when the run exported it,
 * otherwise rebuilt from the raw voxelquality as `ramp(smooth(vq, 1.5mm), 0.35,
 * 0.65)`.
 *
 * NB `w_vq` does NOT protect punctate findings inside the shell - see the note
 * above. It is the term this method has, not the term it would want.
 */
export function vqShellWeight(
  wVq: Float32Array,
  shell: Float32Array,
  strength: number,
): Float32Array {
  const n = Math.min(wVq.length, shell.length);
  const s = strength < 0 ? 0 : strength > 1 ? 1 : strength;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const q = Number.isFinite(wVq[i]) ? wVq[i] : 1;
    const v = 1 - s * shell[i] * (1 - q);
    out[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  return out;
}

/** ICE's reliability term rebuilt from the raw voxelquality, for folders that
 *  exported `_Romeo_VoxelQuality` but not the split weight terms. Same constants
 *  ICE uses. */
export function reliabilityFromVoxelQuality(
  vq: Float32Array,
  dims: [number, number, number],
  pixdimMm: [number, number, number],
): Float32Array {
  const smoothed = smoothInPlane(vq, dims, VQ_SIGMA_MM, pixdimMm);
  const out = new Float32Array(smoothed.length);
  for (let i = 0; i < smoothed.length; i++) {
    out[i] = ramp01(smoothed[i], VQ_LO, VQ_HI);
  }
  return out;
}



const VQ_SIGMA_MM = 1.5;
const VQ_LO = 0.35;
const VQ_HI = 0.65;

/** Which side's strength convention a scaling number is quoted in. ICE's
 *  scaling strength divides 100; CLEARSWI.jl's `phase_scaling_strength` is that
 *  value over ten and divides 10. The two therefore give the same `m`. */
export type StrengthConvention = "ice" | "julia";

function strengthNumerator(c: StrengthConvention): number {
  return c === "julia" ? 10 : 100;
}

/** `m = weightedMedian / 0.785 * (100 / strength)` (ICE), the recon's
 *  phase-scaling step. A strength of 0 means "no strength factor". */
export function scaleFromStrength(
  weightedMedian: number,
  strength: number,
  convention: StrengthConvention = "ice",
): number {
  const raw = weightedMedian / WEIGHTED_MEDIAN_CALIB;
  if (!(strength > 0)) return raw;
  return (raw * strengthNumerator(convention)) / strength;
}

/**
 * Invert the line above: given the weighted median measured from the exported
 * volumes AND the `m` recovered from the filtered-phase header, the scaling
 * strength the recon ran with falls straight out.
 *
 *   m = wm / CALIB * (100 / strength)   ->   strength = 100 * wm / (CALIB * m)
 *
 * This is what lets an ICE-sourced viewer put the strength slider on an absolute
 * axis. The strength cannot be derived from the exported volumes alone, but it
 * can once the header's `m` is in hand.
 */
export function strengthFromScale(
  weightedMedian: number,
  m: number,
  convention: StrengthConvention = "ice",
): number | null {
  if (!(m > 0) || !(weightedMedian > 0)) return null;
  const s = (strengthNumerator(convention) * weightedMedian) / (WEIGHTED_MEDIAN_CALIB * m);
  return Number.isFinite(s) && s > 0 ? s : null;
}

/** The tanh family on the production path. */
export type TanhType = "tanh" | "negativetanh" | "symmetrictanh";

/** The tanh phase mask, `f(F) = (1 + tanh(1 - F/m)) / 2`. `negativetanh` is `f(-F)`;
 *  `symmetrictanh` adds both darkenings, `f(F) + f(-F) - 1`. */
export function tanhPhaseMask(
  field: Float32Array,
  m: number,
  type: TanhType = "tanh",
): Float32Array {
  const out = new Float32Array(field.length);
  if (!(m > 0)) {
    out.fill(1);
    return out;
  }
  const inv = 1 / m;
  for (let i = 0; i < field.length; i++) {
    const x = field[i] * inv;
    out[i] =
      type === "symmetrictanh"
        ? (Math.tanh(1 - x) + Math.tanh(1 + x)) / 2
        : (1 + Math.tanh(type === "negativetanh" ? 1 + x : 1 - x)) / 2;
  }
  return out;
}

/**
 * The soft voxelquality relaxation, in place:
 *
 *   f <- clamp(F0 + w * (f - F0), 0, 1),   F0 = NEUTRAL_LEVEL
 *
 * `w == 1` is the identity, which is why the recon emits a neutral weight volume
 * rather than omitting the series - and why "relaxation off" needs no separate
 * code path, just the absence of this call.
 *
 * `w` is exported in the state the recon's own blend consumes it - after the
 * clustering gate, the outside-mask override, the smoothing and the clamp - so
 * no spatial step is needed here.
 */
export function relaxTowardNeutral(
  mask: Float32Array,
  weight: Float32Array,
  neutral = NEUTRAL_LEVEL,
): void {
  const n = Math.min(mask.length, weight.length);
  for (let i = 0; i < n; i++) {
    const w = Number.isFinite(weight[i]) ? weight[i] : 1;
    let v = neutral + w * (mask[i] - neutral);
    if (v < 0) v = 0;
    else if (v > 1) v = 1;
    mask[i] = v;
  }
}

/**
 * Force the phase mask to the neutral value outside the DISPLAY mask, in place,
 * so out-of-brain phase does not modulate the SWI background.
 *
 * `neutral` is 1.0. A comparison against a shipped phasemask series should be
 * scored inside the display mask,
 * where the two agree by construction.
 */
export function applyNeutralOutside(
  mask: Float32Array,
  displayMask: Float32Array,
  neutral = 1,
): void {
  const n = Math.min(mask.length, displayMask.length);
  let maskMax = 0;
  for (let i = 0; i < n; i++) if (displayMask[i] > maskMax) maskMax = displayMask[i];
  const thr = maskMax > 0 ? 0.5 * maskMax : 0.5;
  for (let i = 0; i < n; i++) {
    if (!(displayMask[i] > thr)) mask[i] = neutral;
  }
}

/** The exported volumes the production phase mask consumes. Everything except
 *  `field` is optional; the pipeline degrades one step at a time and says which
 *  step it is on (see `ProductionStatus`). */
export interface ProductionVolumes {
  /** Pre-tanh field `F`, in physical units (`_CLEAR-SWI_filtered_phase` /
   *  Julia `filtered_phase`). */
  field: Float32Array;
  /** Raw ROMEO voxelquality (`_Romeo_VoxelQuality` / `voxelquality`). */
  voxelQuality?: Float32Array;
  /** Estimator mask, vq > 0.40 (`_Romeo_Estimator_Mask` / `estimator_mask`). */
  estimatorMask?: Float32Array;
  /** Display mask, vq > 0.15 (`_Romeo_Mask`). Julia has only one mask, so the
   *  estimator mask stands in for both there. */
  displayMask?: Float32Array;
  /** Relaxation weight (`_CLEAR-SWI_relaxation_weight`) exactly as the recon
   *  emitted it: already gated, and therefore only valid at the strength the run
   *  used. ICE only. */
  relaxWeight?: Float32Array;
  /** The UNGATED weight `max(w_vq, w_keepdark)` (ICE `_Romeo_PhaseTrustWeight`).
   *  It depends on neither the tanh scale nor the strength, so it stays valid
   *  wherever the strength slider goes - which is what makes "Strong" exact at
   *  any position and lets "Balanced" be re-gated. Its `max` is not separable,
   *  so the two terms below are exported alongside it rather than derived. */
  phaseTrustWeight?: Float32Array;
  /** The phase-reliability term (ICE `_Romeo_WeightVq`),
   *  `ramp(smooth(vq), 0.35, 0.65)`. Low where the phase is unreliable, i.e.
   *  where the relaxation SHOULD act. */
  weightVq?: Float32Array;
  /** The magnitude gate (ICE `_Romeo_KeepDarkWeight`),
   *  `1 - ramp(norm_mag, 0.40, 0.65)`. High where the magnitude is low, i.e.
   *  where darkness is genuine dropout and must be preserved. */
  weightKeepDark?: Float32Array;
  /** Grid, needed because the clustering gate's kernel is specified in mm. */
  dims?: [number, number, number];
  pixdimMm?: [number, number, number];
  /** The phase mask the recon shipped (`_CLEAR-SWI_phasemask` / Julia
   *  `swiphase`). Never an input to the recompute - it is the thing being
   *  reproduced - but inverting it recovers `m` without a header (see
   *  `scaleFromShippedMask`), which is the only route open on a Julia folder
   *  whose declared strength and exported mask disagree. */
  shippedMask?: Float32Array;
  /** `m` recovered from the filtered-phase RescaleSlope (see
   *  `scaleFromRescale`). */
  headerScale?: number | null;
  /** Scaling strength read out of band (Julia `settings_swi.txt`). */
  declaredStrength?: number | null;
  /** The relaxation mode the SOURCE run used, from the `RELAX_<n>` tag. Not what
   *  the viewer is previewing - what is already baked into the export. Mode 4
   *  matters: it exports an already extent-gated magnitude term, so "Extended"
   *  must not be offered on top of it. */
  sourceRelaxation?: number | null;
  convention?: StrengthConvention;
  /** Force the mask to 1 outside the display mask (the default, as ICE does).
   *  CLEARSWI.jl applies its tanh everywhere, so a Julia folder, whose
   *  estimator mask only stands in for the display mask, turns this off. */
  neutralOutside?: boolean;
}

/** What the production path could and could not establish, for the UI to state
 *  plainly rather than let the user assume. */
export interface ProductionStatus {
  /** `m` actually in use at strength 1x. */
  scale: number;
  /** Where `m` came from. */
  scaleSource: "header" | "shippedMask" | "reduction" | "none";
  /** `m` implied by inverting the shipped phase mask, when it was exported.
   *  Independent of the header and of any declared strength, so a large
   *  disagreement with `scale` means one of the inputs is not what it claims -
   *  most often an exported mask that is not the one the recon measured over. */
  scaleCrossCheck: number | null;
  /** The weighted median over the estimator mask, when it could be measured. */
  weightedMedian: number | null;
  /** The recon's scaling strength, recovered or declared. */
  strength: number | null;
  strengthSource: "recovered" | "declared" | "unknown";
  convention: StrengthConvention;
  hasRelaxWeight: boolean;
  /** True when the ungated weight is available, i.e. "Strong" and a re-gated
   *  "Balanced" can be offered. */
  hasPhaseTrustWeight: boolean;
  /** True when the two terms of that weight are available separately, which is
   *  what "Extended" needs - the `max` that combines them is not invertible. */
  hasWeightTerms: boolean;
  /** True when "Extended" can honestly be offered: the terms are there AND the
   *  source run did not already extent-gate them. */
  canExtend: boolean;
  /** The relaxation mode of the source run, when it said. */
  sourceRelaxation: number | null;
  /** True when the viewer-only shell method can run: it needs the display mask
   *  and a reliability term, either exported or rebuildable from the raw
   *  voxelquality. */
  canVqShell: boolean;
  /** True when the magnitude gate can be switched off, which needs the
   *  reliability term on its own - `_Romeo_PhaseTrustWeight` is already the max
   *  and cannot be taken apart. */
  canDisableMagnitudeGate: boolean;
  /** True when a magnitude gate is present in this export at all. False on a
   *  voxelquality-only folder, where the weight is reliability alone whatever
   *  the control says - the UI hides the control rather than let it look
   *  effective. */
  hasMagnitudeGate: boolean;
  hasDisplayMask: boolean;
  /** The strength ICE recorded on the series (`ImageTypeText`, `STRENGTH_<n>`)
   *  or CLEAR-SWI.jl wrote to `settings_swi.txt`. Authoritative when present. */
  strengthDeclared: number | null;
  /** The strength implied by inverting `m` against the weighted median. Present
   *  independently of the declared one so the two can be checked against each
   *  other; they agree to within the field's uint12 quantisation. */
  strengthRecovered: number | null;
  /** True when the relaxation weight is not identically 1, i.e. the relaxation
   *  actually does something on this dataset. */
  relaxActive: boolean;
}

/**
 * Resolve the tanh scale and everything the UI needs to describe it, from the
 * exported volumes plus the filtered-phase header.
 *
 * Preference order for `m`:
 *  1. the header's RescaleSlope - exact, and independent of any reduction;
 *  2. the weighted-median reduction combined with a declared strength;
 *  3. nothing, in which case the caller falls back to the exploratory path.
 *
 * When BOTH the header `m` and the reduction are available the strength is
 * recovered by inverting one against the other, which is what puts the slider on
 * an absolute axis without asking the user for the protocol value.
 */
export function resolveProduction(v: ProductionVolumes): ProductionStatus {
  const convention = v.convention ?? "ice";
  let weightedMedian: number | null = null;
  if (v.voxelQuality && v.estimatorMask) {
    const wm = weightedMedianScale(v.field, v.voxelQuality, v.estimatorMask);
    weightedMedian = wm > 0 ? wm : null;
  }

  const headerScale =
    v.headerScale != null && v.headerScale > 0 ? v.headerScale : null;

  const scaleCrossCheck = v.shippedMask
    ? scaleFromShippedMask(
        v.field,
        v.shippedMask,
        v.displayMask ?? v.estimatorMask,
        v.relaxWeight,
      )
    : null;

  let scale = 0;
  let scaleSource: ProductionStatus["scaleSource"] = "none";
  let strength: number | null = null;
  let strengthSource: ProductionStatus["strengthSource"] = "unknown";

  if (headerScale != null) {
    scale = headerScale;
    scaleSource = "header";
  } else if (scaleCrossCheck != null) {
    // Preferred over the reduction because it does not depend on the declared
    // strength OR on the exported mask being the one the recon measured over -
    // and both of those have been observed wrong on a real folder.
    scale = scaleCrossCheck;
    scaleSource = "shippedMask";
  }
  const strengthRecovered =
    scale > 0 && weightedMedian != null
      ? strengthFromScale(weightedMedian, scale, convention)
      : null;
  const strengthDeclared =
    v.declaredStrength != null && v.declaredStrength > 0 ? v.declaredStrength : null;
  // The declared value wins: it is what the protocol actually set, while the
  // recovered one inherits the uint12 quantisation of the exported field.
  // Keeping both lets a real disagreement show.
  if (strengthDeclared != null) {
    strength = strengthDeclared;
    strengthSource = "declared";
  } else if (strengthRecovered != null) {
    strength = strengthRecovered;
    strengthSource = "recovered";
  }
  if (scaleSource === "none" && weightedMedian != null) {
    scale = scaleFromStrength(weightedMedian, strengthDeclared ?? 0, convention);
    scaleSource = "reduction";
  }

  let relaxActive = false;
  if (v.relaxWeight) {
    for (let i = 0; i < v.relaxWeight.length; i++) {
      if (v.relaxWeight[i] < 0.99) {
        relaxActive = true;
        break;
      }
    }
  }

  return {
    scale,
    scaleSource,
    scaleCrossCheck,
    weightedMedian,
    strength,
    strengthSource,
    convention,
    strengthDeclared,
    strengthRecovered,
    hasRelaxWeight: !!v.relaxWeight,
    hasPhaseTrustWeight: !!(ungatedWeight(v) && v.displayMask && v.dims),
    hasWeightTerms: !!(v.weightVq && v.weightKeepDark && v.displayMask && v.dims),
    canExtend:
      !!(v.weightVq && v.weightKeepDark && v.displayMask && v.dims) &&
      v.sourceRelaxation !== 4,
    sourceRelaxation: v.sourceRelaxation ?? null,
  canVqShell: !!(v.displayMask && v.dims && (v.weightVq || v.voxelQuality)),
    canDisableMagnitudeGate: !!(v.weightVq || (v.voxelQuality && v.dims)),
    hasMagnitudeGate: !!(v.phaseTrustWeight || v.weightKeepDark),
    hasDisplayMask: !!v.displayMask,
    relaxActive,
  };
}

/**
 * The scaling strength this viewer's slider means, in ICE scaling strength units.
 * The slider itself is in CLEAR-SWI.jl units (0..10), which is ICE's over ten.
 */
export function iceStrengthOf(sliderStrength: number): number {
  return sliderStrength * 10;
}

/**
 * The tanh scale `m` at a chosen scaling strength, given what could be resolved
 * about the recon's own. `m` goes as `1/strength`, so this is one division - the
 * reduction is not repeated when the slider moves.
 *
 * Three cases, in the order they can be trusted:
 *  1. the recon's `m` AND its strength are both known: pivot one against the
 *     other, so the slider is absolute and lands exactly on the shipped mask
 *     when it is set to the shipped strength;
 *  2. only the weighted median is known: rebuild `m` from it directly (this is
 *     ICE's own line, and differs from case 1 only by the uint12 quantisation of
 *     the exported field);
 *  3. only `m` is known: the slider can only be relative, so it pivots on the
 *     default position. The UI says so rather than implying an absolute axis.
 */
export function scaleAtStrength(
  status: ProductionStatus,
  iceStrength: number,
): number {
  if (!(iceStrength > 0)) return status.scale;
  const shippedIce =
    status.strength == null
      ? null
      : status.convention === "julia"
        ? status.strength * 10
        : status.strength;
  if (shippedIce != null && shippedIce > 0 && status.scale > 0) {
    return (status.scale * shippedIce) / iceStrength;
  }
  if (status.weightedMedian != null) {
    return scaleFromStrength(status.weightedMedian, iceStrength, "ice");
  }
  return (status.scale * DEFAULT_SLIDER_ICE_STRENGTH) / iceStrength;
}

/** Where a relative strength slider pivots when the recon's own strength could
 *  not be recovered: the slider's own default, so the viewer still opens on the
 *  shipped mask. */
export const DEFAULT_SLIDER_ICE_STRENGTH = 40;

/** Knobs the production phase mask exposes - the two the UI actually offers. */
export interface ProductionParams {
  /** Scaling strength in ICE scaling strength units. */
  iceStrength: number;
  /** Soft relaxation, ICE relaxation mode. */
  relaxation: RelaxationMode;
  /** Border-correction family; defaults to the ICE one. */
  method?: RelaxMethod;
  /** `vqShell` only. */
  shellStrength?: number;
  shellSizeMm?: number;
  /** Include the magnitude gate in the weight. Defaults to true, the safe
   *  state; false is a diagnostic that no ICE setting reproduces. */
  magnitudeGate?: boolean;
  /** Which tanh to build; defaults to the stock one. */
  tanhType?: TanhType;
}

/**
 * The relaxation weight a mode implies at the current strength.
 *
 *  - off      -> null (no blend at all)
 *  - strong   -> the ungated weight, untouched. Independent of the strength, so
 *                exact wherever the slider is.
 *  - balanced -> the ungated weight re-gated against the phase mask at THIS
 *                strength. Falls back to the recon's exported weight when the
 *                ungated one is absent, which is only valid at the strength the
 *                run used.
 */
/** The phase-reliability term on its own, exported or rebuilt from the raw
 *  voxelquality. This is the weight with the magnitude gate switched off. */
export function reliabilityTerm(v: ProductionVolumes): Float32Array | null {
  if (v.weightVq) return v.weightVq;
  if (v.voxelQuality && v.dims) {
    return reliabilityFromVoxelQuality(v.voxelQuality, v.dims, v.pixdimMm ?? [1, 1, 1]);
  }
  return null;
}

export function ungatedWeight(
  v: ProductionVolumes,
  magnitudeGate = true,
): Float32Array | null {
  // Gate off: `w_vq` alone. `_Romeo_PhaseTrustWeight` is already the max and
  // cannot be taken apart, so this needs the reliability term separately.
  if (!magnitudeGate) return reliabilityTerm(v);
  if (v.phaseTrustWeight) return v.phaseTrustWeight;
  // The two terms recombine into exactly what `_Romeo_PhaseTrustWeight` holds,
  // so a folder carrying the split does not also need the combined series.
  if (v.weightVq && v.weightKeepDark) return maxOf(v.weightVq, v.weightKeepDark);
  return null;
}

export function relaxationWeightFor(
  v: ProductionVolumes,
  mode: RelaxationMode,
  phaseMask: Float32Array,
  method: RelaxMethod = "ice",
  shellStrength = 1,
  shellSizeMm = 10,
  magnitudeGate = true,
): Float32Array | null {
  if (mode === "off") return null;
  const dims = v.dims;
  const mask = v.displayMask;
  const pd = v.pixdimMm ?? [1, 1, 1];

  if (method === "vqShell") {
    // Viewer-only. Needs a reliability term and the mask, and no clustering gate
    // or phase mask at all.
    if (!mask || !dims) return null;
    // Gate on where the export allows it, reliability-only otherwise. The
    // fallback is scoped to this branch on purpose: `ungatedWeight` must NOT
    // invent a weight for the ICE modes on a folder that has no ICE weight.
    // `ProductionStatus.hasMagnitudeGate` says which of the two happened.
    const base = magnitudeGate
      ? (ungatedWeight(v, true) ?? reliabilityTerm(v))
      : reliabilityTerm(v);
    if (!base) return null;
    return vqShellWeight(base, borderShell(mask, dims, pd, shellSizeMm), shellStrength);
  }

  if (mode === "extended" && magnitudeGate) {
    // Needs the terms separately: the `max` in the combined weight cannot be
    // taken apart, which is the whole reason ICE exports them individually.
    // With the magnitude gate off there is no `w_keepdark` in the weight to
    // extent-gate, so Extended collapses onto Balanced and falls through below.
    if (!v.weightVq || !v.weightKeepDark || !mask || !dims) return null;
    const released = releaseExtendedLowSignal(v.weightKeepDark, mask, dims, pd);
    return clusteringGate(
      maxOf(v.weightVq, released),
      phaseMask,
      mask,
      dims,
      pd,
    );
  }

  const wPre = ungatedWeight(v, magnitudeGate);
  if (mode === "strong") {
    // ICE smooths and mask-clips the weight before using it, whichever mode
    // produced it - returning the raw ungated array here was measurably wrong.
    return wPre && mask && dims ? strongWeight(wPre, mask, dims, pd) : null;
  }
  if (wPre && mask && dims) {
    return clusteringGate(wPre, phaseMask, mask, dims, pd);
  }
  return v.relaxWeight ?? null;
}

/**
 * The production phase mask, end to end. One reduction (already done, in
 * `status`) and then pure voxelwise arithmetic:
 *
 *   f = (1 + tanh(1 - F/m)) / 2
 *   f = clamp(F0 + w * (f - F0), 0, 1)      when the relaxation is on
 *   f = display_mask ? f : 1.0
 *
 * The neutral fill is not optional: it is what the recon does, and leaving
 * out-of-brain phase to modulate the SWI background is not a mode anyone wants.
 */
export function productionPhaseMask(
  v: ProductionVolumes,
  status: ProductionStatus,
  p: ProductionParams,
): Float32Array {
  const m = scaleAtStrength(status, p.iceStrength);
  const f = tanhPhaseMask(v.field, m);
  // The gate reads the STOCK mask, before the blend - the same order ICE uses.
  const w = relaxationWeightFor(
    v,
    p.relaxation,
    f,
    p.method ?? "ice",
    p.shellStrength ?? DEFAULT_SHELL_STRENGTH,
    p.shellSizeMm ?? DEFAULT_SHELL_SIZE_MM,
    p.magnitudeGate ?? true,
  );
  // Same gate for every type; the blend targets the type's own zero-phase level.
  const type = p.tanhType ?? "tanh";
  const out = type === "tanh" ? f : tanhPhaseMask(v.field, m, type);
  if (w) {
    relaxTowardNeutral(out, w, type === "symmetrictanh" ? Math.tanh(1) : NEUTRAL_LEVEL);
  }
  if (v.displayMask && v.neutralOutside !== false) applyNeutralOutside(out, v.displayMask);
  return out;
}

/** The scaling types the production path can build from the exported field. */
export function isTanhType(type: PhaseScalingType): type is TanhType {
  return type === "tanh" || type === "negativetanh" || type === "symmetrictanh";
}

function tanhTypeOf(type: PhaseScalingType): TanhType {
  if (!isTanhType(type)) {
    throw new Error(`Scaling type "${type}" is not available with the exported phase scale`);
  }
  return type;
}

/**
 * `swimag` from the sensitivity-corrected magnitude: softplus scaling, then the
 * normalisation by its own maximum that the recon applies before emitting
 * `_CLEAR-SWI_Mag`.
 *
 * Both steps are whole-volume reductions (a quantile and a max) and softplus is
 * homogeneous of degree one, so the chain is invariant to the absolute scale of
 * its input: the viewer can run it on `_sensitivity_corrected_mag` in whatever
 * stored units the export happens to carry and still land on `_CLEAR-SWI_Mag`.
 */
export function swiMagnitude(correctedMag: Float32Array): Float32Array {
  const out = softplusScale(correctedMag);
  let mx = 0;
  for (let i = 0; i < out.length; i++) if (out[i] > mx) mx = out[i];
  if (mx > 0) {
    const inv = 1 / mx;
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
}

// ---- compose ---------------------------------------------------------------

/** Elementwise product over the overlap. The inputs can differ in length (an
 *  exported `swimag` or field may carry a stray 4th dimension), and the shorter
 *  one - always the 3D grid the result lives on - decides the output. */
function multiply(a: Float32Array, b: Float32Array): Float32Array {
  const n = Math.min(a.length, b.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = a[i] * b[i];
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
  /** The recon's OWN echo-combined magnitude (`_EchoCombined`), when exported. */
  private readonly echoCombined: Float32Array | null;
  /** The exported production set + the resolved scale, when the folder carried
   *  enough of it. Null means the exploratory path is the only one available. */
  readonly production: ProductionVolumes | null;
  readonly productionStatus: ProductionStatus | null;
  private magCache: { key: string; data: Float32Array } | null = null;
  private maskCache: { key: string; data: Float32Array } | null = null;
  private phaseCache: Float32Array | null = null;
  private swiCache: { key: string; data: Float32Array } | null = null;
  private mipCache: { key: string; data: Float32Array } | null = null;
  private prodMaskCache: { key: string; data: Float32Array } | null = null;


  constructor(
    mag: Volume4D,
    phase: Volume4D,
    sensFactor: Float32Array | null = null,
    production: ProductionVolumes | null = null,
    echoCombined: Float32Array | null = null,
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
    this.echoCombined =
      echoCombined && echoCombined.length >= mag.nxyz
        ? echoCombined.subarray(0, mag.nxyz)
        : null;
    this.dims = [mag.dims[0], mag.dims[1], mag.dims[2]];
    this.nt = mag.dims[3];

    // The production set is only usable when its field shares the magnitude's
    // grid - everything downstream is elementwise, so a mismatch would silently
    // pair unrelated voxels rather than fail.
    const usable =
      production != null && production.field.length >= mag.nxyz
        ? production
        : null;
    this.production = usable;
    this.productionStatus = usable ? resolveProduction(usable) : null;
  }

  /** True when the production phase mask can actually be built (a resolvable
   *  tanh scale, not merely a field). */
  get hasProduction(): boolean {
    return (
      this.productionStatus !== null && this.productionStatus.scaleSource !== "none"
    );
  }

  /** The active sensitivity factor for these params (null = no correction). */
  private activeSens(p: SwiParams): Float32Array | null {
    return p.correctSensitivity ? this.sensFactor : null;
  }

  /**
   * True when the recon's own echo combination can be used instead of redoing
   * it here.
   *
   * `_EchoCombined` IS the recon's sum-of-squares over echoes, so on the default
   * SNR setting recomputing it from the per-echo magnitude is strictly worse:
   * `_EchoCombined x field` reproduces ICE's `_sensitivity_corrected_mag` to
   * the export's own 12-bit quantisation, while RSS(per-echo) x field does not,
   * and is not even on the same scale as `_EchoCombined`.
   *
   * Any OTHER combine mode is by definition a deviation from what the recon did,
   * so those recompute from the per-echo data as before - which is exactly what
   * makes the control meaningful.
   */
  private usingReconCombine(p: SwiParams): boolean {
    return p.magCombine === "SNR" && this.echoCombined !== null;
  }

  /** Cache key for everything that feeds the combined magnitude. */
  private magKey(p: SwiParams): string {
    const sens = this.activeSens(p) ? "c" : "u";
    const base = this.usingReconCombine(p) ? "recon" : `${p.magCombine}:${p.echoIndex}`;
    return `${base}:${sens}`;
  }

  private combinedMag(p: SwiParams): Float32Array {
    const key = this.magKey(p);
    if (this.magCache && this.magCache.key === key) return this.magCache.data;
    const sens = this.activeSens(p);
    let data: Float32Array;
    if (this.usingReconCombine(p)) {
      // The recon's own echo combination, corrected here rather than re-derived.
      const src = this.echoCombined as Float32Array;
      data = new Float32Array(src.length);
      for (let i = 0; i < src.length; i++) {
        data[i] = sens ? src[i] * sens[i] : src[i];
      }
    } else {
      data = combineEchoes(this.mag, p.magCombine, p.echoIndex, sens);
    }
    this.magCache = { key, data };
    return data;
  }

  /** In-brain signal mask from the (pre-softplus) combined magnitude, cached on
   *  the same key as `combinedMag`. Confines the phase-mask median to brain
   *  tissue (see `phaseMask` / `signalMask`). */
  private signalMaskFor(p: SwiParams, combined: Float32Array): Float32Array {
    const key = this.magKey(p);
    if (this.maskCache && this.maskCache.key === key) return this.maskCache.data;
    const data = signalMask(combined);
    this.maskCache = { key, data };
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
    const mag = `${this.magKey(p)}:${p.softplus}`;
    return this.hasProduction
      ? `prod:${mag}:${this.prodMaskKey(p)}`
      : `${mag}:${p.phaseStrength}:${p.phaseType}`;
  }

  private prodMaskKey(p: SwiParams): string {
    return `${p.phaseStrength}:${p.relaxation}:${p.relaxMethod}:${p.shellStrength}:${p.shellSizeMm}:${p.magnitudeGate}:${tanhTypeOf(p.phaseType)}`;
  }

  /**
   * The phase mask alone. On the production path this is the recon's own mask,
   * rebuilt from the exported pre-tanh field plus the resolved scale; otherwise
   * it is the exploratory approximation.
   */
  computePhaseMask(p: SwiParams): Float32Array {
    if (!this.hasProduction) {
      const combined = this.combinedMag(p);
      const signal = this.signalMaskFor(p, combined);
      return phaseMask(this.combinedPhase(), p.phaseStrength, p.phaseType, signal);
    }
    const key = this.prodMaskKey(p);
    if (this.prodMaskCache && this.prodMaskCache.key === key) {
      return this.prodMaskCache.data;
    }
    const data = productionPhaseMask(
      this.production as ProductionVolumes,
      this.productionStatus as ProductionStatus,
      {
        iceStrength: iceStrengthOf(p.phaseStrength),
        relaxation: p.relaxation,
        method: p.relaxMethod,
        shellStrength: p.shellStrength,
        shellSizeMm: p.shellSizeMm,
        magnitudeGate: p.magnitudeGate,
        tanhType: tanhTypeOf(p.phaseType),
      },
    );
    this.prodMaskCache = { key, data };
    return data;
  }

  /** The SWI magnitude (`swimag`) these parameters imply. */
  private swiMag(p: SwiParams): Float32Array {
    const combined = this.combinedMag(p);
    return p.softplus ? softplusScale(combined) : combined;
  }

  /** Compute (or return the cached) SWI for the given parameters. */
  computeSwi(p: SwiParams): Float32Array {
    const key = this.swiKey(p);
    if (this.swiCache && this.swiCache.key === key) return this.swiCache.data;
    const mag = this.swiMag(p);
    const mask = this.computePhaseMask(p);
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
