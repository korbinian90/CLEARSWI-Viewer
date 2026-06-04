// Web Worker that owns the heavy CLEAR-SWI recomputation so the UI thread stays
// responsive. Imported by App.svelte via `?worker&inline`, so it is bundled and
// base64-inlined into the single self-contained index.html (works under file://,
// no external fetch).
//
// Protocol (main -> worker):
//   { type: "init", magFile, phaseFile }      parse the 4D inputs, build pipeline
//   { type: "compute", reqId, params, showMip } recompute + encode the displayed volume
// (worker -> main):
//   { type: "ready", nt }
//   { type: "result", reqId, niftiBuffer, roi, dims, showMip }   (transferables)
//   { type: "error", message, reqId? }
//
// The parsed magnitude/phase live here (transferred in as Files, parsed here),
// so the ~620MB never sits on the main thread. Each result transfers the encoded
// NIfTI ArrayBuffer (for display) and a copy of the displayed voxels (for ROI
// stats) back with zero-copy; the cached SWI/MIP stay intact in the worker.

import { parseNifti, encodeNifti1, type NiftiVolume } from "../ingest/nifti";
import { SwiPipeline, type SwiParams } from "./swi";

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
      pipeline = new SwiPipeline(mag, phase);
      ctx.postMessage({ type: "ready", nt: pipeline.nt });
    } else if (msg.type === "compute") {
      if (!pipeline || !geom) return;
      const data = msg.showMip
        ? pipeline.computeMip(msg.params)
        : pipeline.computeSwi(msg.params);
      const niftiBuffer = encodeNifti1(geom, data, pipeline.dims);
      const roi = data.slice(); // copy so the cached SWI/MIP stays intact
      ctx.postMessage(
        {
          type: "result",
          reqId: msg.reqId,
          niftiBuffer,
          roi,
          dims: pipeline.dims,
          showMip: msg.showMip,
        },
        [niftiBuffer, roi.buffer],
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
