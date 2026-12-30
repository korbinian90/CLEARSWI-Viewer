// The viewer against the public CLEARSWI.jl release, on a synthetic phantom.
//
// `fixtures/clearswi-jl/` holds what CLEARSWI.jl v1.8.0 wrote for it with
// `viewer_dir` set (see its README and `scripts/make-clearswi-fixture.jl`): the
// output folder, the 4D inputs it was given, and two `writesteps` factors of
// the SWI. These tests load that folder the way the app does (classify, pick
// the recompute inputs, build the pipeline) and require the live recomputation
// to reproduce CLEARSWI.jl's own SWI, phase mask and mIP.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  classify,
  detectJuliaWritesteps,
  readEchoCounts,
  readJuliaSettings,
} from "../ingest/classify";
import { parseNifti, type NiftiVolume } from "../ingest/nifti";
import { selectRecomputeInputs, type RecomputeInputs } from "../ingest/recomputeInputs";
import { named } from "../testing/fixtures";
import { buildPipeline } from "./buildPipeline";
import { DEFAULT_SWI_PARAMS, type SwiParams, type SwiPipeline } from "./swi";

const DIR = path.join(__dirname, "fixtures", "clearswi-jl");

function folder(sub: string): File[] {
  return fs
    .readdirSync(path.join(DIR, sub))
    .map((f) => new File([fs.readFileSync(path.join(DIR, sub, f))], f));
}

const OUTPUT = folder("output");
const INPUT = folder("input");
/** The output folder plus the inputs given to CLEARSWI.jl, as a user loads it. */
const LOADED = [...OUTPUT, ...INPUT];
const isText = (f: File) => f.name.endsWith(".txt");

async function volume(files: File[], name: string): Promise<NiftiVolume> {
  const f = files.find((x) => x.name === name);
  if (!f) throw new Error(`fixture is missing ${name}`);
  return parseNifti(f);
}

/** Classify and build the pipeline exactly as App.svelte and the worker do. */
async function load(selection: File[]): Promise<{
  inputs: RecomputeInputs;
  pipeline: SwiPipeline;
  params: SwiParams;
}> {
  const nifti = selection.filter((f) => /\.nii(\.gz)?$/i.test(f.name));
  const echoCounts = await readEchoCounts(nifti);
  const inputs = selectRecomputeInputs(classify(nifti, undefined, selection, echoCounts));
  const julia = detectJuliaWritesteps(selection, echoCounts);
  const settings = await readJuliaSettings(selection);
  const { pipeline } = await buildPipeline({
    magFile: inputs.mag!.file,
    altMagFiles: inputs.magCandidates.slice(1).map((o) => o.file),
    phaseFile: inputs.phase!.file,
    phaseIsFiltered: inputs.phaseIsFiltered,
    sensitivityFieldFile: inputs.sensitivityField?.file,
    echoCombinedFile: inputs.echoCombined?.file,
    correctedMagFile: inputs.correctedMag?.file,
    voxelQualityFile: inputs.voxelQuality?.file,
    estimatorMaskFile: inputs.estimatorMask?.file,
    displayMaskFile: inputs.displayMask?.file,
    shippedMaskFile: inputs.shippedMask?.file,
    declaredStrength: julia ? settings.strength : null,
    declaredScalingType: settings.scalingType,
    convention: julia ? "julia" : "ice",
  });
  // The app opens the slider on the strength the run declared.
  const shipped = pipeline.productionStatus?.strength;
  const params = {
    ...DEFAULT_SWI_PARAMS,
    phaseStrength: shipped ?? DEFAULT_SWI_PARAMS.phaseStrength,
  };
  return { inputs, pipeline, params };
}

function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

function max(a: ArrayLike<number>): number {
  let m = -Infinity;
  for (let i = 0; i < a.length; i++) m = Math.max(m, a[i]);
  return m;
}

/** Least-squares scale `k` with `ours ~ k * ref`. */
function fitScale(ours: ArrayLike<number>, ref: ArrayLike<number>): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < ref.length; i++) {
    num += ours[i] * ref[i];
    den += ref[i] * ref[i];
  }
  return num / den;
}

/** Largest deviation from `ours = k * ref`, relative to the image maximum. */
function relativeMisfit(
  ours: ArrayLike<number>,
  ref: ArrayLike<number>,
  k: number,
): number {
  let m = 0;
  for (let i = 0; i < ref.length; i++) m = Math.max(m, Math.abs(ours[i] - k * ref[i]));
  return m / (k * max(ref));
}

describe("CLEARSWI.jl v1.8.0 output folder (synthetic phantom)", () => {
  it("records the release it was generated with", () => {
    const settings = fs.readFileSync(path.join(DIR, "output", "settings_swi.txt"), "utf8");
    expect(settings).toMatch(/^# CLEARSWI 1\.8\.0$/m);
  });

  it("recognises every file as the intended kind", () => {
    const nifti = LOADED.filter((f) => !isText(f));
    const ids = Object.fromEntries(
      classify(nifti, undefined, LOADED).map((o) => [o.file.name, o.kind?.id ?? null]),
    );
    expect(ids).toEqual({
      "combined_mag.nii.gz": "combined_mag",
      "sensitivity_corrected_mag.nii.gz": "sensitivity_corrected_mag",
      "filtered_phase.nii.gz": "clearswi_filtered_phase",
      "voxelquality.nii.gz": "voxelquality",
      "estimator_mask.nii.gz": "romeo_estimator_mask",
      "swi.nii.gz": "clearswi",
      "mip.nii.gz": "clearswi_mip",
      "mag.nii.gz": "input_mag_echoes",
      "phase.nii.gz": "input_phase_echoes",
    });
    // The writesteps factors, should a user load them too.
    const steps = folder("steps");
    const stepIds = classify(steps).map((o) => o.kind?.id);
    expect(stepIds).toEqual(["clearswi_mag", "clearswi_phasemask"]);
  });

  it("detects the CLEARSWI.jl convention and its strength", async () => {
    expect(detectJuliaWritesteps(LOADED)).toBe(true);
    expect(await readJuliaSettings(LOADED)).toEqual({ strength: 4, scalingType: "tanh" });
    // The library writes no settings_swi.txt; the viewer_dir stems still tell.
    expect(detectJuliaWritesteps(LOADED.filter((f) => !isText(f)))).toBe(true);
  });

  it("feeds the recompute from the 4D input and the viewer_dir files", async () => {
    const { inputs, pipeline } = await load(LOADED);
    expect(inputs.mag?.file.name).toBe("mag.nii.gz");
    expect(inputs.phase?.file.name).toBe("filtered_phase.nii.gz");
    expect(inputs.phaseIsFiltered).toBe(true);
    expect(inputs.echoCombined?.file.name).toBe("combined_mag.nii.gz");
    expect(inputs.correctedMag?.file.name).toBe("sensitivity_corrected_mag.nii.gz");
    expect(inputs.voxelQuality?.file.name).toBe("voxelquality.nii.gz");
    expect(inputs.estimatorMask?.file.name).toBe("estimator_mask.nii.gz");
    expect(pipeline.nt).toBe(3);
    expect(pipeline.hasField).toBe(true);
    expect(pipeline.hasProduction).toBe(true);
    expect(pipeline.productionStatus?.convention).toBe("julia");
    // `m` from CLEARSWI.jl's own weighted median, not from a header slope.
    expect(pipeline.productionStatus?.scaleSource).toBe("reduction");
    expect(pipeline.productionStatus?.strength).toBe(4);
  });

  describe("live recomputation reproduces CLEARSWI.jl", () => {
    let swi: NiftiVolume;
    let mip: NiftiVolume;
    let swiphase: NiftiVolume;
    let swimag: NiftiVolume;

    beforeAll(async () => {
      const steps = folder("steps");
      [swi, mip, swiphase, swimag] = await Promise.all([
        volume(OUTPUT, "swi.nii.gz"),
        volume(OUTPUT, "mip.nii.gz"),
        volume(steps, "swiphase.nii.gz"),
        volume(steps, "swimag.nii.gz"),
      ]);
    });

    it("rebuilds the phase mask (swiphase) everywhere", async () => {
      const { pipeline, params } = await load(LOADED);
      const ours = pipeline.computePhaseMask(params);
      // Same field, same weighted-median element, same tanh: what is left is
      // the float32 rounding of the stored mask (spacing 6e-8 below 1).
      expect(maxAbsDiff(ours, swiphase.data)).toBeLessThan(1e-6);
    });

    it("rebuilds the SWI up to one global scale", async () => {
      const { pipeline, params } = await load(LOADED);
      const ours = pipeline.computeSwi(params);
      // The viewer normalises the sensitivity factor to a median of 1, so its
      // magnitude is CLEARSWI.jl's times one constant; the softplus is
      // homogeneous of degree 1 and keeps it a constant. Everything else
      // agrees to a few float32 ulps, the rounding of the stored intermediates.
      const k = fitScale(ours, swi.data);
      expect(relativeMisfit(ours, swi.data, k)).toBeLessThan(2e-6);
      // The same constant takes swimag to our magnitude: ours / mask.
      const mask = pipeline.computePhaseMask(params);
      const ourMag = ours.map((v, i) => (mask[i] > 0 ? v / mask[i] : 0));
      const kMag = fitScale(ourMag, swimag.data);
      expect(Math.abs(kMag / k - 1)).toBeLessThan(5e-6);
    });

    it("rebuilds the mIP on the slices both windows cover", async () => {
      const { pipeline, params } = await load(LOADED);
      const n = 7; // CLEARSWI.jl's createMIP default
      const ours = pipeline.computeMip({ ...params, mipSlices: n });
      const k = fitScale(pipeline.computeSwi(params), swi.data);
      // CLEARSWI.jl's slice j covers j..j+n-1 and has nz-n+1 slices; ours is
      // centred, so our slice j+floor(n/2) is its slice j.
      const [nx, ny, nz] = pipeline.dims;
      const plane = nx * ny;
      expect(mip.dims[2]).toBe(nz - n + 1);
      const half = Math.floor(n / 2);
      const a = ours.subarray(half * plane, (half + nz - n + 1) * plane);
      expect(relativeMisfit(a, mip.data, k)).toBeLessThan(2e-6);
    });

    it("gives the same SWI without settings_swi.txt", async () => {
      const withSettings = await load(LOADED);
      const without = await load(LOADED.filter((f) => !isText(f)));
      expect(without.pipeline.productionStatus?.strength).toBeNull();
      expect(without.params.phaseStrength).toBe(4); // the slider default
      const a = withSettings.pipeline.computeSwi(withSettings.params);
      const b = without.pipeline.computeSwi(without.params);
      expect(maxAbsDiff(a, b)).toBeLessThan(1e-6 * max(a));
    });
  });

  it("shows a standard SWI beside it without feeding the recompute", async () => {
    const standard = named("SWI_Images.nii.gz");
    const nifti = LOADED.filter((f) => !isText(f));
    const before = selectRecomputeInputs(classify(nifti, undefined, LOADED));
    const res = classify([...nifti, standard], undefined, [...LOADED, standard]);
    expect(res.find((o) => o.file === standard)?.kind?.id).toBe("standard_swi");
    const after = selectRecomputeInputs(res);
    for (const key of Object.keys(before) as (keyof RecomputeInputs)[]) {
      if (key === "magCandidates") continue;
      const x = before[key];
      const y = after[key];
      expect(typeof x === "object" && x ? x.file : x, key).toBe(
        typeof y === "object" && y ? y.file : y,
      );
    }
    expect(after.magCandidates.map((o) => o.file)).toEqual(
      before.magCandidates.map((o) => o.file),
    );
  });
});
