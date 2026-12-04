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
// AND reports it, so the same parse yields both the field and `m`. The parsing
// and assembly live in `buildPipeline.ts`.
//
// The parsed magnitude/phase live here (transferred in as Files, parsed here),
// so the ~620MB never sits on the main thread. Each result transfers the encoded
// NIfTI ArrayBuffer (for display) and a copy of the displayed voxels (for ROI
// stats) back with zero-copy; the cached SWI/MIP stay intact in the worker.

import { encodeNifti1, type NiftiVolume } from "../ingest/nifti";
import { buildPipeline, type PipelineFiles } from "./buildPipeline";
import type { SwiPipeline, SwiParams } from "./swi";

// In a module worker `self` is the global scope; cast to Worker for the
// onmessage / postMessage(message, transfer) shape without pulling in the
// webworker lib (which would clash with the DOM lib).
const ctx = self as unknown as Worker;

let pipeline: SwiPipeline | null = null;
let geom: NiftiVolume | null = null;

interface InitMsg extends PipelineFiles {
  type: "init";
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

ctx.onmessage = async (e: MessageEvent<InMsg>) => {
  const msg = e.data;
  try {
    if (msg.type === "init") {
      ({ pipeline, geom } = await buildPipeline(msg));
      ctx.postMessage({
        type: "ready",
        nt: pipeline.nt,
        hasField: pipeline.hasField,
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
