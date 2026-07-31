import { describe, it, expect } from "vitest";
import {
  CLEARSWI_DCM2NIIX_ARGS,
  isDicomName,
  parseSidecar,
  stackEchoes,
} from "./dcm2niix";
import { parseNifti } from "./nifti";
import { makeTestNifti, named } from "../testing/fixtures";
import type { DicomMeta } from "./classify";

describe("isDicomName", () => {
  it("accepts .dcm and .dicom, case-insensitively", () => {
    for (const n of ["a.dcm", "a.DCM", "a.dicom", "a.DICOM"]) {
      expect(isDicomName(n)).toBe(true);
    }
  });

  it("rejects the raw ICE dumps that sit beside the DICOMs", () => {
    // dcm2niix cannot read these and they must not reach the converter.
    for (const n of ["raw_ima", "rawdump", "a.hdr", "a.ima", "a.nii"]) {
      expect(isDicomName(n)).toBe(false);
    }
  });
});

describe("CLEARSWI_DCM2NIIX_ARGS", () => {
  it("asks for BIDS sidecars and SeriesDescription naming", () => {
    expect(CLEARSWI_DCM2NIIX_ARGS).toEqual(["-b", "y", "-f", "%d"]);
  });

  it("does not pass -m y, whose 4D merge re-hands the x-axis", () => {
    expect(CLEARSWI_DCM2NIIX_ARGS).not.toContain("-m");
  });
});

describe("stackEchoes", () => {
  const dims: [number, number, number, number] = [2, 2, 2, 1];
  const echo = (name: string, fill: number) =>
    makeTestNifti(name, dims, Float32Array.from({ length: 8 }, () => fill));

  it("merges _e<N> siblings into one 4D volume named without the echo tag", async () => {
    const files = [
      echo("proto_Aspire_M_e2.nii", 2),
      echo("proto_Aspire_M_e1.nii", 1),
      echo("proto_Aspire_M_e3.nii", 3),
    ];
    const { files: out } = await stackEchoes(files);
    expect(out.map((f) => f.name)).toEqual(["proto_Aspire_M.nii"]);

    const vol = await parseNifti(out[0]);
    expect(vol.dims[3]).toBe(3); // echo count
    // Sorted into echo order regardless of input order.
    for (let e = 0; e < 3; e++) expect(vol.data[e * 8]).toBe(e + 1);
  });

  it("keeps magnitude and _ph phase of one series apart", async () => {
    const files = [
      echo("proto_Aspire_P_e1_ph.nii", 1),
      echo("proto_Aspire_P_e2_ph.nii", 2),
      echo("proto_Aspire_M_e1.nii", 5),
      echo("proto_Aspire_M_e2.nii", 6),
    ];
    const { files: out } = await stackEchoes(files);
    expect(out.map((f) => f.name).sort()).toEqual([
      "proto_Aspire_M.nii",
      "proto_Aspire_P_ph.nii",
    ]);
  });

  it("groups _real / _imaginary parts separately too", async () => {
    const files = [
      echo("proto_Qmetric_e1_real.nii", 1),
      echo("proto_Qmetric_e2_real.nii", 2),
    ];
    const { files: out } = await stackEchoes(files);
    expect(out.map((f) => f.name)).toEqual(["proto_Qmetric_real.nii"]);
  });

  it("passes a single-echo series through unchanged", async () => {
    // dcm2niix still tags a lone volume (e.g. `_M0_e6`); it must not be renamed.
    const files = [echo("proto_M0_e6.nii", 1), echo("proto_Romeo_B0_ph.nii", 2)];
    const { files: out } = await stackEchoes(files);
    expect(out.map((f) => f.name).sort()).toEqual([
      "proto_M0_e6.nii",
      "proto_Romeo_B0_ph.nii",
    ]);
  });

  it("passes through names with no echo tag at all", async () => {
    const files = [echo("proto_EchoCombined.nii", 1)];
    const { files: out } = await stackEchoes(files);
    expect(out.map((f) => f.name)).toEqual(["proto_EchoCombined.nii"]);
  });

  it("carries echo 1's sidecar onto the stacked 4D output", async () => {
    const files = [echo("proto_Aspire_M_e1.nii", 1), echo("proto_Aspire_M_e2.nii", 2)];
    const sidecars = new Map<string, DicomMeta>([
      ["proto_Aspire_M_e1", { echoNumber: 1, seriesDescription: "proto_Aspire_M" }],
      ["proto_Aspire_M_e2", { echoNumber: 2, seriesDescription: "proto_Aspire_M" }],
    ]);
    const { meta } = await stackEchoes(files, sidecars);
    expect(meta.get("proto_Aspire_M.nii")?.echoNumber).toBe(1);
  });

  it("keys the returned metadata by the post-stack filename", async () => {
    const files = [echo("proto_EchoCombined.nii", 1)];
    const sidecars = new Map<string, DicomMeta>([
      ["proto_EchoCombined", { seriesDescription: "proto_EchoCombined" }],
    ]);
    const { meta } = await stackEchoes(files, sidecars);
    expect([...meta.keys()]).toEqual(["proto_EchoCombined.nii"]);
  });

  it("returns nothing for an empty selection", async () => {
    const { files: out, meta } = await stackEchoes([]);
    expect(out).toEqual([]);
    expect(meta.size).toBe(0);
  });

  it("leaves a file with no sidecar out of the metadata map", async () => {
    const { meta } = await stackEchoes([echo("proto_EchoCombined.nii", 1)]);
    expect(meta.size).toBe(0);
  });
});

describe("parseSidecar", () => {
  const sidecar = (obj: unknown) =>
    new File([JSON.stringify(obj)], "s.json", { type: "application/json" });

  it("reads the fields the classifier uses", async () => {
    // Shape taken from a real dcm2niix v1.0.20240202 sidecar.
    const m = await parseSidecar(
      sidecar({
        ImageType: ["ORIGINAL", "PRIMARY", "M", "NONE"],
        SeriesDescription: "bipolar_PNOn_Research_v4_long_CLEAR-SWI_v3_Aspire_M",
        ProtocolName: "bipolar_PNOn_Research_v4_long_CLEAR-SWI_v3",
        EchoTime: 0.006,
        EchoNumber: 1,
        SeriesNumber: 428560265,
        Manufacturer: "Siemens",
      }),
    );
    expect(m.imageType).toEqual(["ORIGINAL", "PRIMARY", "M", "NONE"]);
    expect(m.protocolName).toBe("bipolar_PNOn_Research_v4_long_CLEAR-SWI_v3");
    expect(m.echoNumber).toBe(1);
    expect(m.seriesNumber).toBe(428560265);
  });

  it("leaves absent fields undefined rather than inventing them", async () => {
    const m = await parseSidecar(sidecar({ Modality: "MR" }));
    expect(m.imageType).toBeUndefined();
    expect(m.seriesDescription).toBeUndefined();
    expect(m.protocolName).toBeUndefined();
  });

  it("coerces ImageType entries to strings", async () => {
    const m = await parseSidecar(sidecar({ ImageType: ["M", 2, null] }));
    expect(m.imageType).toEqual(["M", "2", "null"]);
  });

  it("rejects fields of the wrong type instead of passing them through", async () => {
    const m = await parseSidecar(
      sidecar({ ImageType: "M", SeriesDescription: 42, EchoTime: "0.006" }),
    );
    expect(m.imageType).toBeUndefined();
    expect(m.seriesDescription).toBeUndefined();
    expect(m.echoTime).toBeUndefined();
  });

  it("returns an empty meta on malformed JSON, so ingest never breaks", async () => {
    const bad = new File(["{not json"], "s.json");
    expect(await parseSidecar(bad)).toEqual({});
  });
});

describe("ingest wiring", () => {
  it("splits a picked folder into DICOM and NIfTI the way App.svelte does", () => {
    const picked = [
      named("a.dcm"),
      named("b.nii"),
      named("c.nii.gz"),
      named("settings_swi.txt"),
      named("raw_ima"),
    ];
    expect(picked.filter((f) => isDicomName(f.name)).map((f) => f.name)).toEqual([
      "a.dcm",
    ]);
    expect(
      picked.filter((f) => /\.nii(\.gz)?$/i.test(f.name)).map((f) => f.name),
    ).toEqual(["b.nii", "c.nii.gz"]);
  });
});
