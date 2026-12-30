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

/** T2* (ms), the same everywhere. */
export const T2STAR_MS = 12.5;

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
  write("T2star", 1, () => T2STAR_MS);
  write("Aspire_M", 3, magnitude);
  if (rawPhase) write("Aspire_P", 3, (x, y, z, t) => (t + 1) * phase(x, y, z, t));
  else write("CLEAR-SWI_filtered_phase", 1, phase);
  write("Romeo_VoxelQuality", 1, inHead);
  write("Romeo_Estimator_Mask", 1, inHead);
  return folder;
}

/** A single-slice MR DICOM, explicit VR little endian. */
function dicom(description: string, series: number): Buffer {
  const size = 16;
  const u16 = (v: number) => Buffer.from(Uint16Array.of(v).buffer);
  const element = (group: number, el: number, vr: string, value: string | Buffer) => {
    const pad = vr === "UI" ? "\0" : " ";
    const data =
      typeof value === "string" ? Buffer.from(value.length % 2 ? value + pad : value) : value;
    const long = vr === "OB" || vr === "OW";
    const head = Buffer.alloc(long ? 12 : 8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(el, 2);
    head.write(vr, 4, "latin1");
    if (long) head.writeUInt32LE(data.length, 8);
    else head.writeUInt16LE(data.length, 6);
    return Buffer.concat([head, data]);
  };
  const mrImage = "1.2.840.10008.5.1.4.1.1.4";
  const study = "1.2.3.4";
  const instance = `${study}.${series}.1`;
  const meta = Buffer.concat([
    element(0x0002, 0x0001, "OB", Buffer.from([0, 1])),
    element(0x0002, 0x0002, "UI", mrImage),
    element(0x0002, 0x0003, "UI", instance),
    element(0x0002, 0x0010, "UI", "1.2.840.10008.1.2.1"),
  ]);
  const metaLength = Buffer.alloc(4);
  metaLength.writeUInt32LE(meta.length);
  return Buffer.concat([
    Buffer.alloc(128),
    Buffer.from("DICM"),
    element(0x0002, 0x0000, "UL", metaLength),
    meta,
    element(0x0008, 0x0008, "CS", "ORIGINAL\\PRIMARY\\M"),
    element(0x0008, 0x0016, "UI", mrImage),
    element(0x0008, 0x0018, "UI", instance),
    element(0x0008, 0x0060, "CS", "MR"),
    element(0x0008, 0x0070, "LO", "SIEMENS"),
    element(0x0008, 0x103e, "LO", description),
    element(0x0018, 0x0050, "DS", "2"),
    element(0x0018, 0x0081, "DS", "10"),
    element(0x0018, 0x1030, "LO", description),
    element(0x0020, 0x000d, "UI", study),
    element(0x0020, 0x000e, "UI", `${study}.${series}`),
    element(0x0020, 0x0011, "IS", String(series)),
    element(0x0020, 0x0013, "IS", "1"),
    element(0x0020, 0x0032, "DS", "0\\0\\0"),
    element(0x0020, 0x0037, "DS", "1\\0\\0\\0\\1\\0"),
    element(0x0028, 0x0002, "US", u16(1)),
    element(0x0028, 0x0004, "CS", "MONOCHROME2"),
    element(0x0028, 0x0010, "US", u16(size)),
    element(0x0028, 0x0011, "US", u16(size)),
    element(0x0028, 0x0030, "DS", "2\\2"),
    element(0x0028, 0x0100, "US", u16(16)),
    element(0x0028, 0x0101, "US", u16(12)),
    element(0x0028, 0x0102, "US", u16(11)),
    element(0x0028, 0x0103, "US", u16(0)),
    element(
      0x7fe0,
      0x0010,
      "OW",
      Buffer.from(Uint16Array.from({ length: size * size }, (_, i) => i).buffer),
    ),
  ]);
}

/** Write a DICOM export without recompute inputs. Its first series is shown while
 *  the others convert in the background. */
export function writeDicomExport(parent: string, series: number): string {
  const folder = join(parent, "export");
  mkdirSync(folder, { recursive: true });
  for (let i = 1; i <= series; i++) {
    const description = i === 1 ? "gre_CLEAR-SWI" : `gre_part${i}x`;
    writeFileSync(
      join(folder, `EnhancedMRImage_${description}_00001.dcm`),
      dicom(description, i),
    );
  }
  return folder;
}

/** The phantom folder with an R2* map that is no NIfTI. */
export function writeCorruptPhantom(parent: string): string {
  const folder = writePhantom(join(parent, "corrupt"));
  writeFileSync(join(folder, "gre_R2star.nii"), "no NIfTI");
  return folder;
}
