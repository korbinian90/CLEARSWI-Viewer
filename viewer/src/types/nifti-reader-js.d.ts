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
    [key: string]: unknown;
  }
  export function isCompressed(data: ArrayBuffer): boolean;
  export function decompress(data: ArrayBuffer): ArrayBuffer;
  export function isNIFTI(data: ArrayBuffer): boolean;
  export function isNIFTI1(data: ArrayBuffer): boolean;
  export function readHeader(data: ArrayBuffer): NIFTI1;
  export function readImage(header: NIFTI1, data: ArrayBuffer): ArrayBuffer;
}
