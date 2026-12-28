import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Voxels per axis; the grid is square in-plane, so an axial view is a square. */
export const DIMS = [48, 48, 16] as const;
const SPACING = 2;
const [NX, NY, NZ] = DIMS;

/** R2* (1/s) of the four quadrants. NIfTI x runs to the patient's right, y to anterior. */
export const R2STAR = {
  left: { posterior: 20, anterior: 60 },
  right: { posterior: 40, anterior: 80 },
};

/** In-plane voxels inside a vein and in the tissue beside it. */
export const VEIN = { inside: [30, 20], beside: [27, 20] } as const;

type VoxelFn = (x: number, y: number, z: number, echo: number) => number;

/** Single-file NIfTI-1, float32, axis-aligned RAS with the origin at the grid centre. */
function nifti(echoes: number, value: VoxelFn): Uint8Array {
  const offset = 352;
  const n = NX * NY * NZ * echoes;
  const buf = new ArrayBuffer(offset + n * 4);
  const v = new DataView(buf);
  v.setInt32(0, 348, true);
  const dim = [echoes > 1 ? 4 : 3, NX, NY, NZ, echoes, 1, 1, 1];
  dim.forEach((d, i) => v.setInt16(40 + 2 * i, d, true));
  v.setInt16(70, 16, true); // FLOAT32
  v.setInt16(72, 32, true);
  [1, SPACING, SPACING, SPACING, 1, 1, 1, 1].forEach((p, i) =>
    v.setFloat32(76 + 4 * i, p, true),
  );
  v.setFloat32(108, offset, true);
  v.setFloat32(112, 1, true); // scl_slope
  v.setUint8(123, 2); // mm
  v.setInt16(254, 1, true); // sform_code
  DIMS.forEach((d, row) => {
    v.setFloat32(280 + 16 * row + 4 * row, SPACING, true);
    v.setFloat32(280 + 16 * row + 12, (-d / 2) * SPACING, true);
  });
  "n+1\0".split("").forEach((c, i) => v.setUint8(344 + i, c.charCodeAt(0)));
  let at = offset;
  for (let t = 0; t < echoes; t++)
    for (let z = 0; z < NZ; z++)
      for (let y = 0; y < NY; y++)
        for (let x = 0; x < NX; x++, at += 4)
          v.setFloat32(at, value(x, y, z, t), true);
  return new Uint8Array(buf);
}

const inHead: VoxelFn = (x, y) =>
  (x - NX / 2) ** 2 + (y - NY / 2) ** 2 < (NX * 0.42) ** 2 ? 1 : 0;
const inVein = (x: number, y: number) => x % 12 === 6 && y > 12 && y < 36;

const r2star: VoxelFn = (x, y) => {
  const side = x < NX / 2 ? R2STAR.left : R2STAR.right;
  return y < NY / 2 ? side.posterior : side.anterior;
};
/** Without veins: a dark vein in the recomputed SWI can only come from the phase. */
const magnitude: VoxelFn = (x, y, z, t) =>
  inHead(x, y, z, t) * 1000 * Math.exp(-0.2 * (t + 1));
const phase: VoxelFn = (x, y, z, t) =>
  inHead(x, y, z, t) * (inVein(x, y) ? 1 : 0.1 * Math.sin(x + y + z));

/** Write a folder named like a scanner export and return its path. With `rawPhase`
 *  it has the combined phase instead of the filtered one. */
export function writePhantom(parent: string, { rawPhase = false } = {}): string {
  const folder = join(parent, "phantom");
  mkdirSync(folder, { recursive: true });
  const write = (name: string, echoes: number, value: VoxelFn) =>
    writeFileSync(join(folder, `gre_${name}.nii`), nifti(echoes, value));
  write("CLEAR-SWI", 1, (x, y, z) => magnitude(x, y, z, 0));
  write("R2star", 1, r2star);
  write("Aspire_M", 3, magnitude);
  if (rawPhase) write("Aspire_P", 3, (x, y, z, t) => (t + 1) * phase(x, y, z, t));
  else write("CLEAR-SWI_filtered_phase", 1, phase);
  write("Romeo_VoxelQuality", 1, inHead);
  write("Romeo_Estimator_Mask", 1, inHead);
  return folder;
}
