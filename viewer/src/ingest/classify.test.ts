import { describe, it, expect } from "vitest";
import {
  classify,
  classifyWithMeta,
  detectJuliaWritesteps,
  matchKind,
  relaxationFromImageType,
  strengthFromImageType,
  OUTPUT_CATALOG,
  OUTPUT_GROUPS,
  OUTPUT_UNITS,
  unitsFor,
  wantsColorbar,
  type DicomMeta,
} from "./classify";
import { selectRecomputeInputs } from "./recomputeInputs";
import { named } from "../testing/fixtures";

/** id of the kind a stem matches, or null. */
const idOf = (stem: string) => matchKind(stem)?.id ?? null;

/** Run classify() over bare stems and index the result by stem. */
function classifyStems(
  stems: string[],
  meta?: Record<string, DicomMeta>,
  selection?: string[],
): Map<string, string | null> {
  const files = stems.map((s) => named(`${s}.nii`));
  const metaMap = meta
    ? new Map(Object.entries(meta).map(([k, v]) => [`${k}.nii`, v]))
    : undefined;
  const res = classify(
    files,
    metaMap,
    selection ? selection.map(named) : undefined,
  );
  return new Map(res.map((r) => [r.stem, r.kind?.id ?? null]));
}

/** Catalogue ids claimed by more than one file. */
function collisions(byStem: Map<string, string | null>): string[] {
  const seen = new Map<string, number>();
  for (const id of byStem.values()) {
    if (id) seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
}

// ---------------------------------------------------------------------------

describe("catalogue integrity", () => {
  it("has unique ids", () => {
    const ids = OUTPUT_CATALOG.map((k) => k.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("has unique exact names across kinds", () => {
    const seen = new Map<string, string>();
    for (const k of OUTPUT_CATALOG) {
      for (const e of k.exact ?? []) {
        expect(seen.has(e), `"${e}" claimed by ${seen.get(e)} and ${k.id}`).toBe(
          false,
        );
        seen.set(e, k.id);
      }
    }
  });

  it("normalizes its own patterns and exact names (lowercase, no dashes)", () => {
    for (const k of OUTPUT_CATALOG) {
      for (const p of [...k.patterns, ...(k.exact ?? [])]) {
        expect(p, `${k.id}: "${p}"`).toBe(p.toLowerCase().replace(/-/g, "_"));
      }
    }
  });

  it("exposes groups in catalogue order without duplicates", () => {
    expect(OUTPUT_GROUPS).toEqual([...new Set(OUTPUT_GROUPS)]);
    expect(OUTPUT_GROUPS.length).toBeGreaterThan(1);
  });
});

describe("matchKind", () => {
  it("is case- and separator-insensitive", () => {
    expect(idOf("proto_Aspire_M")).toBe("combined_mag");
    expect(idOf("PROTO-ASPIRE-M")).toBe("combined_mag");
    expect(idOf("proto_aspire_m")).toBe("combined_mag");
  });

  it("lets the rightmost postfix beat a keyword in the protocol prefix", () => {
    // The whole point: every series here starts with the CLEAR-SWI protocol.
    expect(idOf("EnhancedMRImage_CLEAR-SWI_Aspire_M")).toBe("combined_mag");
    expect(idOf("EnhancedMRImage_CLEAR-SWI_Romeo_B0")).toBe("romeo_b0");
    expect(idOf("EnhancedMRImage_CLEAR-SWI_CLEAR-SWI")).toBe("clearswi");
  });

  it("prefers the longer pattern at the same offset", () => {
    expect(idOf("proto_CLEAR-SWI_mag")).toBe("clearswi_mag");
    expect(idOf("proto_CLEAR-SWI_mIP")).toBe("clearswi_mip");
    expect(idOf("proto_CLEAR-SWI_phasemask")).toBe("clearswi_phasemask");
    expect(idOf("proto_CLEAR-SWI")).toBe("clearswi");
  });

  it("matches CLEAR-SWI.jl bare stems exactly", () => {
    expect(idOf("swi_final")).toBe("clearswi");
    expect(idOf("swimag")).toBe("clearswi_mag");
    expect(idOf("swiphase")).toBe("clearswi_phasemask");
    expect(idOf("sensitivity")).toBe("sensitivity");
    expect(idOf("maskforphase")).toBe("phase_brain_mask");
    expect(idOf("sensitivity_corrected_mag")).toBe("sensitivity_corrected_mag");
    expect(idOf("unwrappedphase")).toBe("julia_unwrapped_phase");
    expect(idOf("lapunwrapped")).toBe("laplacian");
    expect(idOf("filteredphase")).toBe("julia_filtered_phase_echoes");
    expect(idOf("mip_final")).toBe("clearswi_mip");
    expect(idOf("vq")).toBe("voxelquality");
    expect(idOf("vq_mask")).toBe("voxelquality_mask");
    expect(idOf("w_vq")).toBe("weight_vq");
    expect(idOf("w_keepdark")).toBe("weight_keepdark");
  });

  it("distinguishes the two relaxation terms by their full postfix", () => {
    // Named apart at the head on purpose - `_Romeo_KeepDarkWeight` rather than
    // `..._WeightKeepDark` - so tail truncation cannot collapse it into
    // `_Romeo_WeightVq`. Their maximum is a third series.
    expect(idOf("proto_Romeo_WeightVq")).toBe("weight_vq");
    expect(idOf("proto_Romeo_KeepDarkWeight")).toBe("weight_keepdark");
    expect(idOf("proto_Romeo_PhaseTrustWeight")).toBe("phase_trust_weight");
    // And this is what the rename bought: a tail truncated to `_Romeo_Weight`
    // now strictly prefixes exactly ONE catalogue pattern, so it recovers
    // WeightVq instead of being refused as ambiguous. Had the sibling been named
    // `_Romeo_WeightKeepDark` the same tail would have prefixed both and the
    // truncation would have been unresolvable.
    expect(idOf("proto_Romeo_Weight")).toBe("weight_vq");
  });

  it("returns null for a name with no catalogue signal", () => {
    expect(idOf("something_unrelated")).toBeNull();
    expect(idOf("00001")).toBeNull();
  });

  describe("truncated postfix recovery", () => {
    it("recovers a tail that strictly prefixes exactly one pattern", () => {
      // ICE cut `_LaplacianUnwrapped` to `_Laplacia` at the 64-char DICOM limit.
      expect(idOf("Research_v1_long_NE8_G2_Laplacia")).toBe("laplacian");
      expect(idOf("_laplacia")).toBe("laplacian");
    });

    it("never lets a guess beat a full pattern match", () => {
      // `_clear_swi` matches in full, so recovery is not even attempted.
      expect(idOf("proto_CLEAR-SWI")).toBe("clearswi");
      // `_uncorrected_phase` in full, despite `_uncorrected_pha` being a prefix.
      expect(idOf("proto_Uncorrected_Phase")).toBe("uncorrected_phase");
    });

    it("refuses an ambiguous tail rather than guessing", () => {
      // `_sensitivity_` prefixes only one pattern, but `_romeo_` prefixes
      // _romeo_p, _romeo_b0 and _romeo_mask - three different kinds.
      expect(idOf("proto_romeo_")).toBeNull();
    });

    it("refuses a tail shorter than the minimum", () => {
      // `_lap` is only 3 characters after the underscore.
      expect(idOf("proto_lap")).toBeNull();
    });
  });
});

describe("classifyWithMeta", () => {
  const withType = (it: string[]): DicomMeta => ({ imageType: it });

  it("uses the name when it matches, ignoring a bare M/P ImageType", () => {
    // The real SWI is often tagged plain `M`; downgrading it would hide it.
    expect(
      classifyWithMeta(withType(["ORIGINAL", "PRIMARY", "M"]), "proto_CLEAR-SWI")
        ?.id,
    ).toBe("clearswi");
  });

  it("lets a positive ASPIRE/GlobalScaling ImageType override a name-SWI hit", () => {
    expect(
      classifyWithMeta(
        withType(["ORIGINAL", "PRIMARY", "M", "ASPIRE"]),
        "proto_CLEAR-SWI",
      )?.id,
    ).toBe("combined_mag");
    expect(
      classifyWithMeta(
        withType(["ORIGINAL", "PRIMARY", "P", "ASPIRE"]),
        "proto_CLEAR-SWI",
      )?.id,
    ).toBe("combined_phase");
  });

  it("falls back to ImageType when the name matches nothing", () => {
    expect(classifyWithMeta(withType(["M", "SWI"]), "00001")?.id).toBe("clearswi");
    expect(classifyWithMeta(withType(["M", "GLOBALSCALING"]), "00002")?.id).toBe(
      "combined_mag",
    );
    expect(classifyWithMeta(withType(["ORIGINAL", "PRIMARY", "M"]), "00003")?.id).toBe(
      "product_mag",
    );
    expect(classifyWithMeta(withType(["ORIGINAL", "PRIMARY", "P"]), "00004")?.id).toBe(
      "product_phase",
    );
  });

  it("prefers SeriesDescription over the filename stem", () => {
    const meta: DicomMeta = {
      imageType: ["ORIGINAL", "PRIMARY", "M"],
      seriesDescription: "proto_Romeo_Mask",
    };
    expect(classifyWithMeta(meta, "00007")?.id).toBe("romeo_mask");
  });

  it("returns null when neither signal says anything", () => {
    expect(classifyWithMeta({}, "00005")).toBeNull();
  });

  it("strips a known protocol before matching the postfix", () => {
    const protocol = "research_v1_long_clear_swi_v3_ne8_g2";
    const meta: DicomMeta = { imageType: ["ORIGINAL", "PRIMARY", "M"] };
    // Without stripping, the `CLEAR-SWI` in the prefix is the only hit and the
    // series would squat on the SWI's slot.
    expect(
      classifyWithMeta(meta, "Research_v1_long_CLEAR-SWI_v3_NE8_G2_EchoCombined", protocol)
        ?.id,
    ).toBe("echo_combined");
  });
});

describe("classify: ICE DICOM export", () => {
  // A scanner export. The protocol is itself
  // named CLEAR-SWI, and ICE truncated the sensitivity-corrected series to the
  // 64-character DICOM LO limit, eating `I_v3` out of the *prefix*.
  const PROTOCOL = "bipolar_PNOn_Research_v4_long_CLEAR-SWI_v3";
  const SERIES: [string, string[]][] = [
    [PROTOCOL, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_Aspire_M`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_Aspire_P`, ["ORIGINAL", "PRIMARY", "P", "NONE"]],
    [`${PROTOCOL}_Aspire_Qmetric`, ["ORIGINAL", "PRIMARY", "R", "NONE"]],
    [`${PROTOCOL}_Aspire_magCxSum`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_CLEAR-SWI`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_CLEAR-SWI_Mag`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_CLEAR-SWI_mIP`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_CLEAR-SWI_phasemask`, ["ORIGINAL", "PRIMARY", "P", "NONE"]],
    [`${PROTOCOL}_EchoCombined`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_LaplacianUnwrapped`, []],
    [`${PROTOCOL}_M0`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_Romeo_B0`, ["ORIGINAL", "PRIMARY", "P", "NONE"]],
    [`${PROTOCOL}_Romeo_Mask`, ["ORIGINAL", "PRIMARY", "M", "NONE"]],
    [`${PROTOCOL}_Romeo_P`, ["ORIGINAL", "PRIMARY", "P", "NONE"]],
    [`${PROTOCOL}_Uncorrected_Phase`, ["ORIGINAL", "PRIMARY", "P", "NONE"]],
    // 64 chars exactly: the prefix lost `I_v3`.
    [
      "bipolar_PNOn_Research_v4_long_CLEAR-SW_sensitivity_corrected_mag",
      ["ORIGINAL", "PRIMARY", "M", "NONE"],
    ],
  ];

  const meta: Record<string, DicomMeta> = Object.fromEntries(
    SERIES.map(([sd, it]) => [
      sd,
      { imageType: it, seriesDescription: sd, protocolName: PROTOCOL },
    ]),
  );
  const byStem = classifyStems(
    SERIES.map(([sd]) => sd),
    meta,
  );

  it("labels the bare-protocol series the Siemens product magnitude", () => {
    expect(byStem.get(PROTOCOL)).toBe("product_mag");
  });

  it("labels the real SWI as CLEAR-SWI", () => {
    expect(byStem.get(`${PROTOCOL}_CLEAR-SWI`)).toBe("clearswi");
  });

  it("classifies every series with no catalogue-id collisions", () => {
    expect(collisions(byStem)).toEqual([]);
    expect([...byStem.values()].filter((v) => v === null)).toEqual([]);
  });

  it("survives the 64-character truncation of the sensitivity series", () => {
    expect(
      byStem.get("bipolar_PNOn_Research_v4_long_CLEAR-SW_sensitivity_corrected_mag"),
    ).toBe("sensitivity_corrected_mag");
  });

  it("maps each remaining series to its own kind", () => {
    expect(byStem.get(`${PROTOCOL}_Aspire_M`)).toBe("combined_mag");
    expect(byStem.get(`${PROTOCOL}_Aspire_P`)).toBe("combined_phase");
    expect(byStem.get(`${PROTOCOL}_Aspire_Qmetric`)).toBe("qmetric");
    expect(byStem.get(`${PROTOCOL}_Aspire_magCxSum`)).toBe("magofcxsum");
    expect(byStem.get(`${PROTOCOL}_CLEAR-SWI_Mag`)).toBe("clearswi_mag");
    expect(byStem.get(`${PROTOCOL}_CLEAR-SWI_mIP`)).toBe("clearswi_mip");
    expect(byStem.get(`${PROTOCOL}_CLEAR-SWI_phasemask`)).toBe("clearswi_phasemask");
    expect(byStem.get(`${PROTOCOL}_EchoCombined`)).toBe("echo_combined");
    expect(byStem.get(`${PROTOCOL}_LaplacianUnwrapped`)).toBe("laplacian");
    expect(byStem.get(`${PROTOCOL}_M0`)).toBe("m0");
    expect(byStem.get(`${PROTOCOL}_Romeo_B0`)).toBe("romeo_b0");
    expect(byStem.get(`${PROTOCOL}_Romeo_Mask`)).toBe("romeo_mask");
    expect(byStem.get(`${PROTOCOL}_Romeo_P`)).toBe("romeo_p");
    expect(byStem.get(`${PROTOCOL}_Uncorrected_Phase`)).toBe("uncorrected_phase");
  });

  it("gives each production-set series its own kind and recompute role", () => {
    // The four volumes that turn the phase-mask recompute from an approximation
    // into a reproduction. `_Romeo_Estimator_Mask` must not fall
    // into `romeo_mask`'s slot - they are the 0.40 and 0.15 thresholds and are
    // not interchangeable - and `_CLEAR-SWI_relaxation_weight` must not be
    // swallowed by the `_CLEAR-SWI` postfix sitting inside it.
    const stems = [
      `${PROTOCOL}_Romeo_VoxelQuality`,
      `${PROTOCOL}_Romeo_Estimator_Mask`,
      `${PROTOCOL}_Romeo_Mask`,
      `${PROTOCOL}_CLEAR-SWI_relaxation_weight`,
      `${PROTOCOL}_CLEAR-SWI`,
    ];
    const res = classify(stems.map((s) => named(`${s}.nii`)));
    const id = (s: string) => res.find((r) => r.stem === s)?.kind?.id ?? null;
    const role = (s: string) =>
      res.find((r) => r.stem === s)?.kind?.recomputeInput ?? null;

    expect(id(`${PROTOCOL}_Romeo_VoxelQuality`)).toBe("voxelquality");
    expect(id(`${PROTOCOL}_Romeo_Estimator_Mask`)).toBe("romeo_estimator_mask");
    expect(id(`${PROTOCOL}_Romeo_Mask`)).toBe("romeo_mask");
    expect(id(`${PROTOCOL}_CLEAR-SWI_relaxation_weight`)).toBe(
      "clearswi_relaxation_weight",
    );
    expect(id(`${PROTOCOL}_CLEAR-SWI`)).toBe("clearswi");

    expect(role(`${PROTOCOL}_Romeo_VoxelQuality`)).toBe("voxelQuality");
    expect(role(`${PROTOCOL}_Romeo_Estimator_Mask`)).toBe("estimatorMask");
    expect(role(`${PROTOCOL}_Romeo_Mask`)).toBe("displayMask");
    expect(role(`${PROTOCOL}_CLEAR-SWI_relaxation_weight`)).toBe("relaxWeight");
  });

  it("keeps the two relaxation terms and their maximum in separate slots", () => {
    // `_Romeo_PhaseTrustWeight` is the max of the other two. All three ship
    // together and none may squat on another's slot - the viewer needs the terms
    // apart, because a max cannot be undone.
    const stems = [
      `${PROTOCOL}_Romeo_WeightVq`,
      `${PROTOCOL}_Romeo_KeepDarkWeight`,
      `${PROTOCOL}_Romeo_PhaseTrustWeight`,
      `${PROTOCOL}_CLEAR-SWI_relaxation_weight`,
    ];
    const res = classify(stems.map((x) => named(`${x}.nii`)));
    const id = (x: string) => res.find((r) => r.stem === x)?.kind?.id ?? null;
    const role = (x: string) =>
      res.find((r) => r.stem === x)?.kind?.recomputeInput ?? null;
    expect(id(stems[0])).toBe("weight_vq");
    expect(id(stems[1])).toBe("weight_keepdark");
    expect(id(stems[2])).toBe("phase_trust_weight");
    expect(id(stems[3])).toBe("clearswi_relaxation_weight");
    expect(role(stems[0])).toBe("weightVq");
    expect(role(stems[1])).toBe("weightKeepDark");
    expect(role(stems[2])).toBe("phaseTrustWeight");
    expect(new Set(stems.map(id)).size).toBe(4);
  });

  it("survives the truncation that eats the production series' prefixes", () => {
    // Real exports from the long Research protocol: ICE truncates the
    // SeriesDescription to the 64-character DICOM LO limit from the FRONT, so
    // the postfix survives intact and rightmost matching still works.
    const byTrunc = classifyStems([
      "Research_v1_long_CLEAR-SWI_v3_.4x.4x_CLEAR-SWI_relaxation_weight",
      "Research_v1_long_CLEAR-SWI_v3_.4x.4x1.5_TE4_Romeo_Estimator_Mask",
      "Research_v1_long_CLEAR-SWI_v3_.4x.4x1.5_TE4_4_Romeo_VoxelQuality",
      "Research_v1_long_CLEAR-SWI_v3_.4x.4x1.5_TE4__CLEAR-SWI_phasemask",
    ]);
    expect([...byTrunc.values()]).toEqual([
      "clearswi_relaxation_weight",
      "romeo_estimator_mask",
      "voxelquality",
      "clearswi_phasemask",
    ]);
  });

  it("labels a bare-protocol series with ImageType P as the product phase", () => {
    const stems = [PROTOCOL, `${PROTOCOL}_Aspire_M`];
    const m: Record<string, DicomMeta> = {
      [PROTOCOL]: {
        imageType: ["ORIGINAL", "PRIMARY", "P"],
        seriesDescription: PROTOCOL,
        protocolName: PROTOCOL,
      },
      [`${PROTOCOL}_Aspire_M`]: {
        imageType: ["ORIGINAL", "PRIMARY", "M"],
        seriesDescription: `${PROTOCOL}_Aspire_M`,
        protocolName: PROTOCOL,
      },
    };
    expect(classifyStems(stems, m).get(PROTOCOL)).toBe("product_phase");
  });

  it("recovers a postfix the truncation destroyed", () => {
    // Research_v1_long: `_LaplacianUnwrapped` was cut to `_Laplacia`.
    const proto = "Research_v1_long_CLEAR-SWI_v3_.4x.4x1.5_TE4_4_32_NE8_G2";
    const stems = [proto, `${proto}_Laplacia`, `${proto}_CLEAR-SWI`];
    const m = Object.fromEntries(
      stems.map((s) => [
        s,
        {
          imageType: ["ORIGINAL", "PRIMARY", "M"],
          seriesDescription: s,
          protocolName: proto,
        } as DicomMeta,
      ]),
    );
    const res = classifyStems(stems, m);
    expect(res.get(proto)).toBe("product_mag");
    expect(res.get(`${proto}_CLEAR-SWI`)).toBe("clearswi");
    expect(res.get(`${proto}_Laplacia`)).toBe("laplacian");
    expect(collisions(res)).toEqual([]);
  });
});

describe("classify: CLEAR-SWI.jl writesteps folder", () => {
  const STEMS = [
    "combined_mag",
    "combinedphase",
    "filteredphase",
    "maskforphase",
    "sensitivity",
    "sensitivity_corrected_mag",
    "swimag",
    "swiphase",
    "swi_final",
    "unwrappedphase",
  ];

  it("classifies every output and collides with nothing", () => {
    const byStem = classifyStems(STEMS);
    expect([...byStem.values()].filter((v) => v === null)).toEqual([]);
    expect(collisions(byStem)).toEqual([]);
  });

  it("never mistakes a short Julia stem for the Siemens product image", () => {
    const byStem = classifyStems(STEMS);
    expect([...byStem.values()]).not.toContain("product_mag");
    expect([...byStem.values()]).not.toContain("product_phase");
  });

  it("keeps files that ship side by side in separate slots", () => {
    // Regression: `unwrappedphase`/`lapunwrapped` and `maskforphase`/`vq_mask`
    // each shared one catalogue entry. Both pairs occur together in a real
    // voxelquality writesteps folder, and App.svelte's presentMap keeps only the
    // first match - so one volume of each pair was unreachable in the UI.
    const byStem = classifyStems([
      ...STEMS,
      "lapunwrapped",
      "vq",
      "vq_mask",
      "mip_final",
    ]);
    expect(byStem.get("unwrappedphase")).toBe("julia_unwrapped_phase");
    expect(byStem.get("lapunwrapped")).toBe("laplacian");
    expect(byStem.get("maskforphase")).toBe("phase_brain_mask");
    expect(byStem.get("vq_mask")).toBe("voxelquality_mask");
    expect(byStem.get("vq")).toBe("voxelquality");
    expect(collisions(byStem)).toEqual([]);
  });

  it("labels CLEAR-SWI.jl's mIP", () => {
    // `mip_final` is the counterpart of `swi_final` and was going unlabelled.
    expect(classifyStems([...STEMS, "mip_final"]).get("mip_final")).toBe(
      "clearswi_mip",
    );
  });

  it("leaves experiment variants unlabelled rather than guessing", () => {
    // Ad-hoc names from local branch builds must not be forced into a slot,
    // which would displace the real output of that kind.
    const byStem = classifyStems([
      ...STEMS,
      "swi_final_v2",
      "swiphase_ship",
      "reliability_w",
      "smooth",
    ]);
    for (const s of ["swi_final_v2", "swiphase_ship", "reliability_w", "smooth"]) {
      expect(byStem.get(s), s).toBeNull();
    }
    expect(byStem.get("swi_final")).toBe("clearswi");
    expect(collisions(byStem)).toEqual([]);
  });

  it("re-points the two provenance-dependent stems", () => {
    const files = STEMS.map((s) => named(`${s}.nii`));
    const res = classify(files);
    const role = (stem: string) =>
      res.find((r) => r.stem === stem)?.kind?.recomputeInput ?? null;
    // Julia's combinedphase IS the filtered combined field, not ICE's raw phase.
    expect(role("combinedphase")).toBe("filteredPhase");
    // Julia's combined_mag is the 3D echo-combined magnitude, not 4D per-echo.
    expect(role("combined_mag")).toBe("echoCombined");
  });

  it("leaves an ICE folder's roles alone", () => {
    const proto = "proto_CLEAR-SWI";
    const stems = [`${proto}_Aspire_M`, `${proto}_Aspire_P`, `${proto}_EchoCombined`];
    const res = classify(stems.map((s) => named(`${s}.nii`)));
    const role = (stem: string) =>
      res.find((r) => r.stem === stem)?.kind?.recomputeInput ?? null;
    expect(role(`${proto}_Aspire_M`)).toBe("magnitude");
    expect(role(`${proto}_Aspire_P`)).toBe("phase");
    expect(role(`${proto}_EchoCombined`)).toBe("echoCombined");
  });

  it("does not mutate the shared catalogue entry when re-pointing", () => {
    classify(STEMS.map((s) => named(`${s}.nii`)));
    const combinedPhase = OUTPUT_CATALOG.find((k) => k.id === "combined_phase");
    const combinedMag = OUTPUT_CATALOG.find((k) => k.id === "combined_mag");
    expect(combinedPhase?.recomputeInput).toBe("phase");
    expect(combinedMag?.recomputeInput).toBe("magnitude");
  });
});

describe("relaxationFromImageType", () => {
  it("reads the mode ICE tags on the series", () => {
    // dcm2niix splits ImageTypeText on underscores, so both forms occur.
    expect(relaxationFromImageType(["ORIGINAL", "P", "RELAX_2"])).toBe(2);
    expect(relaxationFromImageType(["ORIGINAL", "P", "RELAX", "4"])).toBe(4);
    expect(relaxationFromImageType(["relax_1"])).toBe(1);
  });

  it("refuses anything outside relaxation mode's range", () => {
    expect(relaxationFromImageType(["RELAX_0"])).toBeNull();
    expect(relaxationFromImageType(["RELAX_9"])).toBeNull();
    expect(relaxationFromImageType(["RELAXATION"])).toBeNull();
    expect(relaxationFromImageType(undefined)).toBeNull();
  });

  it("is not confused by the strength token beside it", () => {
    const t = ["ND", "DIS3D", "CLEAR-SWI filter", "STRENGTH", "15", "RELAX", "3"];
    expect(relaxationFromImageType(t)).toBe(3);
    expect(strengthFromImageType(t)).toBe(15);
  });
});

describe("detectJuliaWritesteps", () => {
  it("is decided by settings_swi.txt alone", () => {
    expect(detectJuliaWritesteps([named("settings_swi.txt"), named("swi.nii")])).toBe(
      true,
    );
  });

  it("needs two marker stems, not one", () => {
    expect(detectJuliaWritesteps([named("swiphase.nii")])).toBe(false);
    expect(detectJuliaWritesteps([named("swiphase.nii"), named("swimag.nii")])).toBe(
      true,
    );
  });

  it("says no to an ICE export", () => {
    const proto = "proto_CLEAR-SWI";
    expect(
      detectJuliaWritesteps(
        [`${proto}_Aspire_M`, `${proto}_CLEAR-SWI`, `${proto}_EchoCombined`].map((s) =>
          named(`${s}.nii`),
        ),
      ),
    ).toBe(false);
  });

  it("sees settings_swi.txt only when the raw selection is passed through", () => {
    // Regression: App.svelte filtered to NIfTI before calling classify(), so the
    // decisive marker was invisible and detection silently fell back to stems.
    // `combined_mag` alone is one marker stem, below the two-stem threshold.
    const nifti = ["combined_mag"];
    const withoutSelection = classifyStems(nifti);
    expect(withoutSelection.get("combined_mag")).toBe("combined_mag");

    const files = nifti.map((s) => named(`${s}.nii`));
    const res = classify(files, undefined, [...files, named("settings_swi.txt")]);
    expect(res[0].kind?.recomputeInput).toBe("echoCombined");
  });
});

describe("CLEARSWI.jl viewer_dir folders", () => {
  // What `Options(viewer_dir=...)` writes, plus the README's own output names
  // and the inputs given to CLEARSWI.jl. The library writes no settings_swi.txt.
  const VIEWER_DIR = [
    "combined_mag",
    "sensitivity_corrected_mag",
    "filtered_phase",
    "voxelquality",
    "estimator_mask",
  ];
  const FOLDER = [...VIEWER_DIR, "swi", "mip", "Mag", "Phase"];

  it("is recognised as Julia from its stems alone", () => {
    expect(detectJuliaWritesteps(VIEWER_DIR.map((s) => named(`${s}.nii`)))).toBe(true);
  });

  it("labels every file", () => {
    const byStem = classifyStems(FOLDER);
    expect(Object.fromEntries(byStem)).toEqual({
      combined_mag: "combined_mag",
      sensitivity_corrected_mag: "sensitivity_corrected_mag",
      filtered_phase: "clearswi_filtered_phase",
      voxelquality: "voxelquality",
      estimator_mask: "romeo_estimator_mask",
      swi: "clearswi",
      mip: "clearswi_mip",
      Mag: "input_mag_echoes",
      Phase: "input_phase_echoes",
    });
  });

  it("takes the 4D input as the magnitude, not the 3D combined_mag", () => {
    const res = classify(FOLDER.map((s) => named(`${s}.nii`)));
    const role = (stem: string) =>
      res.find((r) => r.stem === stem)?.kind?.recomputeInput ?? null;
    expect(role("combined_mag")).toBe("echoCombined");
    expect(role("Mag")).toBe("magnitude");
    expect(role("filtered_phase")).toBe("filteredPhase");
  });

  it("leaves an ICE folder with the same postfixes alone", () => {
    const proto = "proto_CLEAR-SWI";
    const stems = [`${proto}_filtered_phase`, `${proto}_Romeo_VoxelQuality`];
    expect(detectJuliaWritesteps(stems.map((s) => named(`${s}.nii`)))).toBe(false);
  });
});

describe("standard SWI, for comparison", () => {
  it("labels a standard SWI and its mIP by name", () => {
    expect(idOf("SWI_Images")).toBe("standard_swi");
    expect(idOf("mIP_Images(SW)")).toBe("standard_swi_mip");
    expect(idOf("mIP_Images_SW_")).toBe("standard_swi_mip");
    const byStem = classifyStems(["sub-01_swi", "t2_swi_tra_minIP"]);
    expect(byStem.get("sub-01_swi")).toBe("standard_swi");
    expect(byStem.get("t2_swi_tra_minIP")).toBe("standard_swi_mip");
  });

  it("keeps the CLEAR-SWI names as the CLEAR-SWI", () => {
    const byStem = classifyStems(["swi", "mip", "proto_CLEAR-SWI", "swi_final_v2"]);
    expect(byStem.get("swi")).toBe("clearswi");
    expect(byStem.get("mip")).toBe("clearswi_mip");
    expect(byStem.get("proto_CLEAR-SWI")).toBe("clearswi");
    expect(byStem.get("swi_final_v2")).toBeNull();
  });

  it("reads a cut-short postfix after SWI_Images as that output", () => {
    // A protocol named `Research_SWI_Images`, its postfix cut at 64 characters.
    const byStem = classifyStems(["Research_SWI_Images_Aspire_M", "Research_SWI_Images_filtered_pha"]);
    expect(byStem.get("Research_SWI_Images_Aspire_M")).toBe("combined_mag");
    expect(byStem.get("Research_SWI_Images_filtered_pha")).toBe("clearswi_filtered_phase");
  });

  it("does not take a standard SWI pair for a protocol and its product image", () => {
    // `sub-01_swi_mip` extends `sub-01_swi`, which is how a protocol prefix looks.
    const byStem = classifyStems(["sub-01_swi", "sub-01_swi_mip"]);
    expect(byStem.get("sub-01_swi")).toBe("standard_swi");
    expect(byStem.get("sub-01_swi_mip")).toBe("standard_swi_mip");
  });

  it("keeps the product image of a protocol named like an SWI", () => {
    // CLEAR-SWI outputs extend `t2_swi`, so it is their protocol, not a
    // standard SWI, and its bare series is the product magnitude.
    const byStem = classifyStems(["t2_swi", "t2_swi_filtered_phase", "t2_swi_EchoCombined"]);
    expect(byStem.get("t2_swi")).toBe("product_mag");
    expect(byStem.get("t2_swi_filtered_phase")).toBe("clearswi_filtered_phase");
    expect(byStem.get("t2_swi_EchoCombined")).toBe("echo_combined");
    const inputs = selectRecomputeInputs(
      classify(["t2_swi", "t2_swi_filtered_phase"].map((s) => named(`${s}.nii`))),
    );
    expect(inputs.mag?.stem).toBe("t2_swi");
    expect(inputs.available).toBe(true);
  });

  it("keeps an SWI-named pair of standard SWI images as comparison volumes", () => {
    const byStem = classifyStems(["t2_swi", "t2_swi_mIP_Images(SW)"]);
    expect(byStem.get("t2_swi")).toBe("standard_swi");
    expect(byStem.get("t2_swi_mIP_Images(SW)")).toBe("standard_swi_mip");
  });

  it("is not the CLEAR-SWI although its ImageType says SWI", () => {
    const swiType = { imageType: ["ORIGINAL", "PRIMARY", "M", "SWI"] };
    const proto = "proto_CLEAR-SWI";
    const stems = ["SWI_Images", "mIP_Images(SW)", `${proto}_CLEAR-SWI`];
    const byStem = classifyStems(stems, {
      SWI_Images: { ...swiType, seriesDescription: "SWI_Images" },
      "mIP_Images(SW)": { ...swiType, seriesDescription: "mIP_Images(SW)" },
      [`${proto}_CLEAR-SWI`]: { ...swiType, seriesDescription: `${proto}_CLEAR-SWI` },
    });
    expect(byStem.get("SWI_Images")).toBe("standard_swi");
    expect(byStem.get("mIP_Images(SW)")).toBe("standard_swi_mip");
    expect(byStem.get(`${proto}_CLEAR-SWI`)).toBe("clearswi");
  });

  it("yields to an explicit ASPIRE marker in the image type", () => {
    const byStem = classifyStems(["Research_SWI", "SWI_Images_P"], {
      Research_SWI: {
        seriesDescription: "Research_SWI",
        imageType: ["ORIGINAL", "PRIMARY", "M", "ASPIRE", "GLOBALSCALING"],
      },
      SWI_Images_P: {
        seriesDescription: "SWI_Images_P",
        imageType: ["ORIGINAL", "PRIMARY", "P", "ASPIRE"],
      },
    });
    expect(byStem.get("Research_SWI")).toBe("combined_mag");
    expect(byStem.get("SWI_Images_P")).toBe("combined_phase");
  });

  it("has no recompute role and a group of its own", () => {
    for (const id of ["standard_swi", "standard_swi_mip"]) {
      const kind = OUTPUT_CATALOG.find((k) => k.id === id);
      expect(kind?.recomputeInput).toBeUndefined();
      expect(kind?.group).toBe("Comparison");
    }
    expect(OUTPUT_GROUPS).toContain("Comparison");
  });
});

describe("classify: plain NIfTI folders", () => {
  it("classifies by filename when there is no sidecar", () => {
    const byStem = classifyStems(["proto_Aspire_M", "proto_Romeo_B0"]);
    expect(byStem.get("proto_Aspire_M")).toBe("combined_mag");
    expect(byStem.get("proto_Romeo_B0")).toBe("romeo_b0");
  });

  it("ignores non-NIfTI files", () => {
    const res = classify([named("notes.txt"), named("proto_Aspire_M.nii")]);
    expect(res).toHaveLength(1);
    expect(res[0].stem).toBe("proto_Aspire_M");
  });

  it("strips .nii and .nii.gz from the stem", () => {
    const res = classify([named("a_Aspire_M.nii"), named("b_Aspire_P.nii.gz")]);
    expect(res.map((r) => r.stem)).toEqual(["a_Aspire_M", "b_Aspire_P"]);
  });

  it("does not treat a bare catalogue name as a protocol", () => {
    // `swi.nii` prefixes `swi_final.nii` at an `_` boundary and so *is* a
    // protocol candidate, but it is a real CLEAR-SWI.jl output. Without the
    // exact-name exemption it would be relabelled the Siemens product image.
    const byStem = classifyStems(["swi", "swi_final"]);
    expect(byStem.get("swi")).toBe("clearswi");
    expect(byStem.get("swi")).not.toBe("product_mag");
  });

  it("does trust a header-supplied protocol that happens to be a catalogue name", () => {
    // A Siemens protocol really can be called "CLEAR-SWI"; then the series named
    // exactly that is the product image and the exemption must not apply.
    const meta: Record<string, DicomMeta> = {
      "CLEAR-SWI": {
        imageType: ["ORIGINAL", "PRIMARY", "M"],
        seriesDescription: "CLEAR-SWI",
        protocolName: "CLEAR-SWI",
      },
      "CLEAR-SWI_Aspire_M": {
        imageType: ["ORIGINAL", "PRIMARY", "M"],
        seriesDescription: "CLEAR-SWI_Aspire_M",
        protocolName: "CLEAR-SWI",
      },
    };
    const byStem = classifyStems(["CLEAR-SWI", "CLEAR-SWI_Aspire_M"], meta);
    expect(byStem.get("CLEAR-SWI")).toBe("product_mag");
    expect(byStem.get("CLEAR-SWI_Aspire_M")).toBe("combined_mag");
  });

  it("returns an empty result for a folder with no NIfTI", () => {
    expect(classify([named("readme.md")])).toEqual([]);
  });

  it("does not guess a protocol from a single file", () => {
    const byStem = classifyStems(["proto_CLEAR-SWI"]);
    expect(byStem.get("proto_CLEAR-SWI")).toBe("clearswi");
  });
});

describe("output units", () => {
  it("every catalogue id referenced by OUTPUT_UNITS exists", () => {
    const ids = new Set(OUTPUT_CATALOG.map((k) => k.id));
    for (const id of Object.keys(OUTPUT_UNITS)) {
      expect(ids.has(id), `OUTPUT_UNITS has unknown id "${id}"`).toBe(true);
    }
  });

  it("every output that gets a colorbar has a units entry", () => {
    // A colorbar without a caption is the failure this guards: the user sees a
    // gradient and no way to know what it measures.
    for (const kind of OUTPUT_CATALOG) {
      if (!wantsColorbar(kind)) continue;
      expect(unitsFor(kind), `${kind.id} gets a colorbar but has no units`).not.toBeNull();
    }
  });

  it("carries the units that were measured off real ICE exports", () => {
    // Values verified against the per-frame PixelValueTransformationSequence of
    // ICE DICOM and the recon stage that writes each one.
    expect(unitsFor(matchKind("x_romeo_b0"))?.unit).toBe("Hz");
    expect(unitsFor(matchKind("x_r2star"))?.unit).toBe("1/s");
    expect(unitsFor(matchKind("x_t2star"))?.unit).toBe("ms");
    expect(unitsFor(matchKind("x_romeo_p"))?.unit).toBe("rad");
  });

  it("refuses to call the non-radian phase exports radians", () => {
    // The recon writes slope 2 / intercept -4096 for these: +/-4096
    // representing +/-pi. Labelling them "rad" would be wrong by 4096/pi.
    for (const stem of ["x_aspire_p", "x_uncorrected_phase"]) {
      const u = unitsFor(matchKind(stem));
      expect(u?.unit).toBeNull();
      expect(u?.note).toMatch(/±4096/);
    }
  });

  it("flags the Laplacian export as voxel-count scaled rather than radians", () => {
    // The exported values land near Romeo_P's +/-31.4 rad only after dividing
    // by nx*ny*nz.
    const u = unitsFor(matchKind("x_laplacianunwrapped"));
    expect(u?.unit).toBeNull();
    expect(u?.note).toMatch(/voxel count/);
  });

  it("does not invent units for magnitude-style outputs", () => {
    for (const stem of ["x_clear_swi_mag", "x_echocombined"]) {
      const k = matchKind(stem);
      if (!k) continue;
      expect(unitsFor(k)?.unit ?? null).toBeNull();
    }
  });
});

describe("scanner-export SeriesDescriptions (dcm2niix -f %d)", () => {
  // Real descriptions from a 3_3_3 PNAC scanner export. dcm2niix names outputs by
  // SeriesDescription, so these are the stems the classifier actually sees.
  const cases: Array<[string, string]> = [
    ["clearswi_gre_3_3_3_CLEAR-SWI", "clearswi"],
    ["clearswi_gre_3_3_3_EchoCombined", "echo_combined"],
    ["clearswi_gre_3_3_3_sensitivity_field", "sensitivity"],
    ["clearswi_gre_3_3_3_sensitivity_corrected_mag", "sensitivity_corrected_mag"],
    ["clearswi_gre_3_3_3_CLEAR-SWI_filtered_phase", "clearswi_filtered_phase"],
    ["clearswi_gre_3_3_3_Romeo_VoxelQuality", "voxelquality"],
    ["clearswi_gre_3_3_3_Aspire_M", "combined_mag"],
  ];
  for (const [stem, id] of cases) {
    it(`${stem} -> ${id}`, () => {
      expect(matchKind(stem)?.id).toBe(id);
    });
  }

  it("keeps the inputs the sensitivity-correction checkbox depends on distinct", () => {
    // The checkbox appears only when a field is recoverable: either the exported
    // _sensitivity_field, or the EchoCombined + sensitivity_corrected_mag pair.
    // "sensitivity_corrected_mag" also CONTAINS "sensitivity", so a leftmost match
    // would collapse the two and lose the pair.
    expect(matchKind("x_sensitivity_field")?.id).toBe("sensitivity");
    expect(matchKind("x_sensitivity_corrected_mag")?.id).toBe(
      "sensitivity_corrected_mag",
    );
  });
});

describe("per-echo magnitude candidates for the recompute", () => {
  // The recompute needs a per-echo magnitude that shares a lineage with the
  // sensitivity field. Under PNAC that is the SIEMENS PRODUCT magnitude, not
  // _Aspire_M: the product sits downstream of PreScanNormalize where _Aspire_M
  // sits upstream (its RSS/_EchoCombined spread is far larger). So the product
  // magnitude has to be offered as a candidate at all - it previously was not,
  // which is why the correction could never be right on those folders.
  it("offers both the ASPIRE and the product magnitude", () => {
    const ids = OUTPUT_CATALOG.filter(
      (k) => k.recomputeInput === "magnitude",
    ).map((k) => k.id);
    expect(ids).toContain("combined_mag");
    expect(ids).toContain("product_mag");
  });

  it("keeps the corrected magnitude out of that role", () => {
    // _sensitivity_corrected_mag is already combined AND corrected; feeding it
    // in as a per-echo input would double-count both steps.
    const cm = OUTPUT_CATALOG.find((k) => k.id === "sensitivity_corrected_mag");
    expect(cm?.recomputeInput).toBe("correctedMag");
  });
});
