// NIfTI read / write helpers.
//
// Reading uses nifti-reader-js (handles NIfTI-1 and NIfTI-2, .nii and
// gz-compressed .nii.gz, plus every common datatype) and returns the voxel data
// as scaled Float32 along with the header as NIfTI-1 bytes. Writing clones those source header bytes verbatim
// and patches only the few fields that change (dims collapsed to 3D, datatype
// forced to FLOAT32, scaling reset), so the spatial geometry (srow / qform /
// pixdim) is preserved byte-for-byte and the recomputed volume aligns exactly
// with the inputs in NiiVue.

import * as nifti from "nifti-reader-js";

export interface NiftiVolume {
  /** Voxel data as Float32 with scl_slope / scl_inter already applied. Layout
   *  is NIfTI order (x fastest), echoes (the 4th dim) stacked: the value at
   *  spatial voxel s of echo e is data[e * nxyz + s]. */
  data: Float32Array;
  /** [nx, ny, nz, nt]; nt is the echo count (1 for a 3D volume). */
  dims: [number, number, number, number];
  /** nx * ny * nz (voxels in one echo / 3D volume). */
  nxyz: number;
  /** The source header as 348 NIfTI-1 bytes (verbatim for a NIfTI-1 source,
   *  converted from a NIfTI-2 one), kept so encodeSwi can reuse the geometry. */
  headerBytes: Uint8Array;
  /** Source header endianness (NIfTI is virtually always little-endian). */
  littleEndian: boolean;
  /** `scl_slope` / `scl_inter` as they stood in the header, BEFORE being applied
   *  to `data`. Kept because the slope is not only a display scaling: on the
   *  CLEAR-SWI filtered-phase series it carries the tanh scale itself
   *  (`RescaleSlope = 3m/2048`, so `m = slope * 2048/3`), which is otherwise not
   *  recoverable from the voxels. A slope of 0 means "unscaled" per the NIfTI
   *  spec and is reported as such rather than coerced to 1. */
  sclSlope: number;
  sclInter: number;
  /** Voxel size in mm, `pixdim[1..3]`. The relaxation's clustering gate is
   *  specified in millimetres (ICE `SIGMA_DENS_MM`), so reproducing it needs the
   *  physical spacing, not just the index grid. Zero/absent entries fall back to
   *  1 mm so a header without pixdim degrades to voxel units rather than to a
   *  zero-width kernel. */
  pixdimMm: [number, number, number];
}

/** Wrap an image ArrayBuffer in the typed array matching the NIfTI datatype. */
function typedView(buf: ArrayBuffer, datatypeCode: number): ArrayLike<number> {
  switch (datatypeCode) {
    case 2: // DT_UINT8
      return new Uint8Array(buf);
    case 4: // DT_INT16
      return new Int16Array(buf);
    case 8: // DT_INT32
      return new Int32Array(buf);
    case 16: // DT_FLOAT32
      return new Float32Array(buf);
    case 64: // DT_FLOAT64
      return new Float64Array(buf);
    case 256: // DT_INT8
      return new Int8Array(buf);
    case 512: // DT_UINT16
      return new Uint16Array(buf);
    case 768: // DT_UINT32
      return new Uint32Array(buf);
    default:
      throw new Error(`unsupported NIfTI datatype code ${datatypeCode}`);
  }
}

/** Header sizes: NIfTI-1 (int16 dims at byte 40) and NIfTI-2 (int64 at 16). */
const NIFTI1_HEADER = 348;
const NIFTI2_HEADER = 540;

/**
 * The dims of a NIfTI-1 or NIfTI-2 file, `[nx, ny, nz, nt]`, from its header
 * alone: at most the first 540 bytes are read (decompressed as far as needed),
 * so this is cheap on a large 4D volume. Null when no header can be read.
 */
export async function readNiftiDims(
  file: File,
): Promise<[number, number, number, number] | null> {
  try {
    let head = new Uint8Array(await file.slice(0, NIFTI2_HEADER).arrayBuffer());
    if (head[0] === 0x1f && head[1] === 0x8b) {
      const reader = file.stream().pipeThrough(new DecompressionStream("gzip")).getReader();
      const chunks: Uint8Array[] = [];
      let n = 0;
      while (n < NIFTI2_HEADER) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        n += value.length;
      }
      await reader.cancel().catch(() => undefined);
      head = new Uint8Array(n);
      let off = 0;
      for (const c of chunks) {
        head.set(c, off);
        off += c.length;
      }
    }
    if (head.length < NIFTI1_HEADER) return null;
    const dv = new DataView(head.buffer, head.byteOffset, head.length);
    let dim: (i: number) => number;
    const size = (le: boolean) => dv.getInt32(0, le);
    if (size(true) === NIFTI1_HEADER || size(false) === NIFTI1_HEADER) {
      const le = size(true) === NIFTI1_HEADER;
      dim = (i) => dv.getInt16(40 + 2 * i, le);
    } else if (
      (size(true) === NIFTI2_HEADER || size(false) === NIFTI2_HEADER) &&
      head.length >= NIFTI2_HEADER
    ) {
      const le = size(true) === NIFTI2_HEADER;
      dim = (i) => Number(dv.getBigInt64(16 + 8 * i, le));
    } else {
      return null;
    }
    return [dim(1) || 1, dim(2) || 1, dim(3) || 1, dim(0) >= 4 ? dim(4) || 1 : 1];
  } catch {
    return null;
  }
}

/**
 * The source's geometry as a 348-byte NIfTI-1 header. A NIfTI-1 source is
 * returned verbatim; a NIfTI-2 source (int64 dims, float64 pixdim and srow, all
 * at other offsets) is rewritten field by field, since copying its first 348
 * bytes would put NIfTI-2 fields at NIfTI-1 offsets and leave the written
 * volume with zero spacing and a zero affine. float64 -> float32 is the only
 * precision lost, well below a voxel.
 */
function nifti1HeaderBytes(
  header: nifti.NIFTI1,
  buf: ArrayBuffer,
  name: string,
): Uint8Array {
  if (!nifti.isNIFTI2(buf)) return new Uint8Array(buf.slice(0, NIFTI1_HEADER));
  const out = new Uint8Array(NIFTI1_HEADER);
  const dv = new DataView(out.buffer);
  const LE = header.littleEndian;
  const int16 = (off: number, v: number, what: string) => {
    if (!Number.isInteger(v) || v < -32768 || v > 32767) {
      throw new Error(`${name}: NIfTI-2 ${what} ${v} does not fit a NIfTI-1 header`);
    }
    dv.setInt16(off, v, LE);
  };
  const text = (off: number, len: number, s: string) => {
    for (let i = 0; i < Math.min(len - 1, s.length); i++) {
      dv.setUint8(off + i, s.charCodeAt(i) & 0x7f);
    }
  };
  dv.setInt32(0, NIFTI1_HEADER, LE); // sizeof_hdr
  dv.setUint8(39, header.dim_info & 0xff);
  for (let i = 0; i < 8; i++) int16(40 + 2 * i, header.dims[i] ?? 0, `dim[${i}]`);
  dv.setFloat32(56, header.intent_p1, LE);
  dv.setFloat32(60, header.intent_p2, LE);
  dv.setFloat32(64, header.intent_p3, LE);
  int16(68, header.intent_code, "intent_code");
  int16(70, header.datatypeCode, "datatype");
  int16(72, header.numBitsPerVoxel, "bitpix");
  int16(74, header.slice_start, "slice_start");
  for (let i = 0; i < 8; i++) dv.setFloat32(76 + 4 * i, header.pixDims[i] ?? 0, LE);
  dv.setFloat32(108, NIFTI1_HEADER + 4, LE); // vox_offset; callers re-set it
  dv.setFloat32(112, header.scl_slope, LE);
  dv.setFloat32(116, header.scl_inter, LE);
  int16(120, header.slice_end, "slice_end");
  dv.setUint8(122, header.slice_code & 0xff);
  dv.setUint8(123, header.xyzt_units & 0xff);
  dv.setFloat32(124, header.cal_max, LE);
  dv.setFloat32(128, header.cal_min, LE);
  dv.setFloat32(132, header.slice_duration, LE);
  dv.setFloat32(136, header.toffset, LE);
  text(148, 80, header.description ?? "");
  text(228, 24, header.aux_file ?? "");
  int16(252, header.qform_code, "qform_code");
  int16(254, header.sform_code, "sform_code");
  dv.setFloat32(256, header.quatern_b, LE);
  dv.setFloat32(260, header.quatern_c, LE);
  dv.setFloat32(264, header.quatern_d, LE);
  dv.setFloat32(268, header.qoffset_x, LE);
  dv.setFloat32(272, header.qoffset_y, LE);
  dv.setFloat32(276, header.qoffset_z, LE);
  // nifti-reader-js reads the NIfTI-2 srow rows into the top of `affine`.
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) dv.setFloat32(280 + 16 * r + 4 * c, header.affine[r][c], LE);
  }
  text(328, 16, header.intent_name ?? "");
  out.set([0x6e, 0x2b, 0x31, 0x00], 344); // "n+1"
  return out;
}

/** Parse a NIfTI File into scaled Float32 voxel data + geometry. */
export async function parseNifti(file: File): Promise<NiftiVolume> {
  let buf = await file.arrayBuffer();
  if (nifti.isCompressed(buf)) buf = nifti.decompress(buf);
  if (!nifti.isNIFTI(buf)) {
    throw new Error(`${file.name}: not a recognisable NIfTI file`);
  }
  const header = nifti.readHeader(buf);
  if (!header.littleEndian) {
    throw new Error(`${file.name}: big-endian NIfTI is not supported`);
  }
  const headerBytes = nifti1HeaderBytes(header, buf, file.name);
  const imgBuf = nifti.readImage(header, buf);
  const view = typedView(imgBuf, header.datatypeCode);

  // Apply scl_slope / scl_inter. A slope of 0 means "no scaling" per the spec.
  const slope = header.scl_slope || 0;
  const inter = header.scl_inter || 0;
  const n = view.length;
  const data = new Float32Array(n);
  if (slope !== 0 && (slope !== 1 || inter !== 0)) {
    for (let i = 0; i < n; i++) data[i] = view[i] * slope + inter;
  } else {
    for (let i = 0; i < n; i++) data[i] = view[i];
  }

  const d = header.dims;
  const nx = d[1] || 1;
  const ny = d[2] || 1;
  const nz = d[3] || 1;
  const nt = d[0] >= 4 ? d[4] || 1 : 1;
  return {
    data,
    dims: [nx, ny, nz, nt],
    nxyz: nx * ny * nz,
    headerBytes,
    littleEndian: header.littleEndian,
    sclSlope: slope,
    sclInter: inter,
    pixdimMm: [
      header.pixDims?.[1] > 0 ? header.pixDims[1] : 1,
      header.pixDims?.[2] > 0 ? header.pixDims[2] : 1,
      header.pixDims?.[3] > 0 ? header.pixDims[3] : 1,
    ],
  };
}

/**
 * Encode a recomputed 3D Float32 volume as a single-file NIfTI-1 ArrayBuffer,
 * reusing `geom`'s header so the result shares its grid/affine. Returns the
 * bytes ready to wrap in a File for NiiVue.
 */
export function encodeNifti1(
  geom: NiftiVolume,
  data: Float32Array,
  dims3: [number, number, number],
): ArrayBuffer {
  const [nx, ny, nz] = dims3;
  const VOX_OFFSET = 352; // header (348) + 4 extension-flag bytes (all zero)
  const ab = new ArrayBuffer(VOX_OFFSET + data.length * 4);
  const bytes = new Uint8Array(ab);
  // Clone the source header verbatim (preserves srow/qform/pixdim/xyzt_units).
  bytes.set(geom.headerBytes.subarray(0, 348), 0);

  const dv = new DataView(ab);
  const LE = geom.littleEndian;
  dv.setInt32(0, 348, LE); // sizeof_hdr
  // dim[]: collapse to a single 3D volume.
  dv.setInt16(40, 3, LE); // dim[0] = ndim
  dv.setInt16(42, nx, LE); // dim[1]
  dv.setInt16(44, ny, LE); // dim[2]
  dv.setInt16(46, nz, LE); // dim[3]
  dv.setInt16(48, 1, LE); // dim[4] (echoes collapsed)
  dv.setInt16(50, 1, LE);
  dv.setInt16(52, 1, LE);
  dv.setInt16(54, 1, LE);
  dv.setInt16(70, 16, LE); // datatype = DT_FLOAT32
  dv.setInt16(72, 32, LE); // bitpix
  dv.setFloat32(108, VOX_OFFSET, LE); // vox_offset
  dv.setFloat32(112, 1, LE); // scl_slope (data already in physical units)
  dv.setFloat32(116, 0, LE); // scl_inter

  // cal_min / cal_max from the actual data range (NiiVue's initial window).
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  if (!Number.isFinite(mn)) {
    mn = 0;
    mx = 0;
  }
  dv.setFloat32(124, mx, LE); // cal_max
  dv.setFloat32(128, mn, LE); // cal_min

  // Single-file magic, regardless of what the source carried.
  dv.setUint8(344, 0x6e); // 'n'
  dv.setUint8(345, 0x2b); // '+'
  dv.setUint8(346, 0x31); // '1'
  dv.setUint8(347, 0x00);

  // Image data. Browsers are little-endian, so a Float32Array view writes the
  // bytes in the order the (little-endian) header advertises.
  new Float32Array(ab, VOX_OFFSET, data.length).set(data);
  return ab;
}

/** Convenience: wrap encodeNifti1 output in a File for NiiVue.loadVolumes. */
export function makeNiftiFile(
  geom: NiftiVolume,
  data: Float32Array,
  dims3: [number, number, number],
  name: string,
): File {
  const ab = encodeNifti1(geom, data, dims3);
  return new File([ab], name.endsWith(".nii") ? name : `${name}.nii`, {
    type: "application/octet-stream",
  });
}

/**
 * Concatenate several single-volume NIfTI files (the per-echo `_e1.._eN` outputs
 * dcm2niix writes for a multi-echo series) into one 4D NIfTI File, in the given
 * order. Datatype, scaling (scl_slope/inter) and the full geometry header are
 * taken verbatim from the first echo; only the dim fields are patched to 4D, so
 * the raw image bytes are concatenated unchanged (no re-scaling, no precision
 * loss). All echoes must share datatype, image length and geometry.
 *
 * This is how the viewer gets a 4D `_Aspire_M` without dcm2niix's `-m y` merge:
 * `-m y` re-hands the x-axis of the merged volume (its srow flips sign) relative
 * to the 3D series (`_EchoCombined`, `_sensitivity_corrected_mag`, the filtered
 * phase), which would silently misalign the voxel-wise recompute. The
 * single-volume conversions all keep the DICOM's orientation, so stacking them
 * here keeps every recompute input on one voxel grid.
 */
export async function concatEchoesToNifti(
  files: File[],
  name: string,
): Promise<File> {
  if (files.length === 0) throw new Error("concatEchoesToNifti: no files");
  if (files.length === 1) return files[0];

  const parts = await Promise.all(
    files.map(async (f) => {
      let buf = await f.arrayBuffer();
      if (nifti.isCompressed(buf)) buf = nifti.decompress(buf);
      if (!nifti.isNIFTI(buf)) throw new Error(`${f.name}: not a NIfTI file`);
      const header = nifti.readHeader(buf);
      if (!header.littleEndian) {
        throw new Error(`${f.name}: big-endian NIfTI is not supported`);
      }
      return {
        headerBytes: nifti1HeaderBytes(header, buf, f.name),
        header,
        img: nifti.readImage(header, buf),
      };
    }),
  );

  const h0 = parts[0].header;
  const imgLen = parts[0].img.byteLength;
  const nt = parts.length;
  for (const p of parts) {
    if (p.img.byteLength !== imgLen || p.header.datatypeCode !== h0.datatypeCode) {
      throw new Error(
        `${name}: echo volumes differ in size/datatype; cannot stack to 4D`,
      );
    }
  }

  const VOX_OFFSET = 352; // header (348) + 4 extension-flag bytes (all zero)
  const out = new ArrayBuffer(VOX_OFFSET + imgLen * nt);
  const bytes = new Uint8Array(out);
  // Clone the first echo's NIfTI-1 header (datatype, scl_slope/inter,
  // srow/qform/pixdim/xyzt_units all preserved), then patch only the dims.
  bytes.set(parts[0].headerBytes, 0);
  const dv = new DataView(out);
  const LE = h0.littleEndian;
  dv.setInt16(40, 4, LE); // dim[0] = ndim
  dv.setInt16(48, nt, LE); // dim[4] = echoes
  dv.setFloat32(76 + 4 * 4, 1, LE); // pixdim[4]
  dv.setFloat32(108, VOX_OFFSET, LE); // vox_offset
  // Single-file magic regardless of the source.
  dv.setUint8(344, 0x6e); // 'n'
  dv.setUint8(345, 0x2b); // '+'
  dv.setUint8(346, 0x31); // '1'
  dv.setUint8(347, 0x00);

  for (let e = 0; e < nt; e++) {
    bytes.set(new Uint8Array(parts[e].img), VOX_OFFSET + e * imgLen);
  }
  return new File([out], name.endsWith(".nii") ? name : `${name}.nii`, {
    type: "application/octet-stream",
  });
}
