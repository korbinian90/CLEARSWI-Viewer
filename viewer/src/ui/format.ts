/**
 * Format the voxel value under the crosshair for the status bar.
 *
 * NiiVue reports the already-scaled physical value, so the only job here is
 * notation. The catalogue spans values that no single format suits: phase masks
 * live in [0,1], SWI magnitudes run to the thousands, R2* is tens of Hz, and a
 * recomputed sensitivity field sits near 1. Fixed decimals would show `0.000`
 * for a small mask value or a wall of digits for a magnitude, so the precision
 * follows the magnitude and only the extremes fall back to exponent notation.
 */
export function formatVoxelValue(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1e5 || a < 1e-3) return v.toExponential(3);
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(3);
  return v.toPrecision(4);
}
