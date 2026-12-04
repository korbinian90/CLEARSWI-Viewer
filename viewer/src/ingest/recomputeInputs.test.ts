import { describe, it, expect } from "vitest";
import { gzipSync } from "node:zlib";
import { classify, detectJuliaWritesteps, readEchoCounts } from "./classify";
import { readNiftiDims } from "./nifti";
import { selectRecomputeInputs } from "./recomputeInputs";
import { makeTestNifti, named } from "../testing/fixtures";

const files = (stems: string[]) => stems.map((s) => named(`${s}.nii`));

describe("selectRecomputeInputs", () => {
  const ICE = [
    "proto_CLEAR-SWI_Aspire_M",
    "proto_CLEAR-SWI_filtered_phase",
    "proto_CLEAR-SWI_CLEAR-SWI",
  ];

  it("prefers the filtered phase and the ICE per-echo magnitude", () => {
    const inputs = selectRecomputeInputs(
      classify(files([...ICE, "proto_CLEAR-SWI_Aspire_P"])),
    );
    expect(inputs.mag?.stem).toBe("proto_CLEAR-SWI_Aspire_M");
    expect(inputs.phase?.stem).toBe("proto_CLEAR-SWI_filtered_phase");
    expect(inputs.phaseIsFiltered).toBe(true);
    expect(inputs.available).toBe(true);
  });

  it("is not available without a phase", () => {
    const inputs = selectRecomputeInputs(classify(files(["proto_CLEAR-SWI_Aspire_M"])));
    expect(inputs.available).toBe(false);
  });
});

describe("a per-echo combined_mag outside a CLEARSWI.jl folder", () => {
  // A scanner-side folder whose 4D magnitude happens to be named like
  // CLEAR-SWI.jl's 3D one, next to a filtered phase.
  const mag4d = makeTestNifti("combined_mag.nii", [2, 2, 2, 3], new Float32Array(24).fill(1));
  const phase = makeTestNifti("filtered_phase.nii", [2, 2, 2, 1], new Float32Array(8));

  it("reads the echo count from the header, compressed or not", async () => {
    expect(await readNiftiDims(mag4d)).toEqual([2, 2, 2, 3]);
    const gz = new File([gzipSync(new Uint8Array(await mag4d.arrayBuffer()))], "x.nii.gz");
    expect(await readNiftiDims(gz)).toEqual([2, 2, 2, 3]);
    expect(await readNiftiDims(named("notes.nii"))).toBeNull();
  });

  it("stays the recompute magnitude", async () => {
    const files = [mag4d, phase];
    const echoCounts = await readEchoCounts(files);
    expect(echoCounts.get("combined_mag.nii")).toBe(3);
    expect(detectJuliaWritesteps(files, echoCounts)).toBe(false);
    const inputs = selectRecomputeInputs(classify(files, undefined, files, echoCounts));
    expect(inputs.mag?.file).toBe(mag4d);
    expect(inputs.echoCombined).toBeNull();
    expect(inputs.available).toBe(true);
  });

  it("keeps its role even beside settings_swi.txt", async () => {
    const files = [mag4d, phase];
    const echoCounts = await readEchoCounts(files);
    const res = classify(files, undefined, [...files, named("settings_swi.txt")], echoCounts);
    expect(res[0].kind?.recomputeInput).toBe("magnitude");
  });
});
