// Which inputs may set the tanh scale: only the filtered phase carries one, and
// only a tanh mask can be inverted for it.
import { describe, expect, it } from "vitest";
import { readJuliaSettings } from "../ingest/classify";
import { makeRawNifti, makeTestNifti } from "../testing/fixtures";
import { buildPipeline, type PipelineFiles } from "./buildPipeline";
import {
  DEFAULT_SWI_PARAMS,
  phaseMask,
  tanhPhaseMask,
  type PhaseScalingType,
  type SwiParams,
} from "./swi";

const DIMS: [number, number, number, number] = [20, 20, 5, 1];
const N = DIMS[0] * DIMS[1] * DIMS[2];
const M = 0.05;

/** Normally distributed field with a standard deviation of `M`. */
const FIELD = Float32Array.from(
  { length: N },
  (_, i) => M * Math.sqrt(-2 * Math.log((i + 0.5) / N)) * Math.cos(i * 2.399963),
);
const ONES = new Float32Array(N).fill(1);
const volume = (name: string, data: Float32Array) => makeTestNifti(name, DIMS, data);
const MAG = volume("mag.nii", new Float32Array(N).fill(100));

/** Stored as 12-bit pixels with the given slope and intercept -2048 * slope. */
function storedPhase(slope: number): File {
  const pixels = Array.from(FIELD, (v) => Math.round(2048 + (v / Math.PI) * 2048));
  return makeRawNifti("phase.nii", DIMS, pixels, {
    datatype: 512,
    sclSlope: slope,
    sclInter: -2048 * slope,
  });
}

async function build(files: Partial<PipelineFiles> & Pick<PipelineFiles, "phaseFile" | "phaseIsFiltered">) {
  const { pipeline } = await buildPipeline({ magFile: MAG, declaredScalingType: null, ...files });
  return pipeline;
}

describe("phase that is not filtered", () => {
  const raw = [
    ["Siemens phase codes", 2],
    ["radians", Math.PI / 2048],
  ] as const;

  it.each(raw)("does not give its rescale slope as the tanh scale: %s", async (_, slope) => {
    const phaseFile = storedPhase(slope);
    const pipeline = await build({ phaseFile, phaseIsFiltered: false });
    expect(pipeline.productionStatus?.scaleSource).toBe("none");
    expect(pipeline.hasProduction).toBe(false);

    // The estimated scale does not depend on the unit the phase is stored in.
    const radians = await build({
      phaseFile: volume("phase.nii", FIELD),
      phaseIsFiltered: false,
    });
    const ours = pipeline.computePhaseMask(DEFAULT_SWI_PARAMS);
    const ref = radians.computePhaseMask(DEFAULT_SWI_PARAMS);
    for (let i = 0; i < N; i++) expect(Math.abs(ours[i] - ref[i])).toBeLessThan(0.03);
  });

  it("keeps positive, negative and triangular available", async () => {
    const pipeline = await build({ phaseFile: storedPhase(2), phaseIsFiltered: false });
    for (const phaseType of ["positive", "negative", "triangular"] as const) {
      const p: SwiParams = { ...DEFAULT_SWI_PARAMS, phaseType };
      expect(() => pipeline.computePhaseMask(p)).not.toThrow();
    }
  });

  it("is not scaled by the exported mask or the voxel quality either", async () => {
    const pipeline = await build({
      phaseFile: storedPhase(2),
      phaseIsFiltered: false,
      shippedMaskFile: volume("swiphase.nii", tanhPhaseMask(FIELD, M)),
      voxelQualityFile: volume("voxelquality.nii", ONES),
      estimatorMaskFile: volume("estimator_mask.nii", ONES),
      declaredStrength: 15,
    });
    expect(pipeline.productionStatus).toMatchObject({
      scaleSource: "none",
      scaleCrossCheck: null,
      weightedMedian: null,
      strength: 15,
    });
  });
});

it("the filtered phase gives its tanh scale by its rescale slope", async () => {
  const slope = (3 * M) / 2048;
  const pipeline = await build({ phaseFile: storedPhase(slope), phaseIsFiltered: true });
  expect(pipeline.productionStatus?.scaleSource).toBe("header");
  expect(pipeline.productionStatus?.scale).toBeCloseTo(M, 7);
});

describe("CLEARSWI.jl phase mask of a declared scaling type", () => {
  const maskOf = (type: PhaseScalingType) =>
    type === "tanh" || type === "negativetanh" || type === "symmetrictanh"
      ? tanhPhaseMask(FIELD, M, type)
      : phaseMask(FIELD, 4, type);
  const load = (type: PhaseScalingType, declaredScalingType: string | null, vq = false) =>
    build({
      phaseFile: volume("combinedphase.nii", FIELD),
      phaseIsFiltered: true,
      shippedMaskFile: volume("swiphase.nii", maskOf(type)),
      voxelQualityFile: vq ? volume("voxelquality.nii", ONES) : undefined,
      estimatorMaskFile: vq ? volume("estimator_mask.nii", ONES) : undefined,
      declaredStrength: 4,
      declaredScalingType,
      convention: "julia",
    });

  it.each(["tanh", null])("is inverted for the scale when the type is %s", async (declared) => {
    const status = (await load("tanh", declared)).productionStatus!;
    expect(status.scaleSource).toBe("shippedMask");
    expect(status.scale / M).toBeCloseTo(1, 4);
  });

  const others = ["negativetanh", "symmetrictanh", "positive", "negative", "triangular"] as const;

  it.each(others)("is not inverted when the type is %s", async (type) => {
    const status = (await load(type, type)).productionStatus!;
    expect(status.scaleSource).toBe("none");
    expect(status.scaleCrossCheck).toBeNull();
  });

  it.each(others)("leaves the scale to the weighted median when the type is %s", async (type) => {
    const status = (await load(type, type, true)).productionStatus!;
    expect(status.scaleSource).toBe("reduction");
    expect(status.scaleCrossCheck).toBeNull();
  });
});

describe("readJuliaSettings", () => {
  const read = (text: string) => readJuliaSettings([new File([text], "settings_swi.txt")]);
  const cli = (text: string) => new File([text], "settings_clearswi.txt");

  it("reads the strength and the type from settings_swi.txt", async () => {
    expect(
      await read("phase_unwrap: laplacian\nphase_scaling_type: symmetrictanh\nphase_scaling_strength: 4\n"),
    ).toEqual({ strength: 4, scalingType: "symmetrictanh" });
    expect(
      await read("phase_scaling_type = :tanh\nphase_scaling_strength = 1.5   (ICE scaling strength = 15)"),
    ).toEqual({ strength: 1.5, scalingType: "tanh" });
  });

  it("falls back to the command line's settings_clearswi.txt", async () => {
    const f = cli("phase-scaling-type: positive\nphase-scaling-strength: 3\n");
    expect(await readJuliaSettings([f])).toEqual({ strength: 3, scalingType: "positive" });
    const swi = new File(["phase_scaling_type: tanh"], "settings_swi.txt");
    expect(await readJuliaSettings([f, swi])).toEqual({ strength: null, scalingType: "tanh" });
  });

  it.each([["4e-2", 0.04], [".5", 0.5], ["4.", 4], ["0", null], ["-1", null]])(
    "reads the strength %s as %s",
    async (text, strength) => {
      const f = cli(`phase-scaling-strength: ${text}\n`);
      expect((await readJuliaSettings([f])).strength).toBe(strength);
    },
  );

  it("is null without the file or the entry", async () => {
    const none = { strength: null, scalingType: null };
    expect(await readJuliaSettings([])).toEqual(none);
    expect(await read("phase_unwrap: romeo")).toEqual(none);
  });
});
