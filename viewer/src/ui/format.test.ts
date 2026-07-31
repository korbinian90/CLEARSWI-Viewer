import { describe, it, expect } from "vitest";
import { formatVoxelValue } from "./format";

describe("formatVoxelValue", () => {
  it("says n/a rather than printing a non-value", () => {
    expect(formatVoxelValue(null)).toBe("n/a");
    expect(formatVoxelValue(undefined)).toBe("n/a");
    expect(formatVoxelValue(NaN)).toBe("n/a");
    expect(formatVoxelValue(Infinity)).toBe("n/a");
    expect(formatVoxelValue(-Infinity)).toBe("n/a");
  });

  it("shows background as a bare 0, not 0.000", () => {
    expect(formatVoxelValue(0)).toBe("0");
  });

  it("keeps a phase mask readable in [0,1]", () => {
    // The failure this guards: a fixed 1-2 decimals renders most of a tanh mask
    // as 0.9 or 1.0 and the vein contrast becomes invisible.
    expect(formatVoxelValue(0.8808)).toBe("0.8808");
    expect(formatVoxelValue(0.5)).toBe("0.5000");
    expect(formatVoxelValue(0.001234)).toBe("0.001234");
  });

  it("trims a large SWI magnitude to one decimal", () => {
    expect(formatVoxelValue(1234.5678)).toBe("1234.6");
    expect(formatVoxelValue(100)).toBe("100.0");
  });

  it("gives mid-range values three decimals", () => {
    expect(formatVoxelValue(1)).toBe("1.000");
    expect(formatVoxelValue(42.4242)).toBe("42.424");
    expect(formatVoxelValue(99.9994)).toBe("99.999");
  });

  it("falls back to exponent notation at both extremes", () => {
    expect(formatVoxelValue(1e6)).toBe("1.000e+6");
    expect(formatVoxelValue(1e-6)).toBe("1.000e-6");
    expect(formatVoxelValue(123456)).toBe("1.235e+5");
  });

  it("handles negatives, which phase and B0 maps are full of", () => {
    expect(formatVoxelValue(-0.5)).toBe("-0.5000");
    expect(formatVoxelValue(-3.14159)).toBe("-3.142");
    expect(formatVoxelValue(-2048)).toBe("-2048.0");
  });

  it("never returns an empty string for a finite input", () => {
    for (const v of [1e-4, 0.01, 0.999, 1, 9.99, 99.99, 100.01, 5e4, 1e5]) {
      expect(formatVoxelValue(v).length, `${v}`).toBeGreaterThan(0);
      expect(formatVoxelValue(-v).length, `${-v}`).toBeGreaterThan(0);
    }
  });
});
