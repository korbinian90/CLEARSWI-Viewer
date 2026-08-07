import { describe, it, expect } from "vitest";
import {
  combineEchoes,
  minIP,
  phaseMask,
  phaseToRadians,
  selectPhase,
  sensitivityFactor,
  sensitivityFactorFromField,
  signalMask,
  softplusScale,
  SwiPipeline,
  type SwiParams,
  type Volume4D,
} from "./swi";
import { pearson } from "../testing/fixtures";

/** Pack per-echo 3D arrays into the 4D layout the pipeline expects. */
function vol4d(echoes: number[][], nxyz = echoes[0].length): Volume4D {
  const data = new Float32Array(nxyz * echoes.length);
  echoes.forEach((e, i) => data.set(e, i * nxyz));
  return { data, dims: [nxyz, 1, 1, echoes.length], nxyz };
}

const arr = (...v: number[]) => Float32Array.from(v);

describe("combineEchoes", () => {
  const mag = vol4d([
    [3, 0, 1],
    [4, 0, 1],
  ]);

  it("SNR combines as root-sum-of-squares", () => {
    const out = combineEchoes(mag, "SNR", 0);
    expect(out[0]).toBeCloseTo(5, 5); // sqrt(3^2 + 4^2)
    expect(out[1]).toBe(0);
    expect(out[2]).toBeCloseTo(Math.SQRT2, 6);
  });

  it("average divides by the echo count", () => {
    expect([...combineEchoes(mag, "average", 0)]).toEqual([3.5, 0, 1]);
  });

  it("last takes the final echo", () => {
    expect([...combineEchoes(mag, "last", 0)]).toEqual([4, 0, 1]);
  });

  it("echo takes the requested index and clamps out-of-range", () => {
    expect([...combineEchoes(mag, "echo", 0)]).toEqual([3, 0, 1]);
    expect([...combineEchoes(mag, "echo", 1)]).toEqual([4, 0, 1]);
    expect([...combineEchoes(mag, "echo", 99)]).toEqual([4, 0, 1]);
    expect([...combineEchoes(mag, "echo", -5)]).toEqual([3, 0, 1]);
  });

  it("applies the sensitivity factor per echo", () => {
    const f = arr(2, 1, 1);
    const snr = combineEchoes(mag, "SNR", 0, f);
    expect(snr[0]).toBeCloseTo(10, 5);
    expect(snr[1]).toBe(0);
    expect(snr[2]).toBeCloseTo(Math.SQRT2, 6);
    expect([...combineEchoes(mag, "last", 0, f)]).toEqual([8, 0, 1]);
  });

  it("correcting per echo equals correcting after RSS (degree-1 homogeneity)", () => {
    // This equivalence is why the correction can live inside the echo loop.
    const f = arr(2.5, 3, 0.4);
    const perEcho = combineEchoes(mag, "SNR", 0, f);
    const afterwards = combineEchoes(mag, "SNR", 0);
    for (let i = 0; i < perEcho.length; i++) {
      expect(perEcho[i]).toBeCloseTo(afterwards[i] * f[i], 5);
    }
  });

  it("handles a 3D (single-echo) volume", () => {
    const single = vol4d([[2, 4]]);
    expect([...combineEchoes(single, "SNR", 0)]).toEqual([2, 4]);
    expect([...combineEchoes(single, "average", 0)]).toEqual([2, 4]);
  });
});

describe("sensitivityFactor", () => {
  it("normalises the in-signal median to 1", () => {
    // A constant ratio is a pure global scale and must normalise away entirely.
    const echoCombined = arr(100, 200, 300, 400);
    const corrected = Float32Array.from(echoCombined, (v) => v * 3000);
    const f = sensitivityFactor(echoCombined, corrected);
    for (const v of f) expect(v).toBeCloseTo(1, 5);
  });

  it("keeps the shape of a varying field while removing its global scale", () => {
    const echoCombined = arr(100, 100, 100, 100, 100);
    const shape = [0.5, 0.8, 1.0, 1.25, 2.0];
    const corrected = Float32Array.from(shape, (s) => 100 * s * 3000);
    const f = sensitivityFactor(echoCombined, corrected);
    // Median of `shape` is 1.0, so the normalised factor is `shape` itself.
    expect(pearson(f, shape)).toBeCloseTo(1, 6);
    expect(f[2]).toBeCloseTo(1, 5);
  });

  it("assigns a neutral 1 below the signal floor", () => {
    // Voxel 0 is far below 1e-3 of the 99th percentile, so no correction.
    const echoCombined = arr(0, 1000, 1000, 1000);
    const corrected = arr(12345, 2000, 2000, 2000);
    expect(sensitivityFactor(echoCombined, corrected)[0]).toBe(1);
  });

  it("bounds a divergent ratio instead of emitting an infinity", () => {
    // A large numerator just above the signal floor used to produce a huge or
    // infinite factor that propagated through the RSS into the SWI.
    const echoCombined = arr(1000, 1000, 1000, 1000, 1);
    const corrected = arr(1000, 1000, 1000, 1000, 1e9);
    const f = sensitivityFactor(echoCombined, corrected);
    for (const v of f) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeLessThanOrEqual(32);
      expect(v).toBeGreaterThanOrEqual(1 / 32);
    }
  });

  it("never returns NaN, even when both inputs are zero", () => {
    const f = sensitivityFactor(arr(0, 0, 0), arr(0, 0, 0));
    for (const v of f) expect(Number.isFinite(v)).toBe(true);
  });

  it("truncates to the shorter of the two inputs", () => {
    expect(sensitivityFactor(arr(1, 2, 3), arr(1, 2)).length).toBe(2);
  });
});

describe("sensitivityFactorFromField", () => {
  it("normalises a constant field to 1", () => {
    const f = sensitivityFactorFromField(arr(700, 700, 700, 700));
    for (const v of f) expect(v).toBeCloseTo(1, 5);
  });

  it("inverts the field, up to the global scale", () => {
    // Median of the field is 1.0, so the normalised factor is exactly 1/b.
    const field = arr(0.5, 0.8, 1.0, 1.25, 2.0);
    const f = sensitivityFactorFromField(field);
    expect(pearson(f, [2, 1.25, 1, 0.8, 0.5])).toBeCloseTo(1, 6);
    expect(f[2]).toBeCloseTo(1, 5);
    expect(f[0]).toBeCloseTo(2, 5);
  });

  it("agrees with the ratio recovery when both are valid", () => {
    // Same field, reached the two ways: directly, and as corrected/echoCombined
    // where the recon divided that field out. They must give the same factor.
    const field = arr(0.5, 0.8, 1.0, 1.25, 2.0);
    const echoCombined = arr(1000, 1000, 1000, 1000, 1000);
    const corrected = Float32Array.from(field, (b, i) => echoCombined[i] / b);
    const a = sensitivityFactorFromField(field);
    const b = sensitivityFactor(echoCombined, corrected);
    for (let i = 0; i < a.length; i++) expect(a[i]).toBeCloseTo(b[i], 5);
  });

  it("assigns a neutral 1 below the signal floor", () => {
    // Voxel 0 is far below 1e-3 of the 99th percentile: no correction, not a
    // division blow-up.
    const f = sensitivityFactorFromField(arr(0, 1000, 1000, 1000));
    expect(f[0]).toBe(1);
  });

  it("never returns NaN or an infinity, even on an all-zero field", () => {
    const f = sensitivityFactorFromField(arr(0, 0, 0));
    for (const v of f) expect(Number.isFinite(v)).toBe(true);
  });

  it("bounds a divergent reciprocal", () => {
    const f = sensitivityFactorFromField(arr(1000, 1000, 1000, 1000, 1.5));
    for (const v of f) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeLessThanOrEqual(32);
      expect(v).toBeGreaterThanOrEqual(1 / 32);
    }
  });
});

describe("selectPhase", () => {
  it("takes the last echo", () => {
    const p = vol4d([
      [1, 2],
      [3, 4],
      [5, 6],
    ]);
    expect([...selectPhase(p)]).toEqual([5, 6]);
  });
});

describe("phaseToRadians", () => {
  it("passes an already-radian phase through untouched", () => {
    const rad = arr(-Math.PI, 0, Math.PI);
    expect(phaseToRadians(rad)).toBe(rad);
  });

  it("passes an unwrapped/filtered phase with headroom through untouched", () => {
    const filtered = arr(-3.5, 0, 3.9);
    expect(phaseToRadians(filtered)).toBe(filtered);
  });

  it("converts raw Siemens 12-bit pixels [0,4096] to [-pi,pi]", () => {
    const out = phaseToRadians(arr(0, 2048, 4096));
    expect(out[0]).toBeCloseTo(-Math.PI, 5);
    expect(out[1]).toBeCloseTo(0, 5);
    expect(out[2]).toBeCloseTo(Math.PI, 5);
  });

  it("converts legacy signed [-4096,4096] where 4096 == pi", () => {
    const out = phaseToRadians(arr(-4096, 0, 4096));
    expect(out[0]).toBeCloseTo(-Math.PI, 5);
    expect(out[1]).toBeCloseTo(0, 5);
    expect(out[2]).toBeCloseTo(Math.PI, 5);
  });

  it("returns the input unchanged when every value is non-finite", () => {
    const nan = arr(NaN, NaN);
    expect(phaseToRadians(nan)).toBe(nan);
  });
});

describe("softplusScale", () => {
  it("maps background zero to exactly zero", () => {
    const out = softplusScale(arr(0, 0, 10, 20, 30, 40));
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(0);
  });

  it("is monotonically non-decreasing", () => {
    const out = softplusScale(Float32Array.from({ length: 64 }, (_, i) => i));
    for (let i = 1; i < out.length; i++) {
      expect(out[i]).toBeGreaterThanOrEqual(out[i - 1]);
    }
  });

  it("matches the CLEAR-SWI formula exactly at a known point", () => {
    // Uniform ramp 1..100 -> quantile(0.8) over the whole volume (background
    // included) = 80.2, offset = 40.1, factor = 2.
    const mag = Float32Array.from({ length: 100 }, (_, i) => i + 1);
    const out = softplusScale(mag);
    const q = 1 + 0.8 * 99; // linear-interpolation quantile of the ramp
    const offset = q / 2;
    const f = 2 / offset;
    const core = (a: number) => Math.log1p(Math.exp(-Math.abs(a))) + Math.max(0, a);
    const sp = (x: number) => core(f * (x - offset)) / f;
    for (const i of [0, 25, 50, 99]) {
      expect(out[i]).toBeCloseTo(sp(mag[i]) - sp(0), 4);
    }
  });

  it("passes the data through when the quantile is zero", () => {
    const flat = arr(0, 0, 0);
    expect([...softplusScale(flat)]).toEqual([0, 0, 0]);
  });
});

describe("signalMask", () => {
  it("keeps voxels above the fraction of the 99th percentile", () => {
    const mag = Float32Array.from({ length: 100 }, (_, i) => i + 1);
    const m = signalMask(mag, 0.1); // threshold ~9.9
    expect(m[0]).toBe(0); // value 1
    expect(m[8]).toBe(0); // value 9
    expect(m[99]).toBe(1); // value 100
  });

  it("is all-zero for an all-zero volume", () => {
    expect([...signalMask(arr(0, 0, 0))]).toEqual([0, 0, 0]);
  });
});

describe("phaseMask", () => {
  const phase = Float32Array.from({ length: 101 }, (_, i) => (i - 50) / 25);

  it("is identically 1 at strength 0, whatever the type", () => {
    for (const t of ["tanh", "negativetanh", "positive", "triangular"] as const) {
      const m = phaseMask(phase, 0, t);
      expect([...m].every((v) => v === 1)).toBe(true);
    }
  });

  it("tanh crosses 0.5 at the threshold m and decreases with phase", () => {
    // A single positive voxel of 1 gives median = 1; strength 10 makes
    // m = median * 10 / strength = 1, so the voxel sits exactly at x = m and
    // the mask is (1 + tanh(0)) / 2 = 0.5.
    expect(phaseMask(arr(1), 10, "tanh")[0]).toBeCloseTo(0.5, 6);
    const m = phaseMask(phase, 5, "tanh");
    for (let i = 1; i < m.length; i++) expect(m[i]).toBeLessThanOrEqual(m[i - 1]);
  });

  it("stays within [0,1] for every scaling type", () => {
    for (const t of [
      "tanh",
      "negativetanh",
      "positive",
      "negative",
      "triangular",
    ] as const) {
      for (const v of phaseMask(phase, 4, t)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });

  it("negativetanh mirrors tanh about zero phase", () => {
    const sym = arr(-2, -1, 0, 1, 2);
    const a = phaseMask(sym, 5, "tanh");
    const b = phaseMask(sym, 5, "negativetanh");
    for (let i = 0; i < sym.length; i++) {
      expect(a[i]).toBeCloseTo(b[sym.length - 1 - i], 6);
    }
  });

  it("confines the median to the signal mask", () => {
    // Out-of-brain voxels carry a large B0-like offset. Including them in the
    // median makes the threshold too large and the mask too weak.
    const p = arr(1, 1, 1, 1, 100, 100, 100, 100);
    const brain = arr(1, 1, 1, 1, 0, 0, 0, 0);
    const masked = phaseMask(p, 5, "tanh", brain);
    const unmasked = phaseMask(p, 5, "tanh");
    // With the small in-brain median the in-brain voxels are darkened more.
    expect(masked[0]).toBeLessThan(unmasked[0]);
  });

  it("triangular is symmetric in the sign of the phase", () => {
    const m = phaseMask(arr(-1.5, 1.5), 5, "triangular");
    expect(m[0]).toBeCloseTo(m[1], 6);
  });
});

describe("minIP", () => {
  // 1x1xN column so the projection is easy to reason about.
  const col = arr(5, 4, 9, 1, 7);

  it("takes the minimum over the window", () => {
    expect([...minIP(col, [1, 1, 5], 3)]).toEqual([4, 4, 1, 1, 1]);
  });

  it("is the identity for a window of 1", () => {
    expect([...minIP(col, [1, 1, 5], 1)]).toEqual([...col]);
  });

  it("clamps the window at the volume edges", () => {
    const out = minIP(col, [1, 1, 5], 99);
    expect([...out]).toEqual([1, 1, 1, 1, 1]);
  });

  it("projects each in-plane position independently", () => {
    // 2 voxels per slice, 3 slices: [10,1] [2,20] [30,3]. The window is centred
    // and clamped, so z=2 sees slices 1..2 only: min(2,30)=2 and min(20,3)=3.
    const vol = arr(10, 1, 2, 20, 30, 3);
    expect([...minIP(vol, [2, 1, 3], 3)]).toEqual([2, 1, 2, 1, 2, 3]);
  });

  it("never brightens a voxel", () => {
    const out = minIP(col, [1, 1, 5], 3);
    for (let i = 0; i < col.length; i++) expect(out[i]).toBeLessThanOrEqual(col[i]);
  });
});

describe("SwiPipeline", () => {
  const NX = 4;
  const NY = 4;
  const NZ = 4;
  const NXYZ = NX * NY * NZ;

  /** A small but non-degenerate magnitude/phase pair on one grid. */
  function makePair(nt = 2) {
    const magData = new Float32Array(NXYZ * nt);
    for (let e = 0; e < nt; e++) {
      for (let s = 0; s < NXYZ; s++) magData[e * NXYZ + s] = (s + 1) * (e + 1);
    }
    const phaseData = new Float32Array(NXYZ * nt);
    for (let e = 0; e < nt; e++) {
      for (let s = 0; s < NXYZ; s++) {
        phaseData[e * NXYZ + s] = Math.sin(s * 0.4) * 2;
      }
    }
    return {
      mag: {
        data: magData,
        dims: [NX, NY, NZ, nt] as [number, number, number, number],
        nxyz: NXYZ,
      },
      phase: {
        data: phaseData,
        dims: [NX, NY, NZ, nt] as [number, number, number, number],
        nxyz: NXYZ,
      },
    };
  }

  const params = (over: Partial<SwiParams> = {}): SwiParams => ({
    magCombine: "SNR",
    // Tests drive the per-echo path unless they say otherwise; the exported
    // magnitude is only available when a folder carried one.
    magSource: "echoes",
    echoIndex: 0,
    softplus: true,
    phaseStrength: 4,
    phaseType: "tanh",
    mipSlices: 3,
    correctSensitivity: false,
    relaxation: "off",
    relaxMethod: "ice",
    shellStrength: 0.8,
    shellSizeMm: 10,
    magnitudeGate: true,
    ...over,
  });

  it("rejects a magnitude and phase on different grids", () => {
    const { mag } = makePair();
    const wrong = {
      data: new Float32Array(8),
      dims: [2, 2, 2, 1] as [number, number, number, number],
      nxyz: 8,
    };
    expect(() => new SwiPipeline(mag, wrong)).toThrow(/different spatial dimensions/);
  });

  it("exposes the grid and echo count", () => {
    const { mag, phase } = makePair(3);
    const p = new SwiPipeline(mag, phase);
    expect(p.dims).toEqual([NX, NY, NZ]);
    expect(p.nt).toBe(3);
  });

  it("reports no field when none was supplied", () => {
    const { mag, phase } = makePair();
    expect(new SwiPipeline(mag, phase).hasField).toBe(false);
  });

  it("ignores a sensitivity field that does not match the grid", () => {
    const { mag, phase } = makePair();
    expect(new SwiPipeline(mag, phase, new Float32Array(3)).hasField).toBe(false);
    expect(new SwiPipeline(mag, phase, new Float32Array(NXYZ)).hasField).toBe(true);
  });

  it("produces one SWI value per voxel", () => {
    const { mag, phase } = makePair();
    expect(new SwiPipeline(mag, phase).computeSwi(params()).length).toBe(NXYZ);
  });

  it("returns the identical cached array for repeated identical params", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    expect(p.computeSwi(params())).toBe(p.computeSwi(params()));
    expect(p.computeMip(params())).toBe(p.computeMip(params()));
  });

  it("recomputes when a parameter that matters changes", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    const a = p.computeSwi(params({ phaseStrength: 4 }));
    const b = p.computeSwi(params({ phaseStrength: 6 }));
    expect(a).not.toBe(b);
    expect([...a]).not.toEqual([...b]);
  });

  it("does not recompute the SWI when only the mIP window changes", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    const swi = p.computeSwi(params({ mipSlices: 3 }));
    p.computeMip(params({ mipSlices: 7 }));
    expect(p.computeSwi(params({ mipSlices: 7 }))).toBe(swi);
  });

  it("gives SWI = magnitude at phase strength 0", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    const swi = p.computeSwi(params({ phaseStrength: 0, softplus: false }));
    const plain = combineEchoes(mag, "SNR", 0);
    for (let i = 0; i < swi.length; i++) expect(swi[i]).toBeCloseTo(plain[i], 4);
  });

  it("darkens rather than brightens once the phase mask is on", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    const none = p.computeSwi(params({ phaseStrength: 0, softplus: false }));
    const masked = p.computeSwi(params({ phaseStrength: 6, softplus: false }));
    for (let i = 0; i < none.length; i++) {
      expect(masked[i]).toBeLessThanOrEqual(none[i] + 1e-6);
    }
  });

  it("honours correctSensitivity only when a field is present", () => {
    const { mag, phase } = makePair();
    const field = Float32Array.from({ length: NXYZ }, (_, i) => 1 + (i % 4) * 0.25);
    const withField = new SwiPipeline(mag, phase, field);
    const off = withField.computeSwi(params({ correctSensitivity: false }));
    const on = withField.computeSwi(params({ correctSensitivity: true }));
    expect([...off]).not.toEqual([...on]);

    const noField = new SwiPipeline(mag, phase);
    expect([...noField.computeSwi(params({ correctSensitivity: true }))]).toEqual([
      ...noField.computeSwi(params({ correctSensitivity: false })),
    ]);
  });

  it("computes the mIP of the SWI, never brighter than the SWI", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    const swi = p.computeSwi(params());
    const mip = p.computeMip(params());
    expect(mip.length).toBe(NXYZ);
    for (let i = 0; i < mip.length; i++) expect(mip[i]).toBeLessThanOrEqual(swi[i]);
  });

  it("handles every magnitude-combination mode end to end", () => {
    const { mag, phase } = makePair(3);
    const p = new SwiPipeline(mag, phase);
    for (const magCombine of ["SNR", "average", "last", "echo"] as const) {
      const out = p.computeSwi(params({ magCombine, echoIndex: 1 }));
      expect(out.length).toBe(NXYZ);
      expect([...out].every(Number.isFinite)).toBe(true);
    }
  });

  it("handles every phase-scaling type end to end", () => {
    const { mag, phase } = makePair();
    const p = new SwiPipeline(mag, phase);
    for (const phaseType of [
      "tanh",
      "negativetanh",
      "positive",
      "negative",
      "triangular",
    ] as const) {
      const out = p.computeSwi(params({ phaseType }));
      expect([...out].every(Number.isFinite)).toBe(true);
    }
  });
});

describe("magSource: the recon's own corrected magnitude", () => {
  // Under PNAC the per-echo magnitude and _EchoCombined are DIFFERENT lineages,
  // so any factor recovered from them is meaningless and applying it moves the
  // magnitude away from the recon. ICE's corrected magnitude and the
  // reconstructed one differ in their deep/shell ratio, by both the
  // recovered-pair and the exported-field routes. Using the exported
  // magnitude verbatim removes the assumption entirely.
  const N = 4;
  const NXYZ = N * N * N;

  function pair(nt = 3) {
    const magData = new Float32Array(NXYZ * nt);
    const phaseData = new Float32Array(NXYZ * nt);
    for (let e = 0; e < nt; e++) {
      for (let s = 0; s < NXYZ; s++) {
        magData[e * NXYZ + s] = (s + 1) * (e + 1);
        phaseData[e * NXYZ + s] = Math.sin(s * 0.4) * 2;
      }
    }
    const dims = [N, N, N, nt] as [number, number, number, number];
    return {
      mag: { data: magData, dims, nxyz: NXYZ },
      phase: { data: phaseData, dims, nxyz: NXYZ },
    };
  }

  /** Flat params: softplus off and strength 0 => SWI IS the combined magnitude. */
  const flat = (over: Partial<SwiParams> = {}): SwiParams => ({
    magCombine: "SNR",
    magSource: "exported",
    echoIndex: 0,
    softplus: false,
    phaseStrength: 0,
    phaseType: "tanh",
    mipSlices: 8,
    correctSensitivity: true,
    relaxation: "off",
    relaxMethod: "ice",
    shellStrength: 1,
    shellSizeMm: 6,
    magnitudeGate: true,
    ...over,
  });

  const { mag, phase } = pair();
  const exported = new Float32Array(NXYZ).fill(7);

  it("reports whether an exported magnitude is available", () => {
    expect(new SwiPipeline(mag, phase, null, null, exported).hasExportedMag).toBe(true);
    expect(new SwiPipeline(mag, phase).hasExportedMag).toBe(false);
  });

  it("uses it verbatim, so echo combination cannot change the result", () => {
    const p = new SwiPipeline(mag, phase, null, null, exported);
    const a = p.computeSwi(flat());
    const b = p.computeSwi(flat({ magCombine: "average" }));
    expect(Array.from(a.slice(0, 8))).toEqual(Array.from(b.slice(0, 8)));
    for (let i = 0; i < 8; i++) expect(a[i]).toBeCloseTo(7, 5);
  });

  it("does not double-apply the sensitivity factor", () => {
    // The exported magnitude is ALREADY corrected; applying the recovered field
    // on top would correct it twice.
    const factor = new Float32Array(NXYZ).fill(3);
    const p = new SwiPipeline(mag, phase, factor, null, exported);
    const out = p.computeSwi(flat({ correctSensitivity: true }));
    for (let i = 0; i < 8; i++) expect(out[i]).toBeCloseTo(7, 5);
  });

  it("falls back to the per-echo path when nothing was exported", () => {
    const p = new SwiPipeline(mag, phase);
    const out = p.computeSwi(flat({ magSource: "exported" }));
    const ref = p.computeSwi(flat({ magSource: "echoes" }));
    expect(Array.from(out.slice(0, 8))).toEqual(Array.from(ref.slice(0, 8)));
  });

  it("switching source invalidates the cached magnitude", () => {
    const p = new SwiPipeline(mag, phase, null, null, exported);
    const viaExport = Array.from(p.computeSwi(flat({ magSource: "exported" })).slice(0, 8));
    const viaEchoes = Array.from(p.computeSwi(flat({ magSource: "echoes" })).slice(0, 8));
    expect(viaExport).not.toEqual(viaEchoes);
  });
});
