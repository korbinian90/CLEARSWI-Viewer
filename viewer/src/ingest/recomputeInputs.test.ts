import { describe, it, expect } from "vitest";
import { gzipSync } from "node:zlib";
import { classify, detectJuliaWritesteps, readEchoCounts } from "./classify";
import { parseNifti, readNiftiDims } from "./nifti";
import { selectRecomputeInputs } from "./recomputeInputs";
import { makeNifti2, makeTestNifti, named } from "../testing/fixtures";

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

  it("outweighs the other CLEARSWI.jl stems beside it", async () => {
    const vq = makeTestNifti("voxelquality.nii", [2, 2, 2, 1], new Float32Array(8));
    const mask = makeTestNifti("estimator_mask.nii", [2, 2, 2, 1], new Float32Array(8));
    const files = [mag4d, phase, vq, mask];
    const echoCounts = await readEchoCounts(files);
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

describe("a NIfTI-2 per-echo combined_mag", () => {
  const data = new Float32Array(24).fill(1);
  const plain = makeNifti2("combined_mag.nii", [2, 2, 2, 3], data);
  const phase = makeTestNifti("filtered_phase.nii", [2, 2, 2, 1], new Float32Array(8));

  for (const compressed of [false, true]) {
    it(`stays the recompute magnitude (${compressed ? ".nii.gz" : ".nii"})`, async () => {
      const mag = compressed
        ? new File([gzipSync(new Uint8Array(await plain.arrayBuffer()))], "combined_mag.nii.gz")
        : plain;
      expect(await readNiftiDims(mag)).toEqual([2, 2, 2, 3]);
      const files = [mag, phase];
      const echoCounts = await readEchoCounts(files);
      expect(detectJuliaWritesteps(files, echoCounts)).toBe(false);
      const inputs = selectRecomputeInputs(classify(files, undefined, files, echoCounts));
      expect(inputs.mag?.file).toBe(mag);
      expect(inputs.echoCombined).toBeNull();
      expect(inputs.available).toBe(true);
    });
  }

  it("is read by the voxel parser too", async () => {
    const vol = await parseNifti(plain);
    expect(vol.dims).toEqual([2, 2, 2, 3]);
  });

  it("does not count an unreadable header as Julia evidence", async () => {
    const broken = named("combined_mag.nii");
    const files = [broken, phase];
    const echoCounts = await readEchoCounts(files);
    expect(echoCounts.has("combined_mag.nii")).toBe(false);
    expect(detectJuliaWritesteps(files, echoCounts)).toBe(false);
    const res = classify(files, undefined, files, echoCounts);
    expect(res[0].kind?.recomputeInput).toBe("magnitude");
  });
});
