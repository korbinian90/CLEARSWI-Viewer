import { describe, it, expect } from "vitest";
import { classify } from "./classify";
import { presentById, selectRecomputeInputs } from "./recomputeInputs";
import { named } from "../testing/fixtures";

const files = (stems: string[]) => stems.map((s) => named(`${s}.nii`));

/** Every file the recompute would be built from. */
function inputFiles(stems: string[], selection: string[] = []): string[] {
  const all = files(stems);
  const inputs = selectRecomputeInputs(
    classify(all, undefined, [...all, ...selection.map(named)]),
  );
  return [
    ...inputs.magCandidates,
    inputs.phase,
    inputs.sensitivityField,
    inputs.echoCombined,
    inputs.correctedMag,
    inputs.voxelQuality,
    inputs.estimatorMask,
    inputs.displayMask,
    inputs.relaxWeight,
    inputs.phaseTrustWeight,
    inputs.weightVq,
    inputs.weightKeepDark,
    inputs.shippedMask,
  ]
    .filter((o) => o !== null)
    .map((o) => o.stem);
}

describe("selectRecomputeInputs", () => {
  const ICE = [
    "proto_CLEAR-SWI_Aspire_M",
    "proto_CLEAR-SWI_filtered_phase",
    "proto_CLEAR-SWI_CLEAR-SWI",
  ];

  it("prefers the filtered phase and the ICE per-echo magnitude", () => {
    const inputs = selectRecomputeInputs(
      classify(files([...ICE, "proto_CLEAR-SWI_Aspire_P"])),
    );
    expect(inputs.mag?.stem).toBe("proto_CLEAR-SWI_Aspire_M");
    expect(inputs.phase?.stem).toBe("proto_CLEAR-SWI_filtered_phase");
    expect(inputs.phaseIsFiltered).toBe(true);
    expect(inputs.available).toBe(true);
  });

  it("is not available without a phase", () => {
    const inputs = selectRecomputeInputs(classify(files(["proto_CLEAR-SWI_Aspire_M"])));
    expect(inputs.available).toBe(false);
  });

  it("never takes a standard SWI as an input or as the CLEAR-SWI", () => {
    // Listed first, so it would win a shared slot.
    const stems = ["SWI_Images", "mIP_Images(SW)", ...ICE];
    expect(inputFiles(stems)).toEqual(inputFiles(ICE));
    const present = presentById(classify(files(stems)));
    expect(present.get("clearswi")?.stem).toBe("proto_CLEAR-SWI_CLEAR-SWI");
    expect(present.get("standard_swi")?.stem).toBe("SWI_Images");
    expect(present.get("standard_swi_mip")?.stem).toBe("mIP_Images(SW)");
  });

  it("leaves a CLEARSWI.jl folder's inputs alone when a standard SWI is added", () => {
    const jl = [
      "combined_mag",
      "sensitivity_corrected_mag",
      "filtered_phase",
      "voxelquality",
      "estimator_mask",
      "swi",
      "mag",
    ];
    expect(inputFiles([...jl, "sub-01_swi"], ["settings_swi.txt"])).toEqual(
      inputFiles(jl, ["settings_swi.txt"]),
    );
    expect(inputFiles(jl)).toContain("mag");
    expect(inputFiles(jl)).not.toContain("swi");
  });
});
