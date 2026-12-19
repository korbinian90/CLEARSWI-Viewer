// Test-only helpers. Not imported by any application module, so nothing here
// reaches the bundle.

/**
 * Build a minimal but genuinely valid single-file NIfTI-1 (`n+1`) as a `File`,
 * float32, identity-ish geometry. Enough for `parseNifti` / `concatEchoesToNifti`
 * to read back, so the ingest tests exercise the real byte handling rather than a
 * mock.
 */
export function makeTestNifti(
  name: string,
  dims: [number, number, number, number],
  data: Float32Array,
): File {
  return makeRawNifti(name, dims, data, { datatype: 16 });
}

/** Datatype / scaling / magic knobs, for the reader's less-travelled branches. */
export interface RawNiftiOptions {
  /** NIfTI datatype code (16 = float32, 4 = int16, 512 = uint16, ...). */
  datatype?: number;
  sclSlope?: number;
  sclInter?: number;
  /** Corrupt the `n+1` magic, to exercise the not-a-NIfTI path. */
  breakMagic?: boolean;
}

const BYTES_PER_CODE: Record<number, number> = {
  2: 1,
  4: 2,
  8: 4,
  16: 4,
  64: 8,
  256: 1,
  512: 2,
  768: 4,
};

/** Like `makeTestNifti`, but writes `data` in an arbitrary NIfTI datatype and
 *  records the given scl_slope / scl_inter, so the reader has to convert. */
export function makeRawNifti(
  name: string,
  dims: [number, number, number, number],
  data: ArrayLike<number>,
  opts: RawNiftiOptions = {},
): File {
  const { datatype = 16, sclSlope = 1, sclInter = 0, breakMagic = false } = opts;
  const width = BYTES_PER_CODE[datatype];
  if (!width) throw new Error(`test fixture: unhandled datatype ${datatype}`);
  const VOX_OFFSET = 352;
  const ab = new ArrayBuffer(VOX_OFFSET + data.length * width);
  const dv = new DataView(ab);
  const LE = true;
  dv.setInt32(0, 348, LE); // sizeof_hdr
  dv.setInt16(40, dims[3] > 1 ? 4 : 3, LE); // dim[0] = ndim
  dv.setInt16(42, dims[0], LE);
  dv.setInt16(44, dims[1], LE);
  dv.setInt16(46, dims[2], LE);
  dv.setInt16(48, dims[3], LE);
  dv.setInt16(50, 1, LE);
  dv.setInt16(52, 1, LE);
  dv.setInt16(54, 1, LE);
  dv.setInt16(70, datatype, LE); // datatype
  dv.setInt16(72, width * 8, LE); // bitpix
  // pixdim[0..3]; pixdim[0] = qfac.
  dv.setFloat32(76, 1, LE);
  dv.setFloat32(80, 1, LE);
  dv.setFloat32(84, 1, LE);
  dv.setFloat32(88, 1, LE);
  dv.setFloat32(108, VOX_OFFSET, LE); // vox_offset
  dv.setFloat32(112, sclSlope, LE); // scl_slope
  dv.setFloat32(116, sclInter, LE); // scl_inter
  dv.setInt16(252, 1, LE); // qform_code
  dv.setInt16(254, 1, LE); // sform_code
  // srow_x/y/z: identity.
  dv.setFloat32(280, 1, LE);
  dv.setFloat32(296, 0, LE);
  dv.setFloat32(300, 1, LE);
  dv.setFloat32(316, 0, LE);
  dv.setFloat32(320, 0, LE);
  dv.setFloat32(324, 1, LE);
  dv.setUint8(344, breakMagic ? 0x78 : 0x6e); // 'n' ('x' = not a NIfTI)
  dv.setUint8(345, 0x2b); // '+'
  dv.setUint8(346, 0x31); // '1'

  const Ctor = {
    2: Uint8Array,
    4: Int16Array,
    8: Int32Array,
    16: Float32Array,
    64: Float64Array,
    256: Int8Array,
    512: Uint16Array,
    768: Uint32Array,
  }[datatype]!;
  new Ctor(ab, VOX_OFFSET, data.length).set(data as ArrayLike<number> & number[]);
  return new File([ab], name, { type: "application/octet-stream" });
}

/** A float32 NIfTI-2 file with the given voxel size and srow offsets: a
 *  diagonal sform (`pixdim` on the diagonal, `offset` in the last column) and a
 *  matching qform (identity rotation), as a hand-converted input would carry. */
export function makeNifti2(
  name: string,
  dims: [number, number, number, number],
  data: Float32Array,
  pixdim: [number, number, number] = [1, 1, 1],
  offset: [number, number, number] = [0, 0, 0],
): File {
  const VOX_OFFSET = 544;
  const ab = new ArrayBuffer(VOX_OFFSET + data.length * 4);
  const dv = new DataView(ab);
  const LE = true;
  dv.setInt32(0, 540, LE); // sizeof_hdr
  [0x6e, 0x2b, 0x32, 0x00, 0x0d, 0x0a, 0x1a, 0x0a].forEach((b, i) =>
    dv.setUint8(4 + i, b),
  ); // magic "n+2\0\r\n\032\n"
  dv.setInt16(12, 16, LE); // datatype = DT_FLOAT32
  dv.setInt16(14, 32, LE); // bitpix
  const dim = [dims[3] > 1 ? 4 : 3, dims[0], dims[1], dims[2], dims[3], 1, 1, 1];
  dim.forEach((d, i) => dv.setBigInt64(16 + 8 * i, BigInt(d), LE));
  [1, ...pixdim, 1, 1, 1, 1].forEach((p, i) => dv.setFloat64(104 + 8 * i, p, LE));
  dv.setBigInt64(168, BigInt(VOX_OFFSET), LE); // vox_offset
  dv.setFloat64(176, 1, LE); // scl_slope
  dv.setInt32(344, 1, LE); // qform_code
  dv.setInt32(348, 2, LE); // sform_code
  offset.forEach((o, i) => dv.setFloat64(376 + 8 * i, o, LE)); // qoffset_x/y/z
  for (let r = 0; r < 3; r++) {
    dv.setFloat64(400 + 32 * r + 8 * r, pixdim[r], LE); // srow diagonal
    dv.setFloat64(400 + 32 * r + 24, offset[r], LE); // srow offset
  }
  dv.setInt32(500, 10, LE); // xyzt_units = mm + s
  new Float32Array(ab, VOX_OFFSET, data.length).set(data);
  return new File([ab], name, { type: "application/octet-stream" });
}

/** A `File` stub for classifier tests, which only ever read `.name`. */
export function named(name: string): File {
  return new File([new Uint8Array(0)], name);
}

/** Ramp of `n` values, handy as deterministic voxel data. */
export function ramp(n: number, scale = 1): Float32Array {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = (i + 1) * scale;
  return a;
}

/** Pearson correlation, for the parity-style assertions. */
export function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return num / Math.sqrt(da * db);
}
