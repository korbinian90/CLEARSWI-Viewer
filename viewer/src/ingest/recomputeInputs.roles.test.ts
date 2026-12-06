import { describe, expect, it } from "vitest";
import { OUTPUT_CATALOG, type ClassifiedOutput } from "./classify";
import { MAG_PREFERENCE, presentById, selectRecomputeInputs } from "./recomputeInputs";

function out(id: string | null, stem = id ?? "unknown"): ClassifiedOutput {
  const kind = id === null ? null : OUTPUT_CATALOG.find((k) => k.id === id);
  if (kind === undefined) throw new Error(`no catalogue entry ${id}`);
  return { file: new File([], `${stem}.nii`), stem, kind };
}

describe("presentById", () => {
  it("keeps the first file per catalogue id and skips unmatched files", () => {
    const first = out("combined_mag", "a");
    const m = presentById([out(null), first, out("combined_mag", "b")]);
    expect([...m.keys()]).toEqual(["combined_mag"]);
    expect(m.get("combined_mag")).toBe(first);
  });
});

describe("selectRecomputeInputs", () => {
  it("is unavailable with nothing loaded", () => {
    const r = selectRecomputeInputs([]);
    expect(r.available).toBe(false);
    expect(r.mag).toBeNull();
    expect(r.phase).toBeNull();
    expect(r.phaseIsFiltered).toBe(false);
    expect(r.magCandidates).toEqual([]);
    expect(r.shippedMask).toBeNull();
  });

  it("orders the magnitude candidates by preference", () => {
    const r = selectRecomputeInputs(
      [...MAG_PREFERENCE].reverse().map((id) => out(id)),
    );
    expect(r.magCandidates.map((o) => o.kind!.id)).toEqual(MAG_PREFERENCE);
    expect(r.mag?.kind?.id).toBe("combined_mag");
    expect(r.available).toBe(false);
  });

  it("prefers the filtered phase over the combined phase", () => {
    const withFiltered = selectRecomputeInputs([
      out("product_mag"),
      out("combined_phase"),
      out("clearswi_filtered_phase"),
    ]);
    expect(withFiltered.phase?.kind?.id).toBe("clearswi_filtered_phase");
    expect(withFiltered.phaseIsFiltered).toBe(true);
    expect(withFiltered.available).toBe(true);

    const raw = selectRecomputeInputs([out("product_mag"), out("combined_phase")]);
    expect(raw.phase?.kind?.id).toBe("combined_phase");
    expect(raw.phaseIsFiltered).toBe(false);
    expect(raw.available).toBe(true);
  });

  it("fills every optional input from its role", () => {
    const r = selectRecomputeInputs(
      [
        "sensitivity",
        "echo_combined",
        "sensitivity_corrected_mag",
        "voxelquality",
        "romeo_estimator_mask",
        "romeo_mask",
        "clearswi_relaxation_weight",
        "phase_trust_weight",
        "weight_vq",
        "weight_keepdark",
        "clearswi_phasemask",
      ].map((id) => out(id)),
    );
    expect(r.sensitivityField?.kind?.id).toBe("sensitivity");
    expect(r.echoCombined?.kind?.id).toBe("echo_combined");
    expect(r.correctedMag?.kind?.id).toBe("sensitivity_corrected_mag");
    expect(r.voxelQuality?.kind?.id).toBe("voxelquality");
    expect(r.estimatorMask?.kind?.id).toBe("romeo_estimator_mask");
    expect(r.displayMask?.kind?.id).toBe("romeo_mask");
    expect(r.relaxWeight?.kind?.id).toBe("clearswi_relaxation_weight");
    expect(r.phaseTrustWeight?.kind?.id).toBe("phase_trust_weight");
    expect(r.weightVq?.kind?.id).toBe("weight_vq");
    expect(r.weightKeepDark?.kind?.id).toBe("weight_keepdark");
    expect(r.shippedMask?.kind?.id).toBe("clearswi_phasemask");
    expect(r.available).toBe(false);
  });
});
