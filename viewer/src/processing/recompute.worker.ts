// Web Worker that owns the heavy CLEAR-SWI recomputation so the UI thread stays
// responsive. Imported by App.svelte via `?worker&inline`, so it is bundled and
// base64-inlined into the single self-contained index.html (works under file://,
// no external fetch).
//
// Protocol (main -> worker):
//   { type: "init", magFile, phaseFile, echoCombinedFile?, correctedMagFile?,
//                   voxelQualityFile?, estimatorMaskFile?, displayMaskFile?,
//                   relaxWeightFile?, shippedMaskFile?, declaredStrength?, convention? }
//                                              parse the inputs, build pipeline
//   { type: "compute", reqId, params, showMip } recompute + encode the displayed volume
//   { type: "computeMask", reqId, params }      recompute + encode the phase mask alone
// (worker -> main):
//   { type: "ready", nt, hasField, production }
//   { type: "result", reqId, niftiBuffer, roi, dims, showMip }   (transferables)
//   { type: "error", message, reqId? }
//
// When both the echo-combined and sensitivity-corrected magnitudes are passed,
// the worker recovers the coil-sensitivity field by elementwise division
// (`sensitivityFactor`) and hands it to the pipeline, which can then apply the
// correction per echo before combining (the `correctSensitivity` parameter).
//
// The production set (voxelquality / the two masks / the relaxation weight, and
// the filtered phase's own RescaleSlope) is what turns the recompute from an
// approximation into a reproduction: with it the pipeline runs the recon's exact
// tanh scale and its soft relaxation instead of estimating a scale from the
// magnitude. Parsing it here keeps those volumes off the main thread too. The
// phase file is parsed by `parseNifti`, which applies the slope to the voxels
// AND reports it, so the same parse yields both the field and `m`.
//
// The parsed magnitude/phase live here (transferred in as Files, parsed here),
// so the ~620MB never sits on the main thread. Each result transfers the encoded
// NIfTI ArrayBuffer (for display) and a copy of the displayed voxels (for ROI
// stats) back with zero-copy; the cached SWI/MIP stay intact in the worker.

import { parseNifti, encodeNifti1, type NiftiVolume } from "../ingest/nifti";
import {
  SwiPipeline,
  scaleFromRescale,
  sensitivityFactor,
  sensitivityFactorFromField,
  type ProductionVolumes,
  type StrengthConvention,
  type SwiParams,
} from "./swi";

// In a module worker `self` is the global scope; cast to Worker for the
// onmessage / postMessage(message, transfer) shape without pulling in the
// webworker lib (which would clash with the DOM lib).
const ctx = self as unknown as Worker;

let pipeline: SwiPipeline | null = null;
let geom: NiftiVolume | null = null;

interface InitMsg {
  type: "init";
  magFile: File;
  phaseFile: File;
  /** The recon's own sensitivity field, when it exports one. Preferred over the
   *  pair below, which only recovers the same field while both of its inputs
   *  descend from the same magnitude (not true under PNAC). */
  sensitivityFieldFile?: File;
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
  /** The relaxation mode of the source run (the `RELAX_<n>` tag). */
  sourceRelaxation?: number | null;
  convention?: StrengthConvention;
}
interface ComputeMsg {
  type: "compute";
  reqId: number;
  params: SwiParams;
  showMip: boolean;
  /** Render the phase mask instead of the SWI. */
  maskOnly?: boolean;
}
type InMsg = InitMsg | ComputeMsg;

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

ctx.onmessage = async (e: MessageEvent<InMsg>) => {
  const msg = e.data;
  try {
    if (msg.type === "init") {
      const [mag, phase] = await Promise.all([
        parseNifti(msg.magFile),
        parseNifti(msg.phaseFile),
      ]);
      geom = mag;

      // The sensitivity correction, from the recon's own field when it exports
      // one and from the two magnitudes otherwise. Failure on either path is
      // non-fatal: the recompute just runs without sensitivity correction.
      let sensFactor: Float32Array | null = null;
      if (msg.sensitivityFieldFile) {
        try {
          const sf = await parseNifti(msg.sensitivityFieldFile);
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
      if (msg.correctedMagFile) {
        try {
          const cm = await parseNifti(msg.correctedMagFile);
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
      if (!sensFactor && msg.echoCombinedFile && exportedMag) {
        try {
          const ec = await parseNifti(msg.echoCombinedFile);
          if (ec.nxyz === mag.nxyz) {
            sensFactor = sensitivityFactor(
              ec.data.subarray(0, mag.nxyz),
              exportedMag,
            );
            // Warns when these two are not a matched pair - exactly the PNAC
            // case the exported path exists to sidestep.
            sanityCheckRss(mag, ec.data.subarray(0, mag.nxyz));
          } else {
            console.warn(
              "sensitivity correction: echo-combined dimensions do not match " +
                "the 4D magnitude; skipping correction",
            );
          }
        } catch (e) {
          console.warn(
            "sensitivity correction: could not parse the echo-combined " +
              "magnitude; skipping correction",
            e,
          );
        }
      }

      // The production set. The phase file IS the pre-tanh field when it is the
      // filtered-phase export, so its own slope carries the tanh scale - hence
      // `scaleFromRescale` on the same volume rather than a separate load. A
      // fallback phase (raw `_Aspire_P`) has an unrelated slope, and the check
      // against the intercept is what rejects it: `RescaleSlope * 2048 ==
      // -RescaleIntercept` only holds on the filtered-phase series.
      const [vq, estMask, dispMask, relaxW, shippedMaskVol, wPre, wVq, wKeep] =
        await Promise.all([
          parseOptional(msg.voxelQualityFile),
          parseOptional(msg.estimatorMaskFile),
          parseOptional(msg.displayMaskFile),
          parseOptional(msg.relaxWeightFile),
          parseOptional(msg.shippedMaskFile),
          parseOptional(msg.phaseTrustWeightFile),
          parseOptional(msg.weightVqFile),
          parseOptional(msg.weightKeepDarkFile),
        ]);
      const nxyz = mag.nxyz;
      const fit = (v: NiftiVolume | null): Float32Array | undefined =>
        v && v.data.length >= nxyz ? v.data.subarray(0, nxyz) : undefined;

      const production: ProductionVolumes = {
        field: phase.data.subarray(0, nxyz),
        voxelQuality: fit(vq),
        estimatorMask: fit(estMask),
        // Julia has no separate display mask; the estimator mask stands in for
        // both roles there.
        displayMask: fit(dispMask) ?? fit(estMask),
        relaxWeight: fit(relaxW),
        phaseTrustWeight: fit(wPre),
        weightVq: fit(wVq),
        weightKeepDark: fit(wKeep),
        shippedMask: fit(shippedMaskVol),
        // The clustering gate's kernel is specified in millimetres, so it needs
        // the grid as well as the voxels.
        dims: [mag.dims[0], mag.dims[1], mag.dims[2]],
        pixdimMm: phase.pixdimMm,
        headerScale: scaleFromRescale(phase.sclSlope, phase.sclInter),
        declaredStrength: msg.declaredStrength ?? null,
        sourceRelaxation: msg.sourceRelaxation ?? null,
        convention: msg.convention ?? "ice",
      };

      pipeline = new SwiPipeline(mag, phase, sensFactor, production, exportedMag);
      ctx.postMessage({
        type: "ready",
        nt: pipeline.nt,
        hasField: pipeline.hasField,
        hasExportedMag: pipeline.hasExportedMag,
        hasProduction: pipeline.hasProduction,
        production: pipeline.productionStatus,
      });
    } else if (msg.type === "compute") {
      if (!pipeline || !geom) return;
      const data = msg.maskOnly
        ? pipeline.computePhaseMask(msg.params)
        : msg.showMip
          ? pipeline.computeMip(msg.params)
          : pipeline.computeSwi(msg.params);
      const niftiBuffer = encodeNifti1(geom, data, pipeline.dims);
      // ROI stats read the voxels back from the loaded NiiVue volume, so we
      // only need to return the encoded NIfTI for display.
      ctx.postMessage(
        {
          type: "result",
          reqId: msg.reqId,
          niftiBuffer,
          showMip: msg.showMip,
          maskOnly: !!msg.maskOnly,
        },
        [niftiBuffer],
      );
    }
  } catch (err) {
    ctx.postMessage({
      type: "error",
      reqId: msg.type === "compute" ? msg.reqId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

/**
 * Free consistency check for the field recovery: RSS over echoes of the per-echo
 * magnitude should equal `_EchoCombined` up to a global scale, since both are
 * the RSS of the same per-echo combined magnitudes. We sample in-brain voxels
 * and verify the ratio is near-constant (low coefficient of variation); a large
 * spread means the inputs are not the matching pair and the recovered field is
 * suspect. Logged to the console only - never fatal.
 */
function sanityCheckRss(mag: NiftiVolume, echoCombined: Float32Array): void {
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
  if (n < 50) return;

  const mean = sum / n;
  const cov =
    mean > 0 ? Math.sqrt(Math.max(0, sumSq / n - mean * mean)) / mean : Infinity;
  const pct = (cov * 100).toFixed(1);
  if (cov > 0.05) {
    console.warn(
      `sensitivity correction sanity check: RSS(per-echo magnitude) / _EchoCombined ` +
        `varies across the brain (CoV ${pct}%, mean ratio ${mean.toFixed(3)}). ` +
        `Expected a near-constant ratio - the inputs may not be the matching pair ` +
        `and the recovered field could be off.`,
    );
  } else {
    console.info(
      `sensitivity correction: RSS(per-echo magnitude) / _EchoCombined ratio ` +
        `${mean.toFixed(3)} (CoV ${pct}%) - consistent.`,
    );
  }
}
