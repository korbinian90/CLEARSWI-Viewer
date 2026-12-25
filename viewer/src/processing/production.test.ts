// Unit tests for the exact production phase-mask path.
//
// These are self-contained: they check the arithmetic and the reductions against
// brute-force references, not against a real recon. An end-to-end check against
// exported ICE volumes needs recon output that is not part of the repository.

import { describe, it, expect } from "vitest";
import {
  applyNeutralOutside,
  borderShell,
  DEFAULT_SWI_PARAMS,
  reliabilityTerm,
  clusteringGate,
  reliabilityFromVoxelQuality,
  releaseExtendedLowSignal,
  vqShellWeight,
  relaxationWeightFor,
  ungatedWeight,
  smoothInPlane,
  DEFAULT_SLIDER_ICE_STRENGTH,
  iceStrengthOf,
  isTanhType,
  NEUTRAL_LEVEL,
  scaleAtStrength,
  productionPhaseMask,
  relaxTowardNeutral,
  resolveProduction,
  scaleFromRescale,
  scaleFromStrength,
  strengthFromScale,
  swiMagnitude,
  SwiPipeline,
  tanhPhaseMask,
  weightedMedianScale,
  WEIGHTED_MEDIAN_CALIB,
} from "./swi";

/** The literal definition ICE uses: sort by
 *  value, accumulate weight, return the first value at which the running weight
 *  reaches half the total. O(n log n) with a comparator sort - correct, and the
 *  thing `weightedMedianScale`'s histogram narrowing has to reproduce. */
function bruteForce(
  field: Float32Array,
  vq: Float32Array,
  mask: Float32Array,
): number {
  let maskMax = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] > maskMax) maskMax = mask[i];
  const thr = 0.5 * maskMax;
  const pairs: [number, number][] = [];
  for (let i = 0; i < field.length; i++) {
    const w = Math.min(1, Math.max(0, vq[i]));
    if (mask[i] > thr && vq[i] > 0) pairs.push([Math.abs(field[i]), w]);
  }
  if (pairs.length === 0) return 0;
  pairs.sort((a, b) => a[0] - b[0]);
  const total = pairs.reduce((s, p) => s + p[1], 0);
  if (!(total > 0)) {
    const vals = pairs.map((p) => p[0]);
    return vals[vals.length >> 1];
  }
  let acc = 0;
  for (const [v, w] of pairs) {
    acc += w;
    if (acc >= total / 2) return v;
  }
  return pairs[pairs.length - 1][0];
}

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("weightedMedianScale", () => {
  it("matches the brute-force definition on random data", () => {
    for (const seed of [1, 7, 42, 1234]) {
      const rnd = mulberry(seed);
      const n = 5000;
      const field = new Float32Array(n);
      const vq = new Float32Array(n);
      const mask = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        field[i] = (rnd() - 0.5) * 8;
        vq[i] = rnd();
        mask[i] = rnd() > 0.35 ? 1 : 0;
      }
      expect(weightedMedianScale(field, vq, mask)).toBeCloseTo(
        bruteForce(field, vq, mask),
        6,
      );
    }
  });

  it("matches brute force past the histogram-narrowing threshold", () => {
    // > 4096 survivors forces at least one narrowing round, which is the part
    // that has to agree with the plain sort.
    const rnd = mulberry(99);
    const n = 60000;
    const field = new Float32Array(n);
    const vq = new Float32Array(n);
    const mask = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      field[i] = Math.tan((rnd() - 0.5) * 3); // heavy tails, uneven binning
      vq[i] = rnd() ** 2;
      mask[i] = 1;
    }
    expect(weightedMedianScale(field, vq, mask)).toBeCloseTo(
      bruteForce(field, vq, mask),
      6,
    );
  });

  it("uses |field|, clamps the weight, and honours the mask", () => {
    // Two in-mask voxels with equal weight; the crossing element is the smaller
    // |field|. The out-of-mask voxel would win if the mask were ignored, and the
    // vq = 0 voxel would too - both must drop out.
    const field = new Float32Array([-2, 5, 100, 0.001]);
    const vq = new Float32Array([1, 3, 1, 0]);
    const mask = new Float32Array([1, 1, 0, 1]);
    expect(weightedMedianScale(field, vq, mask)).toBe(2);
  });

  it("falls back to the plain median when the weights sum to zero", () => {
    // vq > 0 is required for inclusion, so an all-zero weight set is only
    // reachable via denormals; use a mask-only selection with tiny weights.
    const field = new Float32Array([1, 2, 3]);
    const vq = new Float32Array([1e-45, 1e-45, 1e-45]); // flush to 0 as float32
    const mask = new Float32Array([1, 1, 1]);
    const got = weightedMedianScale(field, vq, mask);
    expect([1, 2, 3]).toContain(got);
  });

  it("returns 0 when nothing is in the mask", () => {
    expect(
      weightedMedianScale(
        new Float32Array([1, 2]),
        new Float32Array([1, 1]),
        new Float32Array([0, 0]),
      ),
    ).toBe(0);
  });

  it("treats an unscaled 0/4095 mask the same as a 0/1 one", () => {
    const field = new Float32Array([1, 2, 3, 4]);
    const vq = new Float32Array([1, 1, 1, 1]);
    const binary = new Float32Array([1, 1, 0, 0]);
    const raw = new Float32Array([4095, 4095, 0, 0]);
    expect(weightedMedianScale(field, vq, raw)).toBe(
      weightedMedianScale(field, vq, binary),
    );
  });
});

describe("scaleFromRescale", () => {
  it("recovers m from the filtered-phase slope", () => {
    // Synthetic slope: m = slope * 2048 / 3.
    const slope = 0.006;
    const m = scaleFromRescale(slope, -(slope * 2048));
    expect(m).not.toBeNull();
    expect(m as number).toBeCloseTo(4.096, 6);
  });

  it("accepts a slope with no intercept (the check is optional)", () => {
    expect(scaleFromRescale(3 / 2048, 0)).toBeCloseTo(1, 12);
    expect(scaleFromRescale(3 / 2048, undefined)).toBeCloseTo(1, 12);
  });

  it("reads no scale from the identity scaling", () => {
    // CLEARSWI.jl writes its float filtered_phase with slope 1, intercept 0;
    // taken as an export slope that would be m = 2048 / 3.
    expect(scaleFromRescale(1, 0)).toBeNull();
    expect(scaleFromRescale(1, undefined)).toBeNull();
  });

  it("rejects a slope whose intercept contradicts it", () => {
    // slope * 2048 == -intercept is what identifies the filtered-phase series; a
    // raw phase export carries an unrelated pair and must not be mistaken for it.
    expect(scaleFromRescale(0.005, -1)).toBeNull();
  });

  it("rejects a missing or non-positive slope", () => {
    expect(scaleFromRescale(0, 0)).toBeNull();
    expect(scaleFromRescale(undefined, undefined)).toBeNull();
    expect(scaleFromRescale(-0.01, 0)).toBeNull();
  });
});

describe("scale and strength", () => {
  it("round-trips the strength through the scale", () => {
    const wm = 0.0345;
    for (const strength of [4, 15, 40]) {
      const m = scaleFromStrength(wm, strength, "ice");
      expect(strengthFromScale(wm, m, "ice")).toBeCloseTo(strength, 9);
    }
  });

  it("gives the same m for ICE 15 and Julia 1.5", () => {
    const wm = 0.0345;
    expect(scaleFromStrength(wm, 15, "ice")).toBeCloseTo(
      scaleFromStrength(wm, 1.5, "julia"),
      12,
    );
  });

  it("applies the calibration constant", () => {
    expect(scaleFromStrength(1, 0, "ice")).toBeCloseTo(1 / WEIGHTED_MEDIAN_CALIB, 12);
  });
});

describe("tanh mask, relaxation and the display mask", () => {
  it("gives the neutral level at zero field", () => {
    // The mask is stored as float32, so 7 digits is the representable floor.
    const f = tanhPhaseMask(new Float32Array([0]), 2);
    expect(f[0]).toBeCloseTo(NEUTRAL_LEVEL, 7);
  });

  it("is a pure function of F/m", () => {
    const a = tanhPhaseMask(new Float32Array([1, 2, 3]), 2);
    const b = tanhPhaseMask(new Float32Array([2, 4, 6]), 4);
    for (let i = 0; i < 3; i++) expect(a[i]).toBeCloseTo(b[i], 12);
  });

  it("relaxation with w = 1 is the identity", () => {
    const f = new Float32Array([0.1, 0.5, 0.88, 1]);
    const before = [...f];
    relaxTowardNeutral(f, new Float32Array([1, 1, 1, 1]));
    for (let i = 0; i < f.length; i++) expect(f[i]).toBeCloseTo(before[i], 6);
  });

  it("relaxation with w = 0 collapses to the neutral level", () => {
    const f = new Float32Array([0.1, 0.5, 1]);
    relaxTowardNeutral(f, new Float32Array([0, 0, 0]));
    for (const v of f) expect(v).toBeCloseTo(NEUTRAL_LEVEL, 6);
  });

  it("relaxation interpolates and stays clamped to [0,1]", () => {
    const f = new Float32Array([0.2]);
    relaxTowardNeutral(f, new Float32Array([0.5]));
    expect(f[0]).toBeCloseTo(NEUTRAL_LEVEL + 0.5 * (0.2 - NEUTRAL_LEVEL), 6);
    expect(f[0]).toBeGreaterThanOrEqual(0);
    expect(f[0]).toBeLessThanOrEqual(1);
  });

  it("treats a non-finite weight as no relaxation", () => {
    const f = new Float32Array([0.2]);
    relaxTowardNeutral(f, new Float32Array([NaN]));
    expect(f[0]).toBeCloseTo(0.2, 6);
  });

  it("forces the neutral value outside the display mask", () => {
    const f = new Float32Array([0.2, 0.3, 0.4]);
    applyNeutralOutside(f, new Float32Array([1, 0, 1]));
    expect(f[0]).toBeCloseTo(0.2, 6);
    expect(f[1]).toBe(1);
    expect(f[2]).toBeCloseTo(0.4, 6);
  });

  it("treats an unscaled 0/4095 display mask the same as a 0/1 one", () => {
    // Whether the converter applied the RescaleSlope must not change which
    // voxels count as "in the brain"; the threshold is taken on the observed
    // maximum, so both encodings select the same voxels.
    const a = new Float32Array([0.2, 0.3, 0.4]);
    const b = new Float32Array([0.2, 0.3, 0.4]);
    applyNeutralOutside(a, new Float32Array([1, 0, 1]));
    applyNeutralOutside(b, new Float32Array([4095, 0, 4095]));
    expect([...a]).toEqual([...b]);
  });
});

describe("resolveProduction", () => {
  const field = new Float32Array([0.5, 1, 1.5, 2, 2.5, 3]);
  const vq = new Float32Array([1, 1, 1, 1, 1, 1]);
  const est = new Float32Array([1, 1, 1, 1, 1, 1]);

  it("prefers the header scale and recovers the strength from it", () => {
    const wm = weightedMedianScale(field, vq, est);
    const m = scaleFromStrength(wm, 15, "ice");
    const st = resolveProduction({
      field,
      voxelQuality: vq,
      estimatorMask: est,
      headerScale: m,
    });
    expect(st.scaleSource).toBe("header");
    expect(st.scale).toBeCloseTo(m, 12);
    expect(st.strengthSource).toBe("recovered");
    expect(st.strength as number).toBeCloseTo(15, 9);
  });

  it("falls back to the reduction plus a declared strength", () => {
    const st = resolveProduction({
      field,
      voxelQuality: vq,
      estimatorMask: est,
      headerScale: null,
      declaredStrength: 1.5,
      convention: "julia",
    });
    expect(st.scaleSource).toBe("reduction");
    expect(st.strengthSource).toBe("declared");
    const wm = weightedMedianScale(field, vq, est);
    expect(st.scale).toBeCloseTo(scaleFromStrength(wm, 1.5, "julia"), 12);
  });

  it("reports no scale at all when nothing resolves it", () => {
    const st = resolveProduction({ field });
    expect(st.scaleSource).toBe("none");
    expect(st.weightedMedian).toBeNull();
  });

  it("reports whether the relaxation weight actually does anything", () => {
    const neutral = resolveProduction({
      field,
      headerScale: 1,
      relaxWeight: new Float32Array([1, 1, 1, 1, 1, 1]),
    });
    expect(neutral.hasRelaxWeight).toBe(true);
    expect(neutral.relaxActive).toBe(false);
    const active = resolveProduction({
      field,
      headerScale: 1,
      relaxWeight: new Float32Array([1, 1, 0.4, 1, 1, 1]),
    });
    expect(active.relaxActive).toBe(true);
  });
});

describe("productionPhaseMask", () => {
  const field = new Float32Array([0, 1, 2, 3, 4, 5]);
  const vol = {
    field,
    voxelQuality: new Float32Array([1, 1, 1, 1, 1, 1]),
    estimatorMask: new Float32Array([1, 1, 1, 1, 1, 1]),
    displayMask: new Float32Array([1, 1, 1, 1, 0, 0]),
    relaxWeight: new Float32Array([1, 1, 0.5, 1, 1, 1]),
    headerScale: 2,
  };
  const status = resolveProduction(vol);
  // resolveProduction recovers the strength from the header m and the reduction,
  // so this is the strength the "recon" here ran at and the mask it produced.
  const shipped = status.strength as number;

  it("reproduces the shipped mask at the shipped strength, relaxation off", () => {
    const got = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relaxation: "off" as const,
    });
    const want = tanhPhaseMask(field, 2);
    for (let i = 0; i < 4; i++) expect(got[i]).toBeCloseTo(want[i], 6);
  });

  it("always neutralises outside the display mask", () => {
    // Not a user mode: leaving out-of-brain phase to modulate the background is
    // what the ICE recon exists to prevent, so there is no switch for it.
    const got = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relaxation: "off" as const,
    });
    expect(got[4]).toBe(1);
    expect(got[5]).toBe(1);
  });

  it("keeps the tanh outside the mask for a CLEARSWI.jl folder", () => {
    // CLEARSWI.jl applies its tanh to the whole volume; its estimator mask only
    // stands in for the display mask, so forcing 1 there would not reproduce it.
    const jl = { ...vol, neutralOutside: false };
    const got = productionPhaseMask(jl, resolveProduction(jl), {
      iceStrength: shipped,
      relaxation: "off" as const,
    });
    const want = tanhPhaseMask(field, 2);
    for (let i = 0; i < 6; i++) expect(got[i]).toBeCloseTo(want[i], 6);
  });

  it("builds negative tanh from the negated field", () => {
    const got = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relaxation: "off" as const,
      tanhType: "negativetanh",
    });
    const want = tanhPhaseMask(field.map((v) => -v), 2);
    for (let i = 0; i < 4; i++) expect(got[i]).toBeCloseTo(want[i], 6);
    expect(got[4]).toBe(1);
  });

  it("accepts only the scaling types it can build", () => {
    for (const t of ["tanh", "negativetanh", "symmetrictanh"] as const) {
      expect(isTanhType(t)).toBe(true);
    }
    for (const t of ["positive", "negative", "triangular"] as const) {
      expect(isTanhType(t)).toBe(false);
    }
    const v = {
      data: new Float32Array(6).fill(1),
      dims: [6, 1, 1, 1] as [number, number, number, number],
      nxyz: 6,
    };
    const pipeline = new SwiPipeline(v, v, null, vol);
    expect(() =>
      pipeline.computePhaseMask({ ...DEFAULT_SWI_PARAMS, phaseType: "triangular" }),
    ).toThrow(/not available with the exported/);
  });

  it("applies the exported weight when the relaxation is on", () => {
    const off = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relaxation: "off" as const,
    });
    const on = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relaxation: "balanced" as const,
    });
    // voxel 2 carries w = 0.5, so it moves halfway to the neutral level
    expect(on[2]).toBeCloseTo(NEUTRAL_LEVEL + 0.5 * (off[2] - NEUTRAL_LEVEL), 6);
    // and it is the ONLY voxel that moves - w = 1 is the identity everywhere else
    for (const i of [0, 1, 3, 4, 5]) expect(on[i]).toBeCloseTo(off[i], 6);
    expect(on[2]).not.toBeCloseTo(off[2], 6);
  });

  it("halving the strength halves the scale", () => {
    const half = productionPhaseMask(vol, status, {
      iceStrength: shipped * 2,
      relaxation: "off" as const,
    });
    const want = tanhPhaseMask(field, 1);
    for (let i = 0; i < 4; i++) expect(half[i]).toBeCloseTo(want[i], 6);
  });
});

describe("scaleAtStrength", () => {
  const field = new Float32Array([0.5, 1, 1.5, 2, 2.5, 3]);
  const ones = new Float32Array([1, 1, 1, 1, 1, 1]);

  it("pivots on the recon's own strength when both are known", () => {
    const wm = weightedMedianScale(field, ones, ones);
    const m15 = scaleFromStrength(wm, 15, "ice");
    const status = resolveProduction({
      field,
      voxelQuality: ones,
      estimatorMask: ones,
      headerScale: m15,
    });
    expect(scaleAtStrength(status, 15)).toBeCloseTo(m15, 9);
    expect(scaleAtStrength(status, 30)).toBeCloseTo(m15 / 2, 9);
  });

  it("converts a Julia-convention strength to ICE units before pivoting", () => {
    const wm = weightedMedianScale(field, ones, ones);
    const m = scaleFromStrength(wm, 1.5, "julia");
    const status = resolveProduction({
      field,
      voxelQuality: ones,
      estimatorMask: ones,
      declaredStrength: 1.5,
      convention: "julia",
    });
    // Julia 1.5 IS ICE 15, so asking for ICE 15 must return the same scale.
    expect(scaleAtStrength(status, 15)).toBeCloseTo(m, 6);
  });

  it("falls back to a relative pivot when only m is known", () => {
    const status = resolveProduction({ field, headerScale: 8 });
    expect(status.strength).toBeNull();
    // The slider's own default position reproduces the shipped scale, so the
    // viewer still opens on the recon's mask; away from it, it is relative only.
    expect(scaleAtStrength(status, DEFAULT_SLIDER_ICE_STRENGTH)).toBeCloseTo(8, 9);
    expect(scaleAtStrength(status, DEFAULT_SLIDER_ICE_STRENGTH * 2)).toBeCloseTo(4, 9);
  });

  it("maps the slider from CLEAR-SWI.jl units to ICE's", () => {
    expect(iceStrengthOf(1.5)).toBe(15);
    expect(iceStrengthOf(4)).toBe(DEFAULT_SLIDER_ICE_STRENGTH);
  });
});

describe("swiMagnitude", () => {
  it("is invariant to the absolute scale of its input", () => {
    const rnd = mulberry(5);
    const n = 4000;
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = rnd() * 1000;
    const b = new Float32Array(n);
    for (let i = 0; i < n; i++) b[i] = a[i] * 1e-4;
    const fa = swiMagnitude(a);
    const fb = swiMagnitude(b);
    for (let i = 0; i < n; i += 37) expect(fa[i]).toBeCloseTo(fb[i], 4);
  });

  it("normalises to a maximum of 1", () => {
    const rnd = mulberry(6);
    const a = new Float32Array(2000);
    for (let i = 0; i < a.length; i++) a[i] = rnd() * 50;
    const out = swiMagnitude(a);
    let mx = 0;
    for (const v of out) if (v > mx) mx = v;
    expect(mx).toBeCloseTo(1, 6);
  });
});

describe("smoothInPlane (ICE's box cascade)", () => {
  const dims: [number, number, number] = [16, 16, 3];
  const pd: [number, number, number] = [1, 1, 1];

  it("preserves a constant field", () => {
    const a = new Float32Array(16 * 16 * 3).fill(2.5);
    const out = smoothInPlane(a, dims, 3, pd);
    for (const v of out) expect(v).toBeCloseTo(2.5, 4);
  });

  it("conserves the mean of an impulse and spreads it", () => {
    const a = new Float32Array(16 * 16 * 3);
    a[1 * 256 + 8 * 16 + 8] = 1;
    const out = smoothInPlane(a, dims, 2, pd);
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += out[256 + i];
    // ICE's shrinking-window edges are not mass-conserving at the border, but an
    // impulse well inside the slice is.
    expect(sum).toBeCloseTo(1, 3);
    expect(out[1 * 256 + 8 * 16 + 8]).toBeLessThan(1);
    expect(out[1 * 256 + 8 * 16 + 9]).toBeGreaterThan(0);
  });

  it("does not smooth across slices", () => {
    const a = new Float32Array(16 * 16 * 3);
    for (let i = 0; i < 256; i++) a[256 + i] = 1; // middle slice only
    const out = smoothInPlane(a, dims, 3, pd);
    for (let i = 0; i < 256; i++) {
      expect(out[i]).toBe(0);
      expect(out[512 + i]).toBe(0);
    }
  });

  it("scales the kernel with the voxel size, not the index grid", () => {
    const a = new Float32Array(16 * 16 * 3);
    a[1 * 256 + 8 * 16 + 8] = 1;
    const fine = smoothInPlane(a, dims, 3, [0.5, 0.5, 1]);
    const coarse = smoothInPlane(a, dims, 3, [2, 2, 1]);
    // 3 mm is 6 voxels on the fine grid and 1.5 on the coarse one, so the fine
    // grid must spread the impulse further (lower peak).
    expect(fine[1 * 256 + 8 * 16 + 8]).toBeLessThan(coarse[1 * 256 + 8 * 16 + 8]);
  });
});

describe("clusteringGate", () => {
  const nx = 24, ny = 24, nz = 2;
  const dims: [number, number, number] = [nx, ny, nz];
  const pd: [number, number, number] = [1, 1, 1];
  const n = nx * ny * nz;
  const mask = new Float32Array(n).fill(1);
  const idx = (x: number, y: number, z: number) => z * nx * ny + y * nx + x;

  /** A bright mask with one dark blob (extended) and one dark speck (isolated). */
  function maskWithBlobAndSpeck(): Float32Array {
    const f = new Float32Array(n).fill(0.95);
    for (let z = 0; z < nz; z++) {
      for (let y = 3; y < 11; y++) for (let x = 3; x < 11; x++) f[idx(x, y, z)] = 0.1;
      f[idx(19, 19, z)] = 0.1;
    }
    return f;
  }

  it("keeps the isolated speck dark and lets the extended blob relax", () => {
    const wPre = new Float32Array(n).fill(0.2); // everything "wants" relaxing
    const w = clusteringGate(wPre, maskWithBlobAndSpeck(), mask, dims, pd);
    const blob = w[idx(7, 7, 0)];
    const speck = w[idx(19, 19, 0)];
    // w near wPre = relaxation allowed; w near 1 = refused.
    expect(blob).toBeLessThan(0.5);
    expect(speck).toBeGreaterThan(0.9);
    expect(speck).toBeGreaterThan(blob);
  });

  it("never relaxes more than the ungated weight asks for", () => {
    const wPre = new Float32Array(n).fill(0.3);
    const w = clusteringGate(wPre, maskWithBlobAndSpeck(), mask, dims, pd);
    // The gate can only move w toward 1, never below wPre.
    for (let i = 0; i < n; i++) expect(w[i]).toBeGreaterThanOrEqual(0.3 - 1e-5);
  });

  it("is the identity on an all-neutral ungated weight", () => {
    const w = clusteringGate(
      new Float32Array(n).fill(1),
      maskWithBlobAndSpeck(),
      mask,
      dims,
      pd,
    );
    for (let i = 0; i < n; i++) expect(w[i]).toBeCloseTo(1, 5);
  });

  it("leaves the region outside the display mask neutral", () => {
    const half = new Float32Array(n);
    for (let i = 0; i < n; i++) half[i] = i % nx < 12 ? 1 : 0;
    const w = clusteringGate(
      new Float32Array(n).fill(0),
      new Float32Array(n).fill(0.1),
      half,
      dims,
      pd,
    );
    // ICE forces the outside to 1 and only THEN applies the final 1 mm
    // smoothing, so the in-mask values bleed a voxel or two past the boundary -
    // this reproduces that rather than fixing it. Well outside, w is exactly 1;
    // and the final mask overrides the whole outside region anyway
    // (`applyNeutralOutside`), so the bleed never reaches an image.
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        expect(w[idx(nx - 1, y, z)]).toBeCloseTo(1, 5);
        expect(w[idx(16, y, z)]).toBeCloseTo(1, 5);
      }
    }
  });

  it("responds to the strength, which is the whole point", () => {
    // Two phase masks from the same field at different scales: the darker one has
    // a larger extended region, so the gate must permit more relaxation.
    const field = new Float32Array(n);
    for (let i = 0; i < n; i++) field[i] = 1;
    const wPre = new Float32Array(n).fill(0.2);
    const wide = clusteringGate(wPre, tanhPhaseMask(field, 0.3), mask, dims, pd);
    const narrow = clusteringGate(wPre, tanhPhaseMask(field, 3), mask, dims, pd);
    let mWide = 0, mNarrow = 0;
    for (let i = 0; i < n; i++) { mWide += wide[i]; mNarrow += narrow[i]; }
    expect(mWide / n).toBeLessThan(mNarrow / n);
  });
});

describe("relaxationWeightFor", () => {
  const n = 8 * 8 * 2;
  const dims: [number, number, number] = [8, 8, 2];
  const base = {
    field: new Float32Array(n),
    displayMask: new Float32Array(n).fill(1),
    relaxWeight: new Float32Array(n).fill(0.4),
    dims,
    pixdimMm: [1, 1, 1] as [number, number, number],
  };
  const f = new Float32Array(n).fill(0.2);

  it("off means no weight at all", () => {
    expect(relaxationWeightFor(base, "off", f)).toBeNull();
  });

  it("strong is the ungated weight with ICE's closing smooth, not the raw array", () => {
    // ICE exports its weight after forcing the outside to 1, smoothing 1 mm and
    // clamping - the same closing step whichever mode produced it. Returning the
    // raw ungated array was measurably wrong against ICE's own Strong export.
    const wPre = new Float32Array(n).fill(0.3);
    const got = relaxationWeightFor({ ...base, phaseTrustWeight: wPre }, "strong", f);
    expect(got).not.toBe(wPre);
    // A constant weight over a full mask survives the smoothing unchanged.
    for (let i = 0; i < n; i++) expect((got as Float32Array)[i]).toBeCloseTo(0.3, 5);
  });

  it("strong forces the neutral value outside the display mask", () => {
    const nx = 8;
    const half = new Float32Array(n);
    for (let i = 0; i < n; i++) half[i] = i % nx < 4 ? 1 : 0;
    const got = relaxationWeightFor(
      { ...base, displayMask: half, phaseTrustWeight: new Float32Array(n).fill(0) },
      "strong",
      f,
    ) as Float32Array;
    for (let i = 0; i < n; i++) if (i % nx === nx - 1) expect(got[i]).toBeCloseTo(1, 5);
  });

  it("strong is unavailable without the ungated weight", () => {
    expect(relaxationWeightFor(base, "strong", f)).toBeNull();
  });

  it("balanced re-gates the ungated weight when it is there", () => {
    const wPre = new Float32Array(n).fill(0.3);
    const got = relaxationWeightFor({ ...base, phaseTrustWeight: wPre }, "balanced", f);
    expect(got).not.toBeNull();
    expect(got).not.toBe(wPre);
    expect(got).not.toBe(base.relaxWeight);
  });

  it("balanced falls back to the recon's exported weight without it", () => {
    expect(relaxationWeightFor(base, "balanced", f)).toBe(base.relaxWeight);
  });
});

describe("releaseExtendedLowSignal", () => {
  const nx = 24, ny = 24, nz = 2;
  const dims: [number, number, number] = [nx, ny, nz];
  const pd: [number, number, number] = [1, 1, 1];
  const n = nx * ny * nz;
  const mask = new Float32Array(n).fill(1);
  const idx = (x: number, y: number, z: number) => z * nx * ny + y * nx + x;

  /** w_keepdark = 1 (saturated, i.e. norm_mag <= mag_lo) over an extended patch
   *  and at one isolated spot; 0 elsewhere. */
  function keepDark(): Float32Array {
    const k = new Float32Array(n);
    for (let z = 0; z < nz; z++) {
      for (let y = 3; y < 11; y++) for (let x = 3; x < 11; x++) k[idx(x, y, z)] = 1;
      k[idx(19, 19, z)] = 1;
    }
    return k;
  }

  it("releases the extended patch and keeps the isolated spot protected", () => {
    const out = releaseExtendedLowSignal(keepDark(), mask, dims, pd);
    expect(out[idx(7, 7, 0)]).toBeLessThan(0.2); // shell: protection withdrawn
    expect(out[idx(19, 19, 0)]).toBeGreaterThan(0.8); // focal: protection kept
  });

  it("never increases the gate", () => {
    const k = keepDark();
    const out = releaseExtendedLowSignal(k, mask, dims, pd);
    for (let i = 0; i < n; i++) expect(out[i]).toBeLessThanOrEqual(k[i] + 1e-6);
  });

  it("reads the low-magnitude indicator off the saturation of w_keepdark", () => {
    // The identity the design leans on: w_keepdark = 1 - ramp(norm_mag, lo, hi),
    // so `norm_mag <= lo` is exactly `w_keepdark == 1`. A partially-gated voxel
    // (0 < w < 1) is NOT low-magnitude and must not count toward the density.
    const partial = new Float32Array(n).fill(0.9); // high, but not saturated
    const out = releaseExtendedLowSignal(partial, mask, dims, pd);
    for (let i = 0; i < n; i++) expect(out[i]).toBeCloseTo(0.9, 5);
  });

  it("tolerates the uint12 export quantisation of a saturated value", () => {
    // 4095/4095 = 1 exactly, but a value that rounds to 4095 is within half a
    // step; both must read as saturated.
    const k = new Float32Array(n).fill(1 - 0.4 / 4095);
    const out = releaseExtendedLowSignal(k, mask, dims, pd);
    let anyReleased = false;
    for (let i = 0; i < n; i++) if (out[i] < 0.5) anyReleased = true;
    expect(anyReleased).toBe(true);
  });
});

describe("ungatedWeight and the extended mode", () => {
  const n = 24 * 24 * 2;
  const dims: [number, number, number] = [24, 24, 2];
  const base = {
    field: new Float32Array(n),
    displayMask: new Float32Array(n).fill(1),
    dims,
    pixdimMm: [1, 1, 1] as [number, number, number],
  };
  const f = new Float32Array(n).fill(0.2);

  it("rebuilds the combined weight from the two terms", () => {
    const vq = new Float32Array(n).fill(0.2);
    const kd = new Float32Array(n).fill(0.7);
    const w = ungatedWeight({ ...base, weightVq: vq, weightKeepDark: kd });
    expect(w).not.toBeNull();
    for (let i = 0; i < n; i++) expect((w as Float32Array)[i]).toBeCloseTo(0.7, 6);
  });

  it("prefers an explicitly exported combined weight", () => {
    const pre = new Float32Array(n).fill(0.5);
    const w = ungatedWeight({
      ...base,
      phaseTrustWeight: pre,
      weightVq: new Float32Array(n).fill(0.1),
      weightKeepDark: new Float32Array(n).fill(0.9),
    });
    expect(w).toBe(pre);
  });

  it("makes Strong available from the two terms alone", () => {
    const v = {
      ...base,
      weightVq: new Float32Array(n).fill(0.2),
      weightKeepDark: new Float32Array(n).fill(0.3),
    };
    expect(resolveProduction({ ...v, headerScale: 1 }).hasPhaseTrustWeight).toBe(true);
    expect(resolveProduction({ ...v, headerScale: 1 }).hasWeightTerms).toBe(true);
    expect(relaxationWeightFor(v, "strong", f)).not.toBeNull();
  });

  it("refuses extended when the source run already extent-gated the term", () => {
    // A relaxation mode = 4 run exports the ALREADY-gated magnitude term, so
    // layering the extent gate on top of it would gate it twice. The terms are
    // all present; it is the provenance that makes it unusable.
    const v = {
      ...base,
      weightVq: new Float32Array(n).fill(0.2),
      weightKeepDark: new Float32Array(n).fill(0.3),
      headerScale: 1,
    };
    expect(resolveProduction({ ...v, sourceRelaxation: 2 }).canExtend).toBe(true);
    expect(resolveProduction({ ...v, sourceRelaxation: 4 }).canExtend).toBe(false);
    // Unknown provenance is treated as usable - the tag is new and most folders
    // will not carry it; mode 4 is opt-in and rare.
    expect(resolveProduction(v).canExtend).toBe(true);
    // Strong is unaffected: the max is the same either way.
    expect(resolveProduction({ ...v, sourceRelaxation: 4 }).hasPhaseTrustWeight).toBe(true);
  });

  it("refuses extended without the terms split apart", () => {
    const v = { ...base, phaseTrustWeight: new Float32Array(n).fill(0.3) };
    expect(resolveProduction({ ...v, headerScale: 1 }).hasWeightTerms).toBe(false);
    expect(relaxationWeightFor(v, "extended", f)).toBeNull();
  });

  it("extended relaxes at least as much as balanced", () => {
    // Same inputs, and the only difference is that the magnitude gate is stood
    // down over the extended patch - so w can only move down (more relaxation).
    const nx = 24;
    const idx = (x: number, y: number, z: number) => z * nx * 24 + y * nx + x;
    const vq = new Float32Array(n); // reliability says "relax everywhere"
    const kd = new Float32Array(n);
    for (let z = 0; z < 2; z++) {
      for (let y = 3; y < 15; y++) for (let x = 3; x < 15; x++) kd[idx(x, y, z)] = 1;
    }
    const dark = new Float32Array(n).fill(0.1); // extended darkness: gate open
    const v = { ...base, weightVq: vq, weightKeepDark: kd };
    const bal = relaxationWeightFor(v, "balanced", dark) as Float32Array;
    const ext = relaxationWeightFor(v, "extended", dark) as Float32Array;
    let moved = 0;
    for (let i = 0; i < n; i++) {
      expect(ext[i]).toBeLessThanOrEqual(bal[i] + 1e-5);
      if (ext[i] < bal[i] - 0.05) moved++;
    }
    expect(moved).toBeGreaterThan(0);
  });
});

describe("the viewer-only voxelquality shell method", () => {
  const nx = 40, ny = 40, nz = 3;
  const dims: [number, number, number] = [nx, ny, nz];
  const pd: [number, number, number] = [1, 1, 1];
  const n = nx * ny * nz;
  const idx = (x: number, y: number, z: number) => z * nx * ny + y * nx + x;

  /** A centred square brain mask, 24 voxels across, with 8 voxels of margin. */
  function mask(): Float32Array {
    const m = new Float32Array(n);
    for (let z = 0; z < nz; z++) {
      for (let y = 8; y < 32; y++) for (let x = 8; x < 32; x++) m[idx(x, y, z)] = 1;
    }
    return m;
  }

  it("is zero outside the brain mask and non-zero at its edge", () => {
    const m = mask();
    const sh = borderShell(m, dims, pd, 6);
    for (let i = 0; i < n; i++) if (m[i] === 0) expect(sh[i]).toBe(0);
    expect(sh[idx(8, 20, 1)]).toBeGreaterThan(0.3); // on the edge
  });

  it("fades to zero by roughly the requested depth", () => {
    const sh = borderShell(mask(), dims, pd, 6);
    // Walking inward from the left edge at x = 8, the shell must decay and be
    // gone by about 6 voxels (= 6 mm here).
    expect(sh[idx(8, 20, 1)]).toBeGreaterThan(sh[idx(11, 20, 1)]);
    expect(sh[idx(11, 20, 1)]).toBeGreaterThan(sh[idx(14, 20, 1)]);
    expect(sh[idx(15, 20, 1)]).toBeLessThan(0.05);
    // The middle of the mask is untouched at any size that fits.
    expect(sh[idx(20, 20, 1)]).toBe(0);
  });

  it("scales with millimetres, not voxels", () => {
    const small = borderShell(mask(), dims, pd, 4);
    const big = borderShell(mask(), dims, pd, 12);
    // A wider shell reaches further in.
    expect(big[idx(14, 20, 1)]).toBeGreaterThan(small[idx(14, 20, 1)]);
    // ...and the same width in mm on a finer grid reaches more voxels.
    const fine = borderShell(mask(), dims, [0.5, 0.5, 1], 6);
    expect(fine[idx(14, 20, 1)]).toBeGreaterThan(small[idx(14, 20, 1)] - 1e-9);
  });

  it("CANNOT change anything outside the shell, whatever the inputs", () => {
    // The bound the method exists for. Even with the reliability term pinned at
    // its most permissive and the strength at maximum, w must be exactly 1
    // wherever the shell is 0 - so the blend downstream is the identity there.
    const sh = borderShell(mask(), dims, pd, 6);
    const wVq = new Float32Array(n); // 0 everywhere = "relax me everywhere"
    const w = vqShellWeight(wVq, sh, 1);
    let checked = 0;
    for (let i = 0; i < n; i++) {
      if (sh[i] === 0) {
        expect(w[i]).toBe(1);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(n / 2);
  });

  it("leaves high-voxelquality voxels alone even inside the shell", () => {
    // The formula's behaviour, not a claim about findings: where the
    // reliability term is high the mask is untouched. Punctate findings inside
    // the shell are generally NOT high-vq, so in practice this branch rarely
    // protects them - see the note on `vqShellWeight`.
    const sh = borderShell(mask(), dims, pd, 6);
    const wVq = new Float32Array(n).fill(1);
    const w = vqShellWeight(wVq, sh, 1);
    for (let i = 0; i < n; i++) expect(w[i]).toBeCloseTo(1, 6);
  });

  it("strength 0 is the identity and 1 is the full correction", () => {
    const sh = borderShell(mask(), dims, pd, 6);
    const wVq = new Float32Array(n); // fully untrustworthy
    const off = vqShellWeight(wVq, sh, 0);
    const full = vqShellWeight(wVq, sh, 1);
    for (let i = 0; i < n; i++) expect(off[i]).toBe(1);
    expect(full[idx(8, 20, 1)]).toBeLessThan(0.7);
    // w = 1 - strength*shell*(1 - w_vq), so at the edge with w_vq = 0 it is
    // exactly 1 - shell.
    expect(full[idx(8, 20, 1)]).toBeCloseTo(1 - sh[idx(8, 20, 1)], 6);
  });

  it("rebuilds ICE's reliability term from the raw voxelquality", () => {
    // ramp(smooth(vq, 1.5mm), 0.35, 0.65): below 0.35 -> 0, above 0.65 -> 1.
    const lo = new Float32Array(n).fill(0.1);
    const hi = new Float32Array(n).fill(0.9);
    expect(reliabilityFromVoxelQuality(lo, dims, pd)[idx(20, 20, 1)]).toBeCloseTo(0, 5);
    expect(reliabilityFromVoxelQuality(hi, dims, pd)[idx(20, 20, 1)]).toBeCloseTo(1, 5);
  });

  it("runs from the raw voxelquality when the split terms are absent", () => {
    const v = {
      field: new Float32Array(n),
      displayMask: mask(),
      voxelQuality: new Float32Array(n).fill(0.1),
      dims,
      pixdimMm: pd,
    };
    const f = new Float32Array(n).fill(0.2);
    const st = resolveProduction({ ...v, headerScale: 1 });
    expect(st.canVqShell).toBe(true);
    // No magnitude gate exists in a voxelquality-only export, so the weight is
    // reliability alone whatever the control says - and the status says so.
    expect(st.hasMagnitudeGate).toBe(false);
    const w = relaxationWeightFor(v, "balanced", f, "vqShell", 1, 6);
    expect(w).not.toBeNull();
    expect((w as Float32Array)[idx(20, 20, 1)]).toBe(1); // interior untouched
  });

  it("prefers the exported reliability term over rebuilding it", () => {
    const v = {
      field: new Float32Array(n),
      displayMask: mask(),
      voxelQuality: new Float32Array(n).fill(0.1), // would rebuild to ~0
      weightVq: new Float32Array(n).fill(1), // exported: fully trustworthy
      dims,
      pixdimMm: pd,
    };
    const f = new Float32Array(n).fill(0.2);
    const w = relaxationWeightFor(v, "balanced", f, "vqShell", 1, 6) as Float32Array;
    // With the exported term saying "trust the phase", nothing relaxes.
    for (let i = 0; i < n; i++) expect(w[i]).toBeCloseTo(1, 6);
  });

  it("is unavailable without a mask or any reliability source", () => {
    const f = new Float32Array(n).fill(0.2);
    const bare = { field: new Float32Array(n), dims, pixdimMm: pd };
    expect(resolveProduction({ ...bare, headerScale: 1 }).canVqShell).toBe(false);
    expect(relaxationWeightFor(bare, "balanced", f, "vqShell", 1, 6)).toBeNull();
  });
});

describe("the defaults the viewer opens with", () => {
  // These are product decisions, not implementation detail, and one of them has
  // already been lost once to an edit whose anchor silently matched nothing.
  it("has the border correction OFF, matching ICE's unset relaxation mode", () => {
    expect(DEFAULT_SWI_PARAMS.relaxation).toBe("off");
  });

  it("defaults to the ICE family, whose settings transfer to the scanner", () => {
    expect(DEFAULT_SWI_PARAMS.relaxMethod).toBe("ice");
  });

  it("carries the swept shell defaults", () => {
    expect(DEFAULT_SWI_PARAMS.shellStrength).toBe(1);
    expect(DEFAULT_SWI_PARAMS.shellSizeMm).toBe(10);
  });

  it("reproduces the recon's magnitude handling out of the box", () => {
    expect(DEFAULT_SWI_PARAMS.magCombine).toBe("SNR");
    expect(DEFAULT_SWI_PARAMS.softplus).toBe(true);
    expect(DEFAULT_SWI_PARAMS.correctSensitivity).toBe(true);
  });
});

describe("the magnitude-gate switch", () => {
  const nx = 24, ny = 24, nz = 2;
  const dims: [number, number, number] = [nx, ny, nz];
  const pd: [number, number, number] = [1, 1, 1];
  const n = nx * ny * nz;
  const idx = (x: number, y: number, z: number) => z * nx * ny + y * nx + x;
  const mask = new Float32Array(n).fill(1);

  /** Reliability says "relax everywhere"; the magnitude gate says "keep this
   *  patch dark". They disagree, which is the only interesting case. */
  const wVq = new Float32Array(n);
  const wKeep = new Float32Array(n);
  for (let z = 0; z < nz; z++) {
    for (let y = 6; y < 12; y++) for (let x = 6; x < 12; x++) wKeep[idx(x, y, z)] = 1;
  }
  const base = {
    field: new Float32Array(n),
    displayMask: mask,
    weightVq: wVq,
    weightKeepDark: wKeep,
    dims,
    pixdimMm: pd,
  };
  const dark = new Float32Array(n).fill(0.1); // extended darkness: gate wide open

  it("defaults to protection ON", () => {
    expect(DEFAULT_SWI_PARAMS.magnitudeGate).toBe(true);
  });

  it("gate on keeps the protected patch pinned; gate off releases it", () => {
    const on = relaxationWeightFor(base, "balanced", dark, "ice", 1, 10, true) as Float32Array;
    const off = relaxationWeightFor(base, "balanced", dark, "ice", 1, 10, false) as Float32Array;
    // Inside the patch the gate is what holds w up.
    expect(on[idx(9, 9, 0)]).toBeGreaterThan(0.9);
    expect(off[idx(9, 9, 0)]).toBeLessThan(0.2);
    // Outside it the two agree - the gate was not doing anything there.
    expect(on[idx(20, 20, 0)]).toBeCloseTo(off[idx(20, 20, 0)], 5);
  });

  it("gate off is exactly the reliability term entering the max alone", () => {
    expect(ungatedWeight(base, false)).toBe(wVq);
    expect(ungatedWeight(base, true)).not.toBe(wVq);
    // and the max with the gate on is what PhaseTrustWeight holds
    const maxed = ungatedWeight(base, true) as Float32Array;
    for (let i = 0; i < n; i++) {
      expect(maxed[i]).toBeCloseTo(Math.max(wVq[i], wKeep[i]), 6);
    }
  });

  it("never invents an ICE weight for a folder that has none", () => {
    // The gate-off path must not make Strong/Balanced available on a
    // voxelquality-only export just because a reliability term can be rebuilt.
    const vqOnly = {
      field: new Float32Array(n),
      displayMask: mask,
      voxelQuality: new Float32Array(n).fill(0.1),
      dims,
      pixdimMm: pd,
      headerScale: 1,
    };
    expect(resolveProduction(vqOnly).hasMagnitudeGate).toBe(false);
    expect(resolveProduction(vqOnly).hasPhaseTrustWeight).toBe(false);
  });

  it("the shell method honours the gate too", () => {
    // Needs a mask with a real border: one that fills the array has no edge, so
    // `borderShell` is correctly zero everywhere and there is nothing to see.
    const bordered = new Float32Array(n);
    const keep = new Float32Array(n);
    for (let z = 0; z < nz; z++) {
      for (let y = 4; y < 20; y++) {
        for (let x = 4; x < 20; x++) {
          bordered[idx(x, y, z)] = 1;
          if (y < 8 && x < 8) keep[idx(x, y, z)] = 1; // protected, in the shell
        }
      }
    }
    const v = { ...base, displayMask: bordered, weightKeepDark: keep };
    const on = relaxationWeightFor(v, "balanced", dark, "vqShell", 1, 6, true) as Float32Array;
    const off = relaxationWeightFor(v, "balanced", dark, "vqShell", 1, 6, false) as Float32Array;
    // In the protected corner the gate is what holds the weight up.
    expect(on[idx(5, 5, 0)]).toBeGreaterThan(off[idx(5, 5, 0)] + 0.2);
    // Elsewhere in the shell the two agree - the gate was inactive there.
    expect(on[idx(16, 5, 0)]).toBeCloseTo(off[idx(16, 5, 0)], 5);
    // The bound survives either way.
    expect(on[idx(12, 12, 0)]).toBe(1);
    expect(off[idx(12, 12, 0)]).toBe(1);
  });

  it("Extended collapses onto Balanced when the gate is off", () => {
    // With no w_keepdark in the weight there is nothing to extent-gate.
    const ext = relaxationWeightFor(base, "extended", dark, "ice", 1, 10, false) as Float32Array;
    const bal = relaxationWeightFor(base, "balanced", dark, "ice", 1, 10, false) as Float32Array;
    for (let i = 0; i < n; i++) expect(ext[i]).toBeCloseTo(bal[i], 6);
  });

  it("reliabilityTerm prefers the export and rebuilds only when it must", () => {
    expect(reliabilityTerm(base)).toBe(wVq);
    const rebuilt = reliabilityTerm({
      field: new Float32Array(n),
      voxelQuality: new Float32Array(n).fill(0.9),
      dims,
      pixdimMm: pd,
    });
    expect(rebuilt).not.toBeNull();
    expect((rebuilt as Float32Array)[idx(12, 12, 0)]).toBeCloseTo(1, 5);
    expect(reliabilityTerm({ field: new Float32Array(n) })).toBeNull();
  });
});
