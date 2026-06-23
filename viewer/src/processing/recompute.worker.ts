// Web Worker that owns the heavy CLEAR-SWI recomputation so the UI thread stays
// responsive. Imported by App.svelte via `?worker&inline`, so it is bundled and
// base64-inlined into the single self-contained index.html (works under file://,
// no external fetch).
//
// Protocol (main -> worker):
//   { type: "init", magFile, phaseFile, echoCombinedFile?, correctedMagFile? }
//                                              parse the 4D inputs, build pipeline
//   { type: "compute", reqId, params, showMip } recompute + encode the displayed volume
// (worker -> main):
//   { type: "ready", nt, hasField }
//   { type: "result", reqId, niftiBuffer, roi, dims, showMip }   (transferables)
//   { type: "error", message, reqId? }
//
// When both the echo-combined and sensitivity-corrected magnitudes are passed,
// the worker recovers the coil-sensitivity field by elementwise division
// (`sensitivityFactor`) and hands it to the pipeline, which can then apply the
// correction per echo before combining (the `correctSensitivity` parameter).
//
// The parsed magnitude/phase live here (transferred in as Files, parsed here),
// so the ~620MB never sits on the main thread. Each result transfers the encoded
// NIfTI ArrayBuffer (for display) and a copy of the displayed voxels (for ROI
// stats) back with zero-copy; the cached SWI/MIP stay intact in the worker.

import { parseNifti, encodeNifti1, type NiftiVolume } from "../ingest/nifti";
import { SwiPipeline, sensitivityFactor, type SwiParams } from "./swi";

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
  /** Optional pair for the recovered sensitivity correction. */
  echoCombinedFile?: File;
  correctedMagFile?: File;
}
interface ComputeMsg {
  type: "compute";
  reqId: number;
  params: SwiParams;
  showMip: boolean;
}
type InMsg = InitMsg | ComputeMsg;

ctx.onmessage = async (e: MessageEvent<InMsg>) => {
  const msg = e.data;
  try {
    if (msg.type === "init") {
      const [mag, phase] = await Promise.all([
        parseNifti(msg.magFile),
        parseNifti(msg.phaseFile),
      ]);
      geom = mag;

      // Recover the sensitivity field from the two exported magnitudes, if both
      // are present. Failure here is non-fatal: the recompute just runs without
      // sensitivity correction.
      let sensFactor: Float32Array | null = null;
      if (msg.echoCombinedFile && msg.correctedMagFile) {
        try {
          const [ec, cm] = await Promise.all([
            parseNifti(msg.echoCombinedFile),
            parseNifti(msg.correctedMagFile),
          ]);
          if (ec.nxyz === mag.nxyz && cm.nxyz === mag.nxyz) {
            // subarray guards against a stray 4th dimension (use first volume).
            sensFactor = sensitivityFactor(
              ec.data.subarray(0, mag.nxyz),
              cm.data.subarray(0, mag.nxyz),
            );
            sanityCheckRss(mag, ec.data.subarray(0, mag.nxyz));
          } else {
            console.warn(
              "sensitivity correction: echo-combined / corrected magnitude " +
                "dimensions do not match the 4D magnitude; skipping correction",
            );
          }
        } catch (e) {
          console.warn(
            "sensitivity correction: could not parse the source magnitudes; " +
              "skipping correction",
            e,
          );
        }
      }

      pipeline = new SwiPipeline(mag, phase, sensFactor);
      ctx.postMessage({
        type: "ready",
        nt: pipeline.nt,
        hasField: pipeline.hasField,
      });
    } else if (msg.type === "compute") {
      if (!pipeline || !geom) return;
      const data = msg.showMip
        ? pipeline.computeMip(msg.params)
        : pipeline.computeSwi(msg.params);
      const niftiBuffer = encodeNifti1(geom, data, pipeline.dims);
      // ROI stats read the voxels back from the loaded NiiVue volume, so we
      // only need to return the encoded NIfTI for display.
      ctx.postMessage(
        { type: "result", reqId: msg.reqId, niftiBuffer, showMip: msg.showMip },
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
