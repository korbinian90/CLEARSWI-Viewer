import { describe, it, expect } from "vitest";
import * as nifti from "nifti-reader-js";
import { concatEchoesToNifti, encodeNifti1, makeNiftiFile, parseNifti } from "./nifti";
import { makeNifti2, makeRawNifti, makeTestNifti, ramp } from "../testing/fixtures";

describe("parseNifti", () => {
  it("reads dims, voxel count and scaled float data", async () => {
    const data = ramp(2 * 3 * 4);
    const vol = await parseNifti(makeTestNifti("v.nii", [2, 3, 4, 1], data));
    expect(vol.dims.slice(0, 4)).toEqual([2, 3, 4, 1]);
    expect(vol.nxyz).toBe(24);
    expect([...vol.data]).toEqual([...data]);
  });

  it("reads a 4D multi-echo volume", async () => {
    const data = ramp(2 * 2 * 2 * 3);
    const vol = await parseNifti(makeTestNifti("v.nii", [2, 2, 2, 3], data));
    expect(vol.dims[3]).toBe(3);
    expect(vol.nxyz).toBe(8);
    expect(vol.data.length).toBe(24);
  });

  it("applies scl_slope / scl_inter, the ICE phase-rescaling path", async () => {
    // dcm2niix carries the DICOM RescaleSlope/Intercept into the header rather
    // than baking it into the voxels; the reader's contract is scaled Float32.
    // Slope/intercept chosen to be exactly representable in float32.
    const raw = Int16Array.from([0, 1000, 2000, -1000]);
    const vol = await parseNifti(
      makeRawNifti("p.nii", [4, 1, 1, 1], raw, {
        datatype: 4,
        sclSlope: 0.5,
        sclInter: -2,
      }),
    );
    expect([...vol.data]).toEqual([-2, 498, 998, -502]);
  });

  it("treats scl_slope 0 as 'no scaling', per the NIfTI spec", async () => {
    const raw = Int16Array.from([5, 10]);
    const vol = await parseNifti(
      makeRawNifti("p.nii", [2, 1, 1, 1], raw, { datatype: 4, sclSlope: 0 }),
    );
    expect([...vol.data]).toEqual([5, 10]);
  });

  it.each([
    ["uint8", 2, Uint8Array.from([1, 200])],
    ["int16", 4, Int16Array.from([-5, 3000])],
    ["int32", 8, Int32Array.from([-7, 70000])],
    ["float64", 64, Float64Array.from([0.5, -1.25])],
    ["int8", 256, Int8Array.from([-8, 100])],
    ["uint16", 512, Uint16Array.from([9, 60000])],
    ["uint32", 768, Uint32Array.from([11, 4000000])],
  ])("reads %s voxel data", async (_name, code, raw) => {
    const vol = await parseNifti(
      makeRawNifti("v.nii", [2, 1, 1, 1], raw, { datatype: code as number }),
    );
    expect([...vol.data]).toEqual([...raw].map(Number));
  });

  it("rejects a file that is not a NIfTI, naming it", async () => {
    const bad = makeRawNifti("garbage.nii", [2, 1, 1, 1], [1, 2], {
      breakMagic: true,
    });
    await expect(parseNifti(bad)).rejects.toThrow(/garbage\.nii/);
  });
});

describe("encodeNifti1 / makeNiftiFile", () => {
  it("round-trips a recomputed volume through the writer and reader", async () => {
    const dims: [number, number, number] = [3, 3, 2];
    const src = await parseNifti(makeTestNifti("src.nii", [3, 3, 2, 1], ramp(18)));
    const recomputed = Float32Array.from({ length: 18 }, (_, i) => i * 0.5 - 3);
    const out = await parseNifti(makeNiftiFile(src, recomputed, dims, "out"));
    expect(out.dims.slice(0, 4)).toEqual([3, 3, 2, 1]);
    for (let i = 0; i < recomputed.length; i++) {
      expect(out.data[i]).toBeCloseTo(recomputed[i], 5);
    }
  });

  it("collapses a 4D source header to a single 3D volume", async () => {
    const src = await parseNifti(makeTestNifti("src.nii", [2, 2, 2, 4], ramp(32)));
    const out = await parseNifti(
      makeNiftiFile(src, new Float32Array(8), [2, 2, 2], "collapsed"),
    );
    expect(out.dims[3]).toBe(1);
    expect(out.data.length).toBe(8);
  });

  it("preserves the source geometry (srow) so the result stays aligned", async () => {
    const src = await parseNifti(makeTestNifti("src.nii", [2, 2, 2, 1], ramp(8)));
    const ab = encodeNifti1(src, new Float32Array(8), [2, 2, 2]);
    const dv = new DataView(ab);
    const srcDv = new DataView(src.headerBytes.buffer, src.headerBytes.byteOffset);
    for (const off of [280, 296, 300, 316, 320, 324]) {
      expect(dv.getFloat32(off, true)).toBeCloseTo(srcDv.getFloat32(off, true), 6);
    }
  });

  it("appends .nii when the caller omits it", () => {
    const geomPromise = parseNifti(makeTestNifti("s.nii", [1, 1, 1, 1], ramp(1)));
    return geomPromise.then((geom) => {
      expect(makeNiftiFile(geom, new Float32Array(1), [1, 1, 1], "x").name).toBe(
        "x.nii",
      );
      expect(makeNiftiFile(geom, new Float32Array(1), [1, 1, 1], "y.nii").name).toBe(
        "y.nii",
      );
    });
  });
});

describe("NIfTI-2 sources", () => {
  const pixdim: [number, number, number] = [2, 3, 4];
  const offset: [number, number, number] = [-10, 20, -30];
  const expectedAffine = [
    [2, 0, 0, -10],
    [0, 3, 0, 20],
    [0, 0, 4, -30],
    [0, 0, 0, 1],
  ];

  it("reads voxels and spacing from a NIfTI-2 file", async () => {
    const vol = await parseNifti(makeNifti2("m.nii", [2, 2, 2, 1], ramp(8), pixdim, offset));
    expect(vol.dims).toEqual([2, 2, 2, 1]);
    expect(Array.from(vol.data)).toEqual(Array.from(ramp(8)));
    expect(vol.pixdimMm).toEqual([2, 3, 4]);
  });

  it("keeps the NIfTI-2 geometry in a recomputed NIfTI-1 volume", async () => {
    const src = await parseNifti(makeNifti2("m.nii", [2, 2, 2, 3], ramp(24), pixdim, offset));
    const ab = encodeNifti1(src, ramp(8, 0.5), [2, 2, 2]);
    expect(nifti.isNIFTI1(ab)).toBe(true);
    const h = nifti.readHeader(ab) as nifti.NIFTI1;
    expect(h.dims.slice(0, 4)).toEqual([3, 2, 2, 2]);
    expect(h.pixDims.slice(1, 4)).toEqual([2, 3, 4]);
    expect(h.sform_code).toBe(2);
    expect(h.qform_code).toBe(1);
    expect([h.qoffset_x, h.qoffset_y, h.qoffset_z]).toEqual(offset);
    expect(h.xyzt_units).toBe(10);
    expect(h.affine).toEqual(expectedAffine);
    const back = await parseNifti(new File([ab], "r.nii"));
    expect(Array.from(back.data)).toEqual(Array.from(ramp(8, 0.5)));
    expect(back.pixdimMm).toEqual([2, 3, 4]);
  });

  it("keeps the NIfTI-2 geometry when stacking echoes", async () => {
    const dims: [number, number, number, number] = [2, 2, 2, 1];
    const echoes = [1, 2].map((e) =>
      makeNifti2(`e${e}.nii`, dims, ramp(8, e), pixdim, offset),
    );
    const vol = await parseNifti(await concatEchoesToNifti(echoes, "s.nii"));
    expect(vol.dims).toEqual([2, 2, 2, 2]);
    expect(Array.from(vol.data.subarray(8))).toEqual(Array.from(ramp(8, 2)));
    expect(vol.pixdimMm).toEqual([2, 3, 4]);
    const h = nifti.readHeader(vol.headerBytes.slice().buffer) as nifti.NIFTI1;
    expect(h.affine).toEqual(expectedAffine);
  });

  it("refuses a NIfTI-2 dimension that a NIfTI-1 header cannot hold", async () => {
    const wide = makeNifti2("w.nii", [40000, 1, 1, 1], new Float32Array(40000), pixdim);
    await expect(parseNifti(wide)).rejects.toThrow(/w\.nii.*NIfTI-1/);
  });
});

describe("concatEchoesToNifti", () => {
  it("stacks single-volume echoes into one 4D volume in order", async () => {
    const dims: [number, number, number, number] = [2, 2, 2, 1];
    const echoes = [
      makeTestNifti("e1.nii", dims, Float32Array.from({ length: 8 }, () => 1)),
      makeTestNifti("e2.nii", dims, Float32Array.from({ length: 8 }, () => 2)),
      makeTestNifti("e3.nii", dims, Float32Array.from({ length: 8 }, () => 3)),
    ];
    const stacked = await concatEchoesToNifti(echoes, "series.nii");
    expect(stacked.name).toBe("series.nii");

    const vol = await parseNifti(stacked);
    expect(vol.dims.slice(0, 5)).toEqual([2, 2, 2, 3]);
    expect(vol.nxyz).toBe(8);
    expect(vol.data.length).toBe(24);
    // Echo e occupies [e*nxyz, (e+1)*nxyz) and keeps its exact voxels.
    for (let e = 0; e < 3; e++) {
      for (let s = 0; s < 8; s++) expect(vol.data[e * 8 + s]).toBe(e + 1);
    }
  });

  it("passes a single echo through as a 3D volume", async () => {
    const one = makeTestNifti("e1.nii", [2, 2, 2, 1], ramp(8));
    const vol = await parseNifti(await concatEchoesToNifti([one], "single.nii"));
    expect(vol.nxyz).toBe(8);
    expect([...vol.data]).toEqual([...ramp(8)]);
  });

  it("returns the very same File for a single echo (no re-encode)", async () => {
    const one = makeTestNifti("e1.nii", [2, 2, 2, 1], ramp(8));
    expect(await concatEchoesToNifti([one], "single.nii")).toBe(one);
  });

  it("preserves the source datatype and scaling rather than re-encoding", async () => {
    // The whole point of stacking raw bytes: no rescale, no precision loss.
    const mk = (n: string, v: number[]) =>
      makeRawNifti(n, [2, 1, 1, 1], Int16Array.from(v), {
        datatype: 4,
        sclSlope: 0.5,
        sclInter: 1,
      });
    const stacked = await concatEchoesToNifti([mk("e1.nii", [2, 4]), mk("e2.nii", [6, 8])], "s.nii");
    const vol = await parseNifti(stacked);
    expect(vol.dims[3]).toBe(2);
    expect([...vol.data]).toEqual([2, 3, 4, 5]); // v * 0.5 + 1
  });

  it("refuses to stack echoes that differ in size", async () => {
    const a = makeTestNifti("e1.nii", [2, 2, 2, 1], ramp(8));
    const b = makeTestNifti("e2.nii", [2, 2, 1, 1], ramp(4));
    await expect(concatEchoesToNifti([a, b], "bad.nii")).rejects.toThrow(
      /differ in size\/datatype/,
    );
  });

  it("refuses to stack echoes that differ in datatype", async () => {
    const a = makeRawNifti("e1.nii", [2, 1, 1, 1], Int16Array.from([1, 2]), {
      datatype: 4,
    });
    const b = makeRawNifti("e2.nii", [2, 1, 1, 1], Int32Array.from([1, 2]), {
      datatype: 8,
    });
    await expect(concatEchoesToNifti([a, b], "bad.nii")).rejects.toThrow(
      /differ in size\/datatype/,
    );
  });

  it("rejects an empty list", async () => {
    await expect(concatEchoesToNifti([], "none.nii")).rejects.toThrow(/no files/);
  });

  it("rejects a non-NIfTI among the echoes, naming it", async () => {
    const a = makeTestNifti("e1.nii", [2, 1, 1, 1], ramp(2));
    const b = makeRawNifti("junk.nii", [2, 1, 1, 1], [1, 2], { breakMagic: true });
    await expect(concatEchoesToNifti([a, b], "bad.nii")).rejects.toThrow(/junk\.nii/);
  });
});
