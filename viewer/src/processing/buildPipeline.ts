// Builds the recompute pipeline from the input files: parses them, picks the
// per-echo magnitude, recovers the sensitivity correction and assembles the
// production set. Split from the worker so the same code runs under test; the
// worker only adds the message protocol around it.

import { parseNifti, type NiftiVolume } from "../ingest/nifti";
import {
  SwiPipeline,
  scaleFromRescale,
  sensitivityFactor,
  sensitivityFactorFromField,
  type ProductionVolumes,
  type StrengthConvention,
} from "./swi";

export interface PipelineFiles {
  magFile: File;
  phaseFile: File;
  /** False for a raw combined phase, whose voxels and header say nothing about
   *  the recon's tanh scale. */
  phaseIsFiltered: boolean;
  /** The recon's own sensitivity field, when it exports one. Preferred over the
   *  pair below, which only recovers the same field while both of its inputs
   *  descend from the same magnitude (not true under PNAC). */
  sensitivityFieldFile?: File;
  /** Additional per-echo magnitudes to fall back to when the preferred one
   *  turns out to be a different lineage from _EchoCombined. */
  altMagFiles?: File[];
  /** Optional pair for the recovered sensitivity correction. */
  echoCombinedFile?: File;
  correctedMagFile?: File;
  /** The production set. All optional; the pipeline degrades one
   *  step at a time and reports which step it is on. */
  voxelQualityFile?: File;
  estimatorMaskFile?: File;
  displayMaskFile?: File;
  relaxWeightFile?: File;
  /** `_CLEAR-SWI_phasemask` / Julia `swiphase` - the mask the recon shipped.
   *  Used only to recover `m` by inversion, never as a recompute input. */
  shippedMaskFile?: File;
  /** ICE `PhaseTrustWeight`: the UNGATED relaxation weight. With it the viewer
   *  can offer "Strong" and re-gate "Balanced" at any strength. */
  phaseTrustWeightFile?: File;
  /** The two terms of that weight, exported separately. "Extended" needs them
   *  apart, because the `max` combining them is not invertible. */
  weightVqFile?: File;
  weightKeepDarkFile?: File;
  /** Scaling strength read out of band (Julia `settings_swi.txt`). */
  declaredStrength?: number | null;
  /** Scaling type from the same file; null when unknown, taken as tanh. */
  declaredScalingType: string | null;
  /** The relaxation mode of the source run (the `RELAX_<n>` tag). */
  sourceRelaxation?: number | null;
  convention?: StrengthConvention;
}
/** Parse an optional production volume, tolerating a missing or unreadable file
 *  (the production path is a refinement, never a correctness requirement). */
async function parseOptional(file: File | undefined): Promise<NiftiVolume | null> {
  if (!file) return null;
  try {
    return await parseNifti(file);
  } catch (e) {
    console.warn(`could not parse ${file.name}; continuing without it`, e);
    return null;
  }
}

export async function buildPipeline(
  input: PipelineFiles,
): Promise<{ pipeline: SwiPipeline; geom: NiftiVolume }> {
  const [preferredMag, phase] = await Promise.all([
    parseNifti(input.magFile),
    parseNifti(input.phaseFile),
  ]);

  // _EchoCombined is parsed once: it is both the reference the magnitude
  // choice is made against and half of the recovered-factor pair.
  let echoCombined: Float32Array | null = null;
  if (input.echoCombinedFile) {
    try {
      const ec = await parseNifti(input.echoCombinedFile);
      if (ec.nxyz === preferredMag.nxyz) {
        echoCombined = ec.data.subarray(0, preferredMag.nxyz);
      } else {
        console.warn(
          "echo-combined magnitude: dimensions do not match the 4D " +
            "magnitude; ignoring it",
        );
      }
    } catch (e) {
      console.warn("echo-combined magnitude: could not parse it", e);
    }
  }

  const mag = await pickMagnitude(
    preferredMag,
    input.altMagFiles ?? [],
    echoCombined,
  );

  // The sensitivity correction, from the recon's own field when it exports
  // one and from the two magnitudes otherwise. Failure on either path is
  // non-fatal: the recompute just runs without sensitivity correction.
  let sensFactor: Float32Array | null = null;
  if (input.sensitivityFieldFile) {
    try {
      const sf = await parseNifti(input.sensitivityFieldFile);
      if (sf.nxyz === mag.nxyz) {
        sensFactor = sensitivityFactorFromField(
          sf.data.subarray(0, mag.nxyz),
        );
      } else {
        console.warn(
          "sensitivity correction: the sensitivity field's dimensions do " +
            "not match the 4D magnitude; falling back to the magnitude pair",
        );
      }
    } catch (e) {
      console.warn(
        "sensitivity correction: could not parse the sensitivity field; " +
          "falling back to the magnitude pair",
        e,
      );
    }
  }
  // The recon's OWN combined, sensitivity-corrected magnitude. Parsed
  // independently of the factor path because it is valuable on its own: it
  // is the magnitude ICE fed its SWI, so using it verbatim needs no
  // assumption that the per-echo magnitude shares its lineage.
  // subarray guards against a stray 4th dimension (use the first volume).
  let exportedMag: Float32Array | null = null;
  if (input.correctedMagFile) {
    try {
      const cm = await parseNifti(input.correctedMagFile);
      if (cm.nxyz === mag.nxyz) {
        exportedMag = cm.data.subarray(0, mag.nxyz);
      } else {
        console.warn(
          "corrected magnitude: dimensions do not match the 4D magnitude; " +
            "falling back to combining the per-echo magnitude",
        );
      }
    } catch (e) {
      console.warn(
        "corrected magnitude: could not parse it; falling back to " +
          "combining the per-echo magnitude",
        e,
      );
    }
  }
  if (!sensFactor && echoCombined && exportedMag) {
    sensFactor = sensitivityFactor(echoCombined, exportedMag);
  }

  // The production set. The phase file IS the pre-tanh field when it is the
  // filtered-phase export, so its own slope carries the tanh scale - hence
  // `scaleFromRescale` on the same volume rather than a separate load. A
  // fallback phase (raw `_Aspire_P`) has an unrelated slope that can still pass
  // the check against the intercept (2 and -4096), so nothing is derived from it:
  // not from its header, not by inverting the shipped mask against it, and not by
  // the weighted median, which is calibrated on the filtered phase.
  const [vq, estMask, dispMask, relaxW, shippedMaskVol, wPre, wVq, wKeep] =
    await Promise.all([
      parseOptional(input.voxelQualityFile),
      parseOptional(input.estimatorMaskFile),
      parseOptional(input.displayMaskFile),
      parseOptional(input.relaxWeightFile),
      parseOptional(input.shippedMaskFile),
      parseOptional(input.phaseTrustWeightFile),
      parseOptional(input.weightVqFile),
      parseOptional(input.weightKeepDarkFile),
    ]);
  const nxyz = mag.nxyz;
  const fit = (v: NiftiVolume | null): Float32Array | undefined =>
    v && v.data.length >= nxyz ? v.data.subarray(0, nxyz) : undefined;

  const { phaseIsFiltered } = input;
  const maskIsTanh = input.declaredScalingType === null || input.declaredScalingType === "tanh";

  const production: ProductionVolumes = {
    field: phase.data.subarray(0, nxyz),
    voxelQuality: phaseIsFiltered ? fit(vq) : undefined,
    estimatorMask: fit(estMask),
    // Julia has no separate display mask; the estimator mask stands in for
    // both roles there.
    displayMask: fit(dispMask) ?? fit(estMask),
    neutralOutside: !(input.convention === "julia" && !dispMask),
    relaxWeight: fit(relaxW),
    phaseTrustWeight: fit(wPre),
    weightVq: fit(wVq),
    weightKeepDark: fit(wKeep),
    shippedMask: phaseIsFiltered && maskIsTanh ? fit(shippedMaskVol) : undefined,
    // The clustering gate's kernel is specified in millimetres, so it needs
    // the grid as well as the voxels.
    dims: [mag.dims[0], mag.dims[1], mag.dims[2]],
    pixdimMm: phase.pixdimMm,
    // Only the ICE export encodes `m` in its rescale; a CLEARSWI.jl header
    // slope is the input's and says nothing about the tanh.
    headerScale:
      !phaseIsFiltered || input.convention === "julia"
        ? null
        : scaleFromRescale(phase.sclSlope, phase.sclInter),
    declaredStrength: input.declaredStrength ?? null,
    sourceRelaxation: input.sourceRelaxation ?? null,
    convention: input.convention ?? "ice",
  };

  const pipeline = new SwiPipeline(mag, phase, sensFactor, production, echoCombined);
  return { pipeline, geom: mag };
}

/**
 * Free consistency check for the field recovery: RSS over echoes of the per-echo
 * magnitude should equal `_EchoCombined` up to a global scale, since both are
 * the RSS of the same per-echo combined magnitudes. We sample in-brain voxels
 * and verify the ratio is near-constant (low coefficient of variation); a large
 * spread means the inputs are not the matching pair and the recovered field is
 * suspect. Logged to the console only - never fatal.
 */
/** Lineage-match threshold. RSS(per-echo magnitude) / _EchoCombined is a near
 *  constant when the two descend from the same magnitude; it is not when they
 *  straddle PreScanNormalize. */
const LINEAGE_COV_LIMIT = 0.05;

/**
 * Choose the per-echo magnitude the sensitivity field actually belongs to.
 *
 * The caller's preferred candidate wins whenever it is a plausible match, so an
 * ASPIRE folder keeps using _Aspire_M exactly as before. It is only displaced
 * when its ratio to _EchoCombined is not constant, which means the two are
 * different lineages and any correction derived from that pair would be
 * meaningless - the PNAC case, where _Aspire_M sits upstream of
 * PreScanNormalize and the field is computed downstream of it.
 *
 * Deliberately automatic: the user cannot be expected to know which of their
 * magnitudes shares a lineage with a field they never see. With no
 * _EchoCombined to measure against there is nothing to decide on, so the
 * preferred candidate stands.
 */
async function pickMagnitude(
  preferred: NiftiVolume,
  alternatives: File[],
  echoCombined: Float32Array | null,
): Promise<NiftiVolume> {
  if (!echoCombined || alternatives.length === 0) return preferred;

  const preferredCoV = lineageCoV(preferred, echoCombined);
  if (!Number.isFinite(preferredCoV) || preferredCoV <= LINEAGE_COV_LIMIT) {
    console.info(
      `magnitude: using the preferred per-echo magnitude ` +
        `(RSS/_EchoCombined CoV ${(preferredCoV * 100).toFixed(1)}%).`,
    );
    return preferred;
  }

  let best = preferred;
  let bestCoV = preferredCoV;
  for (const file of alternatives) {
    try {
      const cand = await parseNifti(file);
      if (cand.nxyz !== preferred.nxyz) continue;
      const cov = lineageCoV(cand, echoCombined);
      if (Number.isFinite(cov) && cov < bestCoV) {
        best = cand;
        bestCoV = cov;
      }
    } catch (e) {
      console.warn(`magnitude: could not parse the alternative ${file.name}`, e);
    }
  }

  if (best !== preferred) {
    console.info(
      `magnitude: switched to "${(best as NiftiVolume & { name?: string }).name ?? "an alternative"}" - ` +
        `its RSS/_EchoCombined CoV is ${(bestCoV * 100).toFixed(1)}% against ` +
        `${(preferredCoV * 100).toFixed(1)}% for the preferred one, so the ` +
        `sensitivity field belongs to it.`,
    );
  } else {
    console.warn(
      `magnitude: RSS(per-echo)/_EchoCombined varies (CoV ` +
        `${(preferredCoV * 100).toFixed(1)}%) and no alternative matched better. ` +
        `The sensitivity correction may be off.`,
    );
  }
  return best;
}

function lineageCoV(mag: NiftiVolume, echoCombined: Float32Array): number {
  const { data, nxyz } = mag;
  const nt = mag.dims[3];
  const stride = Math.max(1, Math.floor(nxyz / 5000));

  let sampledMax = 0;
  for (let s = 0; s < nxyz; s += stride) {
    if (echoCombined[s] > sampledMax) sampledMax = echoCombined[s];
  }
  const floor = sampledMax * 1e-2; // ~in-brain only

  let n = 0;
  let sum = 0;
  let sumSq = 0;
  for (let s = 0; s < nxyz; s += stride) {
    const c = echoCombined[s];
    if (c <= floor) continue;
    let ss = 0;
    for (let e = 0; e < nt; e++) {
      const v = data[e * nxyz + s];
      ss += v * v;
    }
    const r = Math.sqrt(ss) / c;
    if (!Number.isFinite(r)) continue;
    sum += r;
    sumSq += r * r;
    n++;
  }
  if (n < 50) return NaN;
  const mean = sum / n;
  return mean > 0
    ? Math.sqrt(Math.max(0, sumSq / n - mean * mean)) / mean
    : Infinity;
}
