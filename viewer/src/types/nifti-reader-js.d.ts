// Minimal ambient typing for nifti-reader-js (0.8.0 ships no .d.ts). We only
// use a small slice of the API; everything else is intentionally loose.
declare module "nifti-reader-js" {
  export interface NIFTI1 {
    dims: number[];
    pixDims: number[];
    datatypeCode: number;
    numBitsPerVoxel: number;
    scl_slope: number;
    scl_inter: number;
    cal_min: number;
    cal_max: number;
    vox_offset: number;
    littleEndian: boolean;
    affine: number[][];
    dim_info: number;
    intent_p1: number;
    intent_p2: number;
    intent_p3: number;
    intent_code: number;
    slice_start: number;
    slice_end: number;
    slice_code: number;
    xyzt_units: number;
    slice_duration: number;
    toffset: number;
    description: string;
    aux_file: string;
    intent_name: string;
    qform_code: number;
    sform_code: number;
    quatern_b: number;
    quatern_c: number;
    quatern_d: number;
    qoffset_x: number;
    qoffset_y: number;
    qoffset_z: number;
    [key: string]: unknown;
  }
  export function isCompressed(data: ArrayBuffer): boolean;
  export function decompress(data: ArrayBuffer): ArrayBuffer;
  export function isNIFTI(data: ArrayBuffer): boolean;
  export function isNIFTI1(data: ArrayBuffer): boolean;
  export function isNIFTI2(data: ArrayBuffer): boolean;
  export function readHeader(data: ArrayBuffer): NIFTI1;
  export function readImage(header: NIFTI1, data: ArrayBuffer): ArrayBuffer;
}
