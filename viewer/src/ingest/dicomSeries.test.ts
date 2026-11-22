import { describe, it, expect } from "vitest";
import {
  dicomSeriesStem,
  groupDicomSeries,
  orderForDisplay,
} from "./dicomSeries";
import { named } from "../testing/fixtures";

const P = "bipolar_PNOn_Research_v4_long_CLEAR-SWI_v3";

describe("dicomSeriesStem", () => {
  it("strips the ICE prefix and the trailing global image index", () => {
    expect(dicomSeriesStem(`EnhancedMRImage_${P}_Aspire_M_00012.dcm`)).toBe(
      `${P}_Aspire_M`,
    );
  });

  it("keeps digits that belong to the description", () => {
    // `v3` and `_16ME` are part of the SeriesDescription; only the trailing
    // _NNNNN counter is an index.
    expect(dicomSeriesStem("EnhancedMRImage_gre_16ME_v3_CLEAR-SWI_00007.dcm")).toBe(
      "gre_16ME_v3_CLEAR-SWI",
    );
  });
});

describe("groupDicomSeries", () => {
  it("gathers every echo of a series under one stem", () => {
    // The trailing index is a GLOBAL counter, so echoes of one series are not
    // contiguous and do not start at 1. Grouping must key on the description.
    const files = [
      named(`EnhancedMRImage_${P}_Aspire_M_00001.dcm`),
      named(`EnhancedMRImage_${P}_Aspire_P_00002.dcm`),
      named(`EnhancedMRImage_${P}_Aspire_M_00004.dcm`),
      named(`EnhancedMRImage_${P}_Aspire_M_00007.dcm`),
    ];
    const series = groupDicomSeries(files);
    expect(series).toHaveLength(2);
    const mag = series.find((s) => s.stem.endsWith("_Aspire_M"));
    expect(mag?.files).toHaveLength(3);
  });

  it("classifies each series from its name", () => {
    const series = groupDicomSeries([
      named(`EnhancedMRImage_${P}_CLEAR-SWI_00003.dcm`),
    ]);
    expect(series[0].kind?.id).toBe("clearswi");
  });
});

describe("orderForDisplay", () => {
  it("puts the CLEAR-SWI series first so it is what renders first", () => {
    const series = groupDicomSeries([
      named(`EnhancedMRImage_${P}_Aspire_M_00001.dcm`),
      named(`EnhancedMRImage_${P}_Romeo_B0_00002.dcm`),
      named(`EnhancedMRImage_${P}_CLEAR-SWI_00003.dcm`),
    ]);
    expect(orderForDisplay(series)[0].kind?.id).toBe("clearswi");
  });

  it("falls back to the mIP, then the CLEAR-SWI magnitude", () => {
    const noSwi = groupDicomSeries([
      named(`EnhancedMRImage_${P}_Aspire_M_00001.dcm`),
      named(`EnhancedMRImage_${P}_CLEAR-SWI_mIP_00002.dcm`),
    ]);
    expect(orderForDisplay(noSwi)[0].kind?.id).toBe("clearswi_mip");
  });

  it("otherwise leads with the smallest series, for a quick first paint", () => {
    const series = groupDicomSeries([
      named(`EnhancedMRImage_${P}_Aspire_M_00001.dcm`),
      named(`EnhancedMRImage_${P}_Aspire_M_00002.dcm`),
      named(`EnhancedMRImage_${P}_Romeo_Mask_00003.dcm`),
    ]);
    expect(orderForDisplay(series)[0].stem).toBe(`${P}_Romeo_Mask`);
  });

  it("keeps every series, and loses none to reordering", () => {
    const files = ["CLEAR-SWI", "Aspire_M", "Romeo_B0", "M0"].map((s, i) =>
      named(`EnhancedMRImage_${P}_${s}_0000${i}.dcm`),
    );
    const series = groupDicomSeries(files);
    const ordered = orderForDisplay(series);
    expect(ordered).toHaveLength(series.length);
    expect(new Set(ordered.map((s) => s.stem))).toEqual(
      new Set(series.map((s) => s.stem)),
    );
  });

  it("is a no-op for a single series", () => {
    const one = groupDicomSeries([named(`EnhancedMRImage_${P}_CLEAR-SWI_1.dcm`)]);
    expect(orderForDisplay(one)).toEqual(one);
  });
});

// A SCANNER export, not an offline recon run: one folder per series, files inside
// named by index only. Modelled on a scanner export of clearswi_3_3_3_PNAC,
// which failed to load when grouping keyed on the filename alone.
function scannerFile(seriesDir: string, index: number): File {
  const f = new File([new Uint8Array(0)], `${index}.dcm`);
  Object.defineProperty(f, "webkitRelativePath", {
    value: `clearswi_3_3_3_PNAC/p_clearswi_x/ANON_Head_x/${seriesDir}/${index}.dcm`,
  });
  return f;
}

describe("scanner export layout (folder-per-series)", () => {
  const SERIES = [
    "clearswi_gre_3_3_3_CLEAR-SWI_29_MR",
    "clearswi_gre_3_3_3_Aspire_M_30_MR",
    "clearswi_gre_3_3_3_Romeo_B0_23_MR",
  ];
  const files = SERIES.flatMap((s) => [1, 2, 3].map((i) => scannerFile(s, i)));

  it("groups by FOLDER, not by the index filename", () => {
    const series = groupDicomSeries(files);
    expect(series).toHaveLength(3);
    for (const s of series) expect(s.files).toHaveLength(3);
  });

  it("does not merge different series that share a filename", () => {
    // Every series has a 1.dcm. Keying on the filename put all of them in one
    // group and split each real series across three conversion calls.
    const series = groupDicomSeries(files);
    expect(series.map((s) => s.stem).sort()).toEqual([...SERIES].sort());
  });

  it("classifies from the folder name so CLEAR-SWI still leads", () => {
    const ordered = orderForDisplay(groupDicomSeries(files));
    expect(ordered[0].kind?.id).toBe("clearswi");
  });

  it("keeps two folders with the same series name separate", () => {
    const a = scannerFile("run_a/CLEAR-SWI_1_MR", 1);
    const b = scannerFile("run_b/CLEAR-SWI_1_MR", 1);
    expect(groupDicomSeries([a, b])).toHaveLength(2);
  });

  it("still handles the flat offline-recon layout", () => {
    // Regression guard: the fix must not break the layout it was written for.
    const flat = groupDicomSeries([
      named(`EnhancedMRImage_${P}_CLEAR-SWI_00003.dcm`),
      named(`EnhancedMRImage_${P}_Aspire_M_00001.dcm`),
      named(`EnhancedMRImage_${P}_Aspire_M_00004.dcm`),
    ]);
    expect(flat).toHaveLength(2);
    expect(orderForDisplay(flat)[0].kind?.id).toBe("clearswi");
  });
});
