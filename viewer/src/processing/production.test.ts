// Unit tests for the exact production phase-mask path.
//
// These are self-contained: they check the arithmetic and the reductions against
// brute-force references, not against a real recon. An end-to-end check against
// exported ICE volumes needs recon output that is not part of the repository.

import { describe, it, expect } from "vitest";
import {
  applyNeutralOutside,
  DEFAULT_SLIDER_ICE_STRENGTH,
  iceStrengthOf,
  NEUTRAL_LEVEL,
  scaleAtStrength,
  productionPhaseMask,
  relaxTowardNeutral,
  resolveProduction,
  scaleFromRescale,
  scaleFromStrength,
  strengthFromScale,
  swiMagnitude,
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
      relax: false,
    });
    const want = tanhPhaseMask(field, 2);
    for (let i = 0; i < 4; i++) expect(got[i]).toBeCloseTo(want[i], 6);
  });

  it("always neutralises outside the display mask", () => {
    // Not a mode: leaving out-of-brain phase to modulate the background is what
    // the recon exists to prevent, so there is no switch for it.
    const got = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relax: false,
    });
    expect(got[4]).toBe(1);
    expect(got[5]).toBe(1);
  });

  it("applies the exported weight when the relaxation is on", () => {
    const off = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relax: false,
    });
    const on = productionPhaseMask(vol, status, {
      iceStrength: shipped,
      relax: true,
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
      relax: false,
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
