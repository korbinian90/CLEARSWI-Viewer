// Which classified outputs feed the live recomputation.
//
// Kept out of App.svelte so the choice can be tested: the recompute is built
// once from whatever this returns, so a wrong pick (a 3D magnitude taken for
// the per-echo one, a comparison image taken for an input) is silent in the UI.
import type { ClassifiedOutput, OutputKind } from "./classify";

type Role = NonNullable<OutputKind["recomputeInput"]>;

export interface RecomputeInputs {
  /** Every per-echo magnitude candidate, best first (see `MAG_PREFERENCE`). */
  magCandidates: ClassifiedOutput[];
  mag: ClassifiedOutput | null;
  /** The filtered phase when present, the raw combined phase otherwise. */
  phase: ClassifiedOutput | null;
  phaseIsFiltered: boolean;
  sensitivityField: ClassifiedOutput | null;
  echoCombined: ClassifiedOutput | null;
  correctedMag: ClassifiedOutput | null;
  voxelQuality: ClassifiedOutput | null;
  estimatorMask: ClassifiedOutput | null;
  displayMask: ClassifiedOutput | null;
  relaxWeight: ClassifiedOutput | null;
  phaseTrustWeight: ClassifiedOutput | null;
  weightVq: ClassifiedOutput | null;
  weightKeepDark: ClassifiedOutput | null;
  /** The phase mask the reconstruction shipped. Not an input: inverting it
   *  recovers the tanh scale when nothing else does. */
  shippedMask: ClassifiedOutput | null;
  /** True when a magnitude and a phase are both present. */
  available: boolean;
}

/** _Aspire_M is preferred when present; the product magnitude is the fallback
 *  the worker switches to when the field turns out to belong to it. */
export const MAG_PREFERENCE = ["combined_mag", "input_mag_echoes", "product_mag"];

/** First file per catalogue id, as the output list shows them. */
export function presentById(outputs: ClassifiedOutput[]): Map<string, ClassifiedOutput> {
  const m = new Map<string, ClassifiedOutput>();
  for (const o of outputs) {
    if (o.kind && !m.has(o.kind.id)) m.set(o.kind.id, o);
  }
  return m;
}

export function selectRecomputeInputs(outputs: ClassifiedOutput[]): RecomputeInputs {
  const present = [...presentById(outputs).values()];
  const byRole = (role: Role) =>
    present.find((o) => o.kind?.recomputeInput === role) ?? null;

  const magCandidates = present
    .filter((o) => o.kind?.recomputeInput === "magnitude")
    .sort(
      (a, b) => MAG_PREFERENCE.indexOf(a.kind!.id) - MAG_PREFERENCE.indexOf(b.kind!.id),
    );
  const mag = magCandidates[0] ?? null;
  const filtered = byRole("filteredPhase");
  const phase = filtered ?? byRole("phase");

  return {
    magCandidates,
    mag,
    phase,
    phaseIsFiltered: filtered !== null,
    sensitivityField: byRole("sensitivityField"),
    echoCombined: byRole("echoCombined"),
    correctedMag: byRole("correctedMag"),
    voxelQuality: byRole("voxelQuality"),
    estimatorMask: byRole("estimatorMask"),
    displayMask: byRole("displayMask"),
    relaxWeight: byRole("relaxWeight"),
    phaseTrustWeight: byRole("phaseTrustWeight"),
    weightVq: byRole("weightVq"),
    weightKeepDark: byRole("weightKeepDark"),
    shippedMask: present.find((o) => o.kind?.id === "clearswi_phasemask") ?? null,
    available: mag !== null && phase !== null,
  };
}
