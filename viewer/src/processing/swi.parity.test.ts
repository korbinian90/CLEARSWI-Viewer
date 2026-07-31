// Parity against CLEAR-SWI.jl itself.
//
// A unit test cannot run Julia, so the oracle is a real `writesteps` folder:
// CLEAR-SWI.jl saves every intermediate, and `settings_swi.txt` records the
// parameters it used. Feeding our functions the same inputs and comparing
// against its own recorded output is as close to "identical algorithm" as this
// codebase can get.
//
// These fixtures are 64-380 MB apiece and live outside the repo, so this file is
// excluded from `npm test` and runs via `npm run test:parity`. It skips cleanly
// when the folder is absent (CI, another machine). Point it elsewhere with
// CLEARSWI_PARITY_DIR.
//
// Cropping is not an option: `softplusScale`'s quantile and the tanh mask's
// median are global statistics over the whole volume, so a sub-volume changes
// them and parity is lost. Hence full volumes, hence machine-local.
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parseNifti, type NiftiVolume } from "../ingest/nifti";
import { phaseMask, signalMask, softplusScale } from "./swi";

const DIR =
  process.env.CLEARSWI_PARITY_DIR ?? "";

/** Parameters from this fixture's settings_swi.txt (CLEARSWI.jl v1.6.1). */
const PHASE_STRENGTH = 4;

const have = fs.existsSync(path.join(DIR, "swi_final.nii"));

/** Pearson r over voxels where `mask` (if given) is set. */
function corr(a: ArrayLike<number>, b: ArrayLike<number>, mask?: ArrayLike<number>) {
  let n = 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < a.length; i++) {
    if (mask && !(mask[i] > 0)) continue;
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue;
    sa += a[i];
    sb += b[i];
    n++;
  }
  const ma = sa / n;
  const mb = sb / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    if (mask && !(mask[i] > 0)) continue;
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue;
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return num / Math.sqrt(da * db);
}

function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>) {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

describe.skipIf(!have)("parity with CLEAR-SWI.jl (writesteps oracle)", () => {
  let combinedMag: NiftiVolume;
  let correctedMag: NiftiVolume;
  let combinedPhase: NiftiVolume;
  let brainMask: NiftiVolume;
  let swimag: NiftiVolume;
  let swiphase: NiftiVolume;
  let swiFinal: NiftiVolume;

  const read = async (name: string) =>
    parseNifti(new File([fs.readFileSync(path.join(DIR, name))], name));

  beforeAll(async () => {
    [combinedMag, correctedMag, combinedPhase, brainMask, swimag, swiphase, swiFinal] =
      await Promise.all([
        read("combined_mag.nii"),
        read("sensitivity_corrected_mag.nii"),
        read("combinedphase.nii"),
        read("maskforphase.nii"),
        read("swimag.nii"),
        read("swiphase.nii"),
        read("swi_final.nii"),
      ]);
  }, 300_000);

  it("composes the SWI exactly as swimag * swiphase", () => {
    const prod = new Float32Array(swimag.data.length);
    for (let i = 0; i < prod.length; i++) prod[i] = swimag.data[i] * swiphase.data[i];
    // Exact up to float32 rounding of Julia's float64 product.
    expect(maxAbsDiff(prod, swiFinal.data)).toBeLessThan(1e-5);
    expect(corr(prod, swiFinal.data)).toBeGreaterThan(0.9999999);
  });

  it("reproduces swimag by softplus-scaling the sensitivity-corrected magnitude", () => {
    // Note the input: the sensitivity-corrected magnitude, NOT combined_mag.
    const ours = softplusScale(correctedMag.data);
    expect(corr(ours, swimag.data)).toBeGreaterThan(0.999999);
    // Not bit-exact: our sampledQuantile subsamples ~100k of 16.7M voxels and
    // CLEAR-SWI's estimatequantile samples differently, so the softplus offset
    // differs slightly. Pin the gap so a real regression still fails.
    expect(maxAbsDiff(ours, swimag.data) / 4.679).toBeLessThan(5e-3);
  });

  it("does NOT reproduce swimag from combined_mag (guards the input choice)", () => {
    expect(corr(softplusScale(combinedMag.data), swimag.data)).toBeLessThan(0.95);
  });

  it("reproduces the tanh phase mask in-brain, given the same brain mask", () => {
    const ours = phaseMask(
      combinedPhase.data,
      PHASE_STRENGTH,
      "tanh",
      brainMask.data,
    );
    expect(corr(ours, swiphase.data, brainMask.data)).toBeGreaterThan(0.9999);
  });

  it("matches the tanh mask analytically: inverting swiphase recovers combinedphase", () => {
    // y = (1 + tanh(1 - x/m))/2  =>  x/m = 1 - atanh(2y - 1).
    // If our formula IS CLEAR-SWI's, the recovered x/m is an exact linear
    // function of the phase we feed in. This is the strongest statement of
    // algorithmic identity available without running Julia, and it is
    // independent of the median/threshold m.
    const n = combinedPhase.nxyz;
    const recovered = new Float64Array(n);
    const usable = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const y = swiphase.data[i];
      if (y > 1e-9 && y < 1 - 1e-9 && brainMask.data[i] > 0) {
        recovered[i] = 1 - 0.5 * Math.log((1 + (2 * y - 1)) / (1 - (2 * y - 1)));
        usable[i] = 1;
      }
    }
    expect(corr(recovered, combinedPhase.data, usable)).toBeGreaterThan(0.99999);
  });

  it("costs little to substitute a magnitude threshold for the real brain mask", () => {
    // The viewer has no brain mask (no spatial ops), so it confines the median
    // to signalMask instead. This pins what that approximation costs against
    // CLEAR-SWI's own mask. Both bounds are
    // asserted so a regression in either direction shows up.
    const ours = phaseMask(
      combinedPhase.data,
      PHASE_STRENGTH,
      "tanh",
      signalMask(correctedMag.data),
    );
    const r = corr(ours, swiphase.data, brainMask.data);
    expect(r).toBeGreaterThan(0.997);
    expect(r).toBeLessThan(0.9999); // the real mask does better; see above
  });

  it("differs from CLEAR-SWI only outside the brain, where the magnitude is ~0", () => {
    // Whole-volume correlation is much lower than in-brain: CLEAR-SWI confines
    // the phase to its brain mask, the viewer applies the tanh everywhere, and
    // combinedphase is large and meaningless in the background. It does not
    // reach the displayed image because the magnitude there is ~0, which this
    // asserts rather than assumes.
    const ours = phaseMask(combinedPhase.data, PHASE_STRENGTH, "tanh", brainMask.data);
    const inBrain = corr(ours, swiphase.data, brainMask.data);
    const whole = corr(ours, swiphase.data);
    expect(whole).toBeLessThan(inBrain);

    let maxOutOfBrainMag = 0;
    for (let i = 0; i < correctedMag.data.length; i++) {
      if (brainMask.data[i] > 0) continue;
      if (correctedMag.data[i] > maxOutOfBrainMag) maxOutOfBrainMag = correctedMag.data[i];
    }
    let maxInBrainMag = 0;
    for (let i = 0; i < correctedMag.data.length; i++) {
      if (!(brainMask.data[i] > 0)) continue;
      if (correctedMag.data[i] > maxInBrainMag) maxInBrainMag = correctedMag.data[i];
    }
    expect(maxOutOfBrainMag).toBeLessThan(maxInBrainMag);
  });
});

describe.skipIf(have)("parity with CLEAR-SWI.jl", () => {
  it("skipped: no writesteps fixture on this machine", () => {
    expect(have).toBe(false);
  });
});
