// Classify a folder of NIfTI files against the CLEAR-SWI ICE pipeline output
// catalogue.
//
// Two signals, in priority order:
//  1. DICOM header metadata (`DicomMeta`, from the dcm2niix BIDS JSON sidecar) -
//     primarily `ImageType` (0008,0008). This is the authoritative classifier:
//     it is always present and semantic (`…M…SWI`, `…M…ASPIRE GlobalScaling`,
//     `…P…ASPIRE`, plain `…M…`), so it distinguishes images that the filename
//     cannot - e.g. a Siemens product magnitude whose protocol is named
//     "CLEAR-SWI" vs the actual CLEAR-SWI SWI output (both end in `clear_swi`).
//  2. Filename postfix match - the fallback when there is no sidecar (a folder
//     of plain NIfTI files) or the SeriesDescription was anonymised away. Every
//     ICE output carries a fixed SequenceDescription postfix (e.g. `_CLEAR-SWI`,
//     `_Romeo_B0`) that survives DICOM -> NIfTI conversion. Matching is flexible:
//     case-insensitive, `-`/`_` interchangeable, and the rightmost postfix wins
//     so a keyword repeated in the protocol prefix does not mis-hit.

import { readNiftiDims } from "./nifti";

export type OutputRole =
  | "swi" // composed susceptibility-weighted image
  | "mip" // minimum intensity projection
  | "magnitude" // a magnitude-style image (grayscale)
  | "phase" // a phase image (cyclic / diverging colormap)
  | "mask" // binary / soft mask
  | "fieldmap" // B0 field map
  | "quantitative"; // R2*/T2*/M0/Q-metric (perceptual colormap)

export interface OutputKind {
  /** Stable id used as the catalogue key and React-less list key. */
  id: string;
  /** Human-friendly label shown in the output list. */
  label: string;
  /** Section heading the output is grouped under in the UI. */
  group: string;
  role: OutputRole;
  /** NiiVue colormap applied by default when this output is displayed. The
   *  user can always override via the colormap dropdown. */
  defaultColormap: string;
  /** Filename postfix patterns (already normalized: lowercased, `-` -> `_`).
   *  Matched as substrings, so they catch the ICE DICOM-export convention where
   *  the postfix trails a long protocol prefix (e.g. `<subj>_<seq>_CLEAR-SWI`).
   *  The pattern matching furthest right in the stem wins (see `matchKind`), so
   *  a keyword that also appears in the prefix loses to the real trailing
   *  postfix; ties break toward the longer pattern. */
  patterns: string[];
  /** Exact (whole normalized stem) matches, for CLEAR-SWI.jl's bare output
   *  names (`swi`, `aspire`, `globalscaling`, …) where a loose substring match
   *  would collide (every name contains `swi`). Checked before `patterns`. */
  exact?: string[];
  /** Shown as a greyed hint when this output is absent from the folder, so the
   *  user understands which acquisition it needs. */
  requirement?: string;
  /** When set, this output can feed the live recomputation panel: the 4D
   *  per-echo magnitude (`magnitude`), the phase used for the mask
   *  (`filteredPhase` = the pre-tanh high-pass-filtered combined phase, preferred;
   *  `phase` = the raw combined phase, used only as a fallback), the recon's own
   *  coil-sensitivity field (`sensitivityField`, preferred when exported), or the
   *  pair it can otherwise be recovered from (`echoCombined` / `correctedMag`). */
  recomputeInput?:
    | "magnitude"
    | "phase"
    | "filteredPhase"
    | "sensitivityField"
    | "echoCombined"
    | "correctedMag"
    // The production phase-mask set. These four
    // carry the products of the recon's SPATIAL stages, which the viewer is not
    // allowed to recompute: the ROMEO voxelquality and its two thresholds, and
    // the soft-relaxation weight. With them the viewer reproduces the shipped
    // phase mask exactly instead of approximating its scale from the magnitude.
    | "voxelQuality"
    | "estimatorMask"
    | "displayMask"
    | "relaxWeight"
    | "phaseTrustWeight"
    | "weightVq"
    | "weightKeepDark";
}

// Order matters: longer / more specific postfixes come before the prefixes
// they extend (e.g. `_clear_swi_mag` before `_clear_swi`).
export const OUTPUT_CATALOG: OutputKind[] = [
  // ---- CLEAR-SWI core outputs --------------------------------------------
  {
    id: "clearswi_mip",
    label: "CLEAR-SWI mIP",
    group: "CLEAR-SWI steps",
    role: "mip",
    defaultColormap: "gray",
    patterns: ["_clear_swi_mip"],
    // `mip_final` is CLEAR-SWI.jl's name, the counterpart of its `swi_final`.
    exact: ["mip", "clearswi_mip", "swi_mip", "mip_final"],
    requirement: "Needs 3D / ≥8 slices",
  },
  {
    id: "clearswi_mag",
    label: "CLEAR-SWI magnitude",
    group: "CLEAR-SWI steps",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_clear_swi_mag"],
    exact: ["swimag"],
  },
  {
    id: "clearswi_phasemask",
    label: "CLEAR-SWI phase mask",
    group: "CLEAR-SWI steps",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_clear_swi_phasemask"],
    exact: [
      "clear_swi_phase",
      "clearswi_phase",
      "phasemask",
      "phase_mask",
      "swiphase",
    ],
  },
  {
    // The pre-tanh, high-pass-filtered combined phase (ICE filtered-phase export,
    // already in radians). This is the preferred phase input for the live mask
    // recompute. Must precede `clearswi` since its name contains `_clear_swi`.
    id: "clearswi_filtered_phase",
    label: "CLEAR-SWI filtered phase",
    group: "CLEAR-SWI steps",
    role: "phase",
    defaultColormap: "gray",
    patterns: ["_filtered_phase"],
    exact: ["filtered_phase", "clear_swi_filtered_phase"],
    requirement: "Needs the filtered-phase export",
    recomputeInput: "filteredPhase",
  },
  {
    // ICE relaxation-weight export. The soft-relaxation weight `w`, in exactly the state the
    // recon's own blend consumes (after the clustering gate, the outside-mask
    // override, the smoothing and the clamp), scaled by a fixed 4095 with the
    // matching RescaleSlope. `w == 1` everywhere means "no relaxation applied" -
    // the series is emitted unconditionally so that "off" is distinguishable
    // from "not exported". Must precede `clearswi` (its name contains
    // `_clear_swi`).
    id: "clearswi_relaxation_weight",
    label: "CLEAR-SWI relaxation weight",
    group: "CLEAR-SWI steps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_clear_swi_relaxation_weight", "_relaxation_weight"],
    exact: ["relaxation_weight", "relaxweight", "vq_soft_weight"],
    requirement: "Needs the All Viewer Outputs export (ICE only)",
    recomputeInput: "relaxWeight",
  },
  {
    // The phase-reliability term of the relaxation weight, on its own.
    // Its sibling is `_Romeo_KeepDarkWeight`, deliberately NOT
    // `_Romeo_WeightKeepDark`: under tail truncation the latter would collapse
    // into `_Romeo_WeightVq`'s stem and the two terms would swap, which
    // `collect_dicom.py` (and this classifier) would then have to guess between.
    // Naming them apart at the head removes the ambiguity instead of arbitrating
    // it. Both still resolve down to 8 surviving characters.
    id: "weight_vq",
    label: "Relaxation term: phase reliability",
    group: "CLEAR-SWI steps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_romeo_weightvq", "_weight_vq"],
    exact: ["weightvq", "weight_vq", "w_vq"],
    requirement: "Needs the All Viewer Outputs export",
    recomputeInput: "weightVq",
  },
  {
    // The magnitude gate, on its own. High where the magnitude is LOW, i.e.
    // where darkness is genuine dropout that must be preserved.
    id: "weight_keepdark",
    label: "Relaxation term: magnitude gate",
    group: "CLEAR-SWI steps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_romeo_keepdarkweight", "_keepdark_weight"],
    exact: ["keepdarkweight", "keepdark_weight", "w_keepdark"],
    requirement: "Needs the All Viewer Outputs export",
    recomputeInput: "weightKeepDark",
  },
  {
    // ICE `PhaseTrustWeight`: the UNGATED soft-relaxation weight,
    // `max(w_vq, w_keepdark)`, before the clustering gate is applied. It depends
    // on neither the tanh scale nor the scaling strength, which is exactly why
    // it is worth having: the gated weight next door is only valid at the
    // strength the run used, while this one lets the viewer offer "Strong" and
    // re-derive "Balanced" at any strength.
    id: "phase_trust_weight",
    label: "Phase-trust weight (ungated)",
    group: "CLEAR-SWI steps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_romeo_phasetrustweight", "_phase_trust_weight", "_phasetrustweight"],
    exact: ["phase_trust_weight", "phasetrustweight", "w_pre"],
    requirement: "Needs an ICE export of PhaseTrustWeight",
    recomputeInput: "phaseTrustWeight",
  },
  {
    id: "clearswi",
    label: "CLEAR-SWI",
    group: "CLEAR-SWI steps",
    role: "swi",
    defaultColormap: "gray",
    patterns: ["_clear_swi"],
    exact: ["swi", "clearswi", "clear_swi", "swi_final"],
  },
  {
    id: "echo_combined",
    label: "Echo-combined magnitude",
    group: "CLEAR-SWI steps",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_echocombined"],
    requirement: "Multi-echo only",
    recomputeInput: "echoCombined",
  },
  {
    id: "sensitivity_corrected_mag",
    label: "Sensitivity-corrected magnitude",
    group: "CLEAR-SWI steps",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_sensitivity_corrected_mag"],
    exact: [
      "corrected_magnitude",
      "corrected_mag",
      "sensitivity_corrected",
      // CLEAR-SWI.jl writes the bare stem, which the leading-underscore pattern
      // above cannot match.
      "sensitivity_corrected_mag",
    ],
    recomputeInput: "correctedMag",
  },
  {
    // The smooth coil-sensitivity (receive bias) field that is divided out of the
    // echo-combined magnitude. CLEAR-SWI.jl `writesteps` always has it; ICE exports
    // it with the sensitivity-field export. When present it is used DIRECTLY instead of the
    // echoCombined/correctedMag ratio, which only recovers the same field while
    // both of those descend from the same magnitude - see `sensitivityFactor`.
    id: "sensitivity",
    label: "Coil sensitivity field",
    group: "CLEAR-SWI steps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_sensitivity_field"],
    exact: ["sensitivity", "sensitivity_field"],
    recomputeInput: "sensitivityField",
  },
  {
    // CLEAR-SWI.jl `writesteps` only: the brain mask the high-pass smoother and
    // the tanh-scale median are confined to (`robustmask` of echo 1).
    // NB `vq_mask` is a *different* file that ships alongside this one on the
    // voxelquality builds, so it gets its own entry (see `voxelquality_mask`)
    // rather than sharing this slot and hiding whichever loads second.
    id: "phase_brain_mask",
    label: "Brain mask (for phase)",
    group: "CLEAR-SWI steps",
    role: "mask",
    defaultColormap: "gray",
    patterns: [],
    exact: ["maskforphase", "mask_for_phase", "brainmask", "mask"],
  },

  // ---- Coil combination (ASPIRE / VRC / storedPO) ------------------------
  {
    id: "combined_mag",
    label: "Combined magnitude",
    group: "Coil combination",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_aspire_m", "_vrc_m", "_storedpo_m"],
    exact: ["globalscaling", "global_scaling", "combined_mag", "combined_magnitude"],
    recomputeInput: "magnitude",
  },
  {
    id: "combined_phase",
    label: "Combined phase",
    group: "Coil combination",
    role: "phase",
    defaultColormap: "hsv",
    patterns: ["_aspire_p", "_vrc_p", "_storedpo_p"],
    exact: ["aspire", "vrc", "combined_phase", "combinedphase"],
    recomputeInput: "phase",
  },
  {
    // Siemens product magnitude (the scanner's own recon, ImageType `M` with no
    // ASPIRE/SWI/GlobalScaling marker). Header-only: no filename pattern, since
    // its name is just the protocol (e.g. `…CLEAR-SWI`) and would otherwise
    // collide with the SWI output. Distinguished purely by ImageType.
    id: "product_mag",
    label: "Magnitude (product)",
    group: "Coil combination",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: [],
    requirement: "Siemens product recon (ImageType M)",
    // A recompute candidate, not just something to look at. Under PNAC this is
    // the per-echo magnitude that shares a lineage with the sensitivity field:
    // it sits DOWNSTREAM of PreScanNormalize, where _Aspire_M sits upstream.
    // RSS / _EchoCombined varies far less here than for _Aspire_M. Which one gets used is decided from that
    // ratio at load time, never by the user - see pickMagnitude in the worker.
    recomputeInput: "magnitude",
  },
  {
    id: "product_phase",
    label: "Phase (product)",
    group: "Coil combination",
    role: "phase",
    defaultColormap: "hsv",
    patterns: [],
    requirement: "Siemens product recon (ImageType P)",
  },
  {
    // The 4D per-echo inputs. ICE exports these as `_Aspire_M`/`_Aspire_P` (caught
    // by `combined_mag`/`combined_phase` above); these bare stems are what a
    // CLEAR-SWI.jl user drops next to a `writesteps` folder to switch the live
    // recompute panel on, since `writesteps` itself never saves its own inputs.
    id: "input_mag_echoes",
    label: "Input magnitude (per echo)",
    group: "Coil combination",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: [],
    // `mag` / `magnitude` and `phase` below are the names in the CLEAR-SWI.jl
    // README; `aspireM` is what its command line writes.
    exact: ["aspirem", "aspire_m", "input_mag", "input_magnitude", "mag", "magnitude"],
    requirement: "Drop the 4D input magnitude in to enable live recompute",
    recomputeInput: "magnitude",
  },
  {
    id: "input_phase_echoes",
    label: "Input phase (per echo)",
    group: "Coil combination",
    role: "phase",
    defaultColormap: "hsv",
    patterns: [],
    exact: ["aspirep", "aspire_p", "input_phase", "phase"],
    recomputeInput: "phase",
  },
  {
    id: "qmetric",
    label: "Q-metric",
    group: "Coil combination",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_qmetric"],
  },
  {
    id: "magofcxsum",
    label: "Magnitude of complex sum",
    group: "Coil combination",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_magofcxsum", "_magcxsum"],
  },

  // ---- Phase unwrapping / field maps -------------------------------------
  {
    id: "romeo_p",
    label: "ROMEO unwrapped phase",
    group: "Phase / field maps",
    role: "phase",
    defaultColormap: "hsv",
    patterns: ["_romeo_p"],
  },
  {
    id: "uncorrected_phase",
    label: "Uncorrected phase",
    group: "Phase / field maps",
    role: "phase",
    defaultColormap: "hsv",
    patterns: ["_uncorrected_phase"],
  },
  {
    id: "romeo_b0",
    label: "B0 field map",
    group: "Phase / field maps",
    role: "fieldmap",
    defaultColormap: "viridis",
    patterns: ["_romeo_b0"],
  },
  {
    id: "laplacian",
    label: "Laplacian unwrapped phase",
    group: "Phase / field maps",
    role: "phase",
    defaultColormap: "hsv",
    patterns: ["_laplacianunwrapped"],
    // CLEAR-SWI.jl's name for the same thing. It ships *alongside*
    // `unwrappedphase` on the `:laplacianslice` path, where that file is the
    // high-pass-filtered phase and this one is the raw unwrap, so the two must
    // not share a slot.
    exact: ["lapunwrapped"],
  },
  {
    // ICE estimator-mask export / Julia `estimator_mask`: voxelquality > 0.40, the mask the
    // tanh scale is measured over. Distinct from the 0.15 display mask below and
    // NOT interchangeable with it - measuring the scale over the display mask
    // moves `m` substantially. Listed before `romeo_mask` so the
    // longer, more specific postfix is preferred.
    id: "romeo_estimator_mask",
    label: "ROMEO estimator mask (0.40)",
    group: "Phase / field maps",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_romeo_estimator_mask", "_estimator_mask"],
    exact: ["estimator_mask", "estimatormask"],
    requirement: "Needs the All Viewer Outputs export",
    recomputeInput: "estimatorMask",
  },
  {
    // ICE display-mask option (on by default): voxelquality > 0.15, the DISPLAY mask.
    // Outside it the phase mask is forced to the neutral 1.0 so out-of-brain
    // phase cannot modulate the SWI background.
    id: "romeo_mask",
    label: "ROMEO mask (display, 0.15)",
    group: "Phase / field maps",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_romeo_mask"],
    recomputeInput: "displayMask",
  },
  {
    // CLEAR-SWI.jl `writesteps`: the PER-ECHO unwrapped phase (4D). Deliberately
    // NOT a recompute input - the tanh mask needs the echo-COMBINED field, which
    // CLEAR-SWI.jl writes as `combinedphase`.
    // Careful: on the `:laplacianslice` path `unwrappedphase` is actually the
    // high-pass-FILTERED per-echo phase, and the raw unwrap is `lapunwrapped`.
    // Either way it is per-echo, so neither feeds the mask.
    id: "julia_unwrapped_phase",
    label: "Unwrapped phase (per echo)",
    group: "Phase / field maps",
    role: "phase",
    defaultColormap: "gray",
    patterns: [],
    exact: ["unwrappedphase", "unwrapped_phase"],
  },
  {
    // CLEAR-SWI.jl `writesteps`: the PER-ECHO high-pass-filtered phase (4D), on
    // the `:laplacian` path. Distinct from ICE's `_filtered_phase`, which is the
    // filtered COMBINED phase and does feed the mask - hence a separate entry and
    // no `recomputeInput` here.
    id: "julia_filtered_phase_echoes",
    label: "Filtered phase (per echo)",
    group: "Phase / field maps",
    role: "phase",
    defaultColormap: "gray",
    patterns: [],
    exact: ["filteredphase"],
  },
  {
    // ICE voxelquality export / Julia `voxelquality`. The RAW (unsmoothed, unthresholded)
    // ROMEO voxelquality, which is the weight of the tanh scale's weighted median
    // - deliberately not the relaxation's phase-trust weight.
    id: "voxelquality",
    label: "Voxel quality (ROMEO)",
    group: "Phase / field maps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_voxelquality"],
    exact: ["vq", "voxelquality"],
    requirement: "Needs the voxelquality export",
    recomputeInput: "voxelQuality",
  },
  {
    // The thresholded `vq` map, used as the brain mask on the voxelquality
    // builds. Ships next to `maskforphase`, hence its own entry.
    id: "voxelquality_mask",
    label: "Voxel-quality mask",
    group: "Phase / field maps",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_voxelquality_mask"],
    exact: ["vq_mask", "vqmask"],
  },

  // ---- Quantitative maps (multi-echo, >=3 echoes) ------------------------
  {
    id: "r2star",
    label: "R2* map",
    group: "Quantitative",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_r2star"],
    requirement: "Needs ≥3 echoes",
  },
  {
    id: "t2star",
    label: "T2* map",
    group: "Quantitative",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_t2star"],
    requirement: "Needs ≥3 echoes",
  },
  {
    id: "m0",
    label: "M0 map",
    group: "Quantitative",
    role: "quantitative",
    defaultColormap: "gray",
    patterns: ["_m0"],
    requirement: "Needs ≥3 echoes",
  },

  // ---- Standard SWI, for comparison ----------------------------------------
  // An SWI that is not a CLEAR-SWI output: the scanner's own SWI series, or any
  // SWI NIfTI named as such (see `matchStandardSwi`). Display only. No
  // `recomputeInput`, and its own ids, so it can sit next to the CLEAR-SWI
  // without feeding the recompute or taking the CLEAR-SWI's slot.
  {
    id: "standard_swi",
    label: "Standard SWI",
    group: "Comparison",
    role: "swi",
    defaultColormap: "gray",
    patterns: ["swi_images"],
    requirement: "Load a standard SWI to compare",
  },
  {
    id: "standard_swi_mip",
    label: "Standard SWI mIP",
    group: "Comparison",
    role: "mip",
    defaultColormap: "gray",
    patterns: ["mip_images(sw", "mip_images_sw"],
    requirement: "Load a standard SWI mIP to compare",
  },
];

/** DICOM header fields used for classification, read from the dcm2niix BIDS
 *  JSON sidecar. All optional - any may be absent (e.g. anonymised exports drop
 *  SeriesDescription), but `imageType` is virtually always present. */
export interface DicomMeta {
  /** ImageType (0008,0008), e.g. `["ORIGINAL","PRIMARY","M","ND","SWI"]`. */
  imageType?: string[];
  /** dcm2niix's `ImageTypeText`: the FULL image-type text, before the Enhanced
   *  MR conversion collapses element 4 to `NONE`. This is where ICE's
   *  `STRENGTH_<n>` token survives - the scaling strength really does reach the
   *  viewer. */
  imageTypeText?: string[];
  seriesDescription?: string;
  protocolName?: string;
  echoTime?: number;
  echoNumber?: number;
  seriesNumber?: number;
}

/** A NIfTI file matched (or not) to a catalogue kind. */
export interface ClassifiedOutput {
  file: File;
  /** Filename with the .nii/.nii.gz suffix stripped. */
  stem: string;
  /** The matched catalogue entry, or null when the filename matched none. */
  kind: OutputKind | null;
}

/** The distinct section headings in catalogue order, for grouped rendering. */
export const OUTPUT_GROUPS: string[] = [
  ...new Set(OUTPUT_CATALOG.map((k) => k.group)),
];

/** Normalize a name for matching: lowercase and unify `-`/`_`. */
function normalize(name: string): string {
  return name.toLowerCase().replace(/-/g, "_");
}

function stripNiftiSuffix(name: string): string {
  if (name.toLowerCase().endsWith(".nii.gz")) return name.slice(0, -7);
  if (name.toLowerCase().endsWith(".nii")) return name.slice(0, -4);
  return name;
}

function isNifti(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".nii") || lower.endsWith(".nii.gz");
}

/**
 * Match a single filename stem to a catalogue kind.
 *
 * Exact whole-stem names (CLEAR-SWI.jl bare outputs) win outright. Otherwise we
 * pick the postfix pattern that occurs *furthest right* in the stem: the ICE
 * SequenceDescription postfix trails the protocol prefix, so when that prefix
 * itself contains a catalogue keyword - e.g. a folder whose every series is
 * named `EnhancedMRImage_CLEAR-SWI_<postfix>` - the real postfix (rightmost)
 * still wins over the keyword buried in the prefix. Without this,
 * `EnhancedMRImage_CLEAR-SWI_Aspire_M` would match `_clear_swi` (from the prefix)
 * and be mislabelled the SWI image instead of the combined magnitude.
 *
 * Ties on position go to the longer (more specific) pattern, then to catalogue
 * order, so `_clear_swi_mag` still beats `_clear_swi` at the same offset.
 *
 * A standard-SWI name is the one full match a cut-short postfix after it
 * outranks: `Research_SWI_Images_filtered_pha` is the filtered phase of a
 * protocol named `Research_SWI_Images`.
 */
export function matchKind(stem: string): OutputKind | null {
  const norm = normalize(stem);
  for (const kind of OUTPUT_CATALOG) {
    if (kind.exact?.includes(norm)) return kind;
  }
  let best: { kind: OutputKind; pos: number; len: number; order: number } | null =
    null;
  let order = 0;
  for (const kind of OUTPUT_CATALOG) {
    for (const p of kind.patterns) {
      const pos = norm.lastIndexOf(p);
      if (pos < 0) continue;
      if (
        best === null ||
        pos > best.pos ||
        (pos === best.pos && p.length > best.len) ||
        (pos === best.pos && p.length === best.len && order < best.order)
      ) {
        best = { kind, pos, len: p.length, order };
      }
    }
    order++;
  }
  if (best && best.kind.group !== "Comparison") return best.kind;
  const cut = matchTruncatedKind(norm);
  if (best && !(cut && cut.start >= best.pos + best.len)) return best.kind;
  return cut?.kind ?? null;
}

/** Characters required after the leading `_` before a cut-short tail is trusted.
 *  Four is enough to make a unique catalogue-pattern prefix meaningful without
 *  letting `_m` or `_ro` guess. */
const MIN_TRUNCATED_TAIL = 4;

/**
 * Last-resort match for a postfix that ICE's 64-character SeriesDescription limit
 * cut short. `Research_…_NE8_G2` + `_LaplacianUnwrapped` exports as
 * `Research_…_NE8_G2_Laplacia`, whose tail is a strict prefix of
 * `_laplacianunwrapped` and matches nothing outright.
 *
 * Only reached when no pattern matched in full, or only a standard-SWI name did
 * (see `matchKind`), so a real postfix can never lose to a guess. Tails are tried rightmost-first (the truncated postfix is at the
 * end) and a tail that prefixes patterns from more than one kind is refused
 * rather than guessed: `_clear_swi` prefixes `_clear_swi_mag`, `_clear_swi_mip`
 * and `_clear_swi_phasemask`, and there is no way to tell which was intended.
 * Returns the kind and the offset of the tail that matched.
 */
function matchTruncatedKind(norm: string): { kind: OutputKind; start: number } | null {
  for (let i = norm.length - 1; i >= 0; i--) {
    if (norm[i] !== "_") continue;
    const tail = norm.slice(i);
    if (tail.length - 1 < MIN_TRUNCATED_TAIL) continue;
    let hit: OutputKind | null = null;
    for (const kind of OUTPUT_CATALOG) {
      for (const p of kind.patterns) {
        if (p.length > tail.length && p.startsWith(tail)) {
          if (hit && hit !== kind) return null; // ambiguous - do not guess
          hit = kind;
        }
      }
    }
    if (hit) return { kind: hit, start: i };
  }
  return null;
}

const BY_ID = new Map(OUTPUT_CATALOG.map((k) => [k.id, k]));
function kindById(id: string): OutputKind | null {
  return BY_ID.get(id) ?? null;
}

/**
 * Last resort for a name the catalogue does not know: an SWI that is not a
 * CLEAR-SWI output, e.g. `sub-01_swi` or `t2_swi_tra_minIP`. Needs `swi` as a
 * word of its own, not as the first word, and no `clear` anywhere: ICE names
 * keep their `CLEAR-SWI` even when cut short, and CLEARSWI.jl's names (`swi`,
 * `swi_final` and variants of them) lead with `swi`. Only called once every
 * catalogue rule has failed.
 */
export function matchStandardSwi(stem: string): OutputKind | null {
  const words = normalize(stem).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.slice(1).includes("swi") || words.some((w) => w.includes("clear"))) {
    return null;
  }
  const mip = words.some((w) => w === "mip" || w === "minip" || w === "mnip");
  return kindById(mip ? "standard_swi_mip" : "standard_swi");
}

/**
 * Classify from DICOM `ImageType` (0008,0008), the authoritative signal. The
 * CLEAR-SWI-specific markers (`SWI`, `ASPIRE`, `GLOBALSCALING`) are decisive and
 * separate the magnitude family that filenames cannot:
 *   …M…SWI                      -> SWI (or its mIP - refined by name/description)
 *   …M…ASPIRE [GLOBALSCALING]   -> combined magnitude (Aspire_M)
 *   …P…ASPIRE                   -> combined phase (Aspire_P)
 *   …M… (no marker)             -> Siemens product magnitude
 *   …P… (no marker)             -> Siemens product phase
 * Returns null when ImageType carries no usable signal (caller falls back to the
 * filename / SeriesDescription).
 */
function classifyByImageType(it: string[]): OutputKind | null {
  const up = it.map((s) => s.toUpperCase());
  const has = (t: string) => up.includes(t);
  const mag = has("M") || has("MAGNITUDE");
  const phase = has("P") || has("PHASE");

  if (has("SWI")) return kindById("clearswi");
  if (has("GLOBALSCALING") || (has("ASPIRE") && mag)) return kindById("combined_mag");
  if (has("ASPIRE") && phase) return kindById("combined_phase");
  if (mag) return kindById("product_mag");
  if (phase) return kindById("product_phase");
  return null;
}

/**
 * Classify one file using its sidecar metadata, layered over the filename.
 *
 * Name first: the SeriesDescription / filename postfix is reliable for the
 * distinctly-named outputs (Aspire_M, EchoCombined, sensitivity-corrected, R2*,
 * B0, filtered phase, the SWI and its mIP) and is used as-is. ImageType then
 * does two things the name cannot:
 *   - Corrects the protocol-name collision: when the name resolves to the SWI
 *     but ImageType is NOT `SWI` (the real SWI is always ImageType `SWI`), the
 *     file is a Siemens product magnitude/phase whose protocol is merely named
 *     "CLEAR-SWI" - rewrite it to the product image.
 *   - Fills gaps: when the name matches nothing (anonymised SeriesDescription,
 *     numeric filenames), ImageType supplies the coarse role.
 *
 * `protocol` (normalized, from the header - see `protocolPrefix`) is stripped
 * off the front of the name before matching, leaving just the output's own
 * postfix. `matchKind`'s rightmost-wins rule already handles a keyword repeated
 * in the prefix *when the postfix survives*, but on a long protocol ICE truncates
 * the SeriesDescription to the 64-character DICOM LO limit and the postfix is
 * what gets cut: `…_CLEAR-SWI_v3_…_NE8_G2_LaplacianUnwrapped` arrives as
 * `…_NE8_G2_Laplacia`, whose only catalogue hit is the `CLEAR-SWI` sitting in the
 * protocol. Stripping the protocol leaves `_laplacia`, which matches nothing -
 * unlabelled, but no longer squatting on the SWI's slot.
 */
export function classifyWithMeta(
  meta: DicomMeta,
  stem: string,
  protocol = "",
): OutputKind | null {
  const it = meta.imageType ?? [];
  const desc = (meta.seriesDescription ?? "").trim();
  // Strip only at an `_` boundary, matching how catalogue postfixes are written.
  const trim = (s: string) => {
    const n = normalize(s);
    return protocol && n.startsWith(protocol + "_") ? n.slice(protocol.length) : n;
  };
  const byName =
    (desc && matchKind(trim(desc))) ||
    matchKind(trim(stem)) ||
    // Before ImageType: a standard SWI carries the same `SWI` marker as the
    // CLEAR-SWI, so only its name can keep it out of the CLEAR-SWI's slot.
    (desc && matchStandardSwi(trim(desc))) ||
    matchStandardSwi(trim(stem));
  const byType = it.length ? classifyByImageType(it) : null;

  // When the name resolves to the generic SWI but ImageType *positively*
  // identifies a different combined image (an ASPIRE/GlobalScaling magnitude or
  // phase), trust ImageType. We deliberately do NOT downgrade to a product image
  // on the mere absence of an `SWI` marker: some recons tag the CLEAR-SWI output
  // without one, and mislabelling the real SWI as a product hides it entirely.
  // The same holds for a name read as a standard SWI: those name rules are
  // heuristics and never outrank an explicit ASPIRE/GlobalScaling marker.
  if (
    (byName?.id === "clearswi" ||
      byName?.id === "standard_swi" ||
      byName?.id === "standard_swi_mip") &&
    (byType?.id === "combined_mag" || byType?.id === "combined_phase")
  ) {
    return byType;
  }
  // Name is authoritative when it matched; ImageType fills the gap when the name
  // matched nothing (anonymised description / numeric filenames) - including the
  // product magnitude/phase.
  return byName ?? byType;
}

/** Every `exact` catalogue name, for the bare-protocol guard below. */
const EXACT_NAMES = new Set(OUTPUT_CATALOG.flatMap((k) => k.exact ?? []));

/**
 * The folder's protocol string (e.g. `bipolar_..._clear_swi_v3`), normalized -
 * the name the bare-protocol product series carries and every real output
 * extends with an `_<postfix>`. "" when it cannot be determined.
 *
 * DICOM `ProtocolName` (0018,1030) first: it *is* the protocol string, every
 * series of the export carries it, and unlike a computed prefix it survives ICE
 * truncating a long SeriesDescription to the 64-character DICOM LO limit. That
 * truncation is not hypothetical - on a `bipolar_…_CLEAR-SWI_v3` protocol the
 * sensitivity-corrected magnitude comes out as
 * `bipolar_…_CLEAR-SW_sensitivity_corrected_mag` (the `I_v3` eaten to fit), so a
 * longest-common-prefix over the series names collapses to `…_clear_sw`, matches
 * no series, and the product magnitude is left to be mislabelled the SWI.
 *
 * Fallback for a plain-NIfTI folder with no sidecars: the name that the most
 * other names extend at an `_` boundary (and at least half of them do). The
 * boundary requirement stops a short numeric stem from "prefixing" its longer
 * siblings. `fromHeader` reports which of the two produced the answer - the
 * guesses the fallback makes need a safety net the header does not (see
 * `classify`).
 */
function protocolPrefix(
  items: { norm: string; m?: DicomMeta }[],
): { value: string; fromHeader: boolean } {
  const none = { value: "", fromHeader: false };
  if (items.length < 2) return none;

  const counts = new Map<string, number>();
  for (const { m } of items) {
    const p = normalize((m?.protocolName ?? "").trim());
    if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  let top = "";
  let topN = 0;
  for (const [p, n] of counts) {
    if (n > topN) [top, topN] = [p, n];
  }
  if (topN * 2 >= items.length) return { value: top, fromHeader: true };

  let best = "";
  let bestN = 0;
  for (const cand of new Set(items.map((i) => i.norm))) {
    if (!cand) continue;
    const n = items.filter((i) => i.norm.startsWith(cand + "_")).length;
    if (n > bestN || (n === bestN && n > 0 && cand.length < best.length)) {
      [best, bestN] = [cand, n];
    }
  }
  return bestN * 2 >= items.length ? { value: best, fromHeader: false } : none;
}

/**
 * Stems that only CLEAR-SWI.jl writes, from `writesteps` or `viewer_dir`. ICE
 * names every series with a protocol prefix plus a postfix (`…_Aspire_M`), so
 * these bare stems never occur in an ICE export and their co-occurrence
 * identifies a Julia folder. The `viewer_dir` stems matter on their own: the
 * library writes them without a `settings_swi.txt`.
 */
const JULIA_MARKER_STEMS = [
  "swiphase",
  "swimag",
  "maskforphase",
  "swi_final",
  "combinedphase",
  "sensitivity_corrected_mag",
  "combined_mag",
  "filtered_phase",
  "voxelquality",
  "estimator_mask",
];

/**
 * Two stems mean *different things* in the two pipelines, so the recompute role
 * cannot be read off the name alone. Provenance decides:
 *
 *   `combined_mag`   ICE `_Aspire_M` is the 4D PER-ECHO magnitude (the echo
 *                    combination's input). CLEAR-SWI.jl's `combined_mag` is the
 *                    3D ECHO-COMBINED magnitude (its output). Pairing it with
 *                    `sensitivity_corrected_mag` is what recovers the
 *                    sensitivity field, so in a Julia folder it is `echoCombined`.
 *
 *   `combinedphase`  ICE `_Aspire_P` is the raw WRAPPED combined phase, on which
 *                    the tanh mask is meaningless (hence the "raw phase"
 *                    warning). CLEAR-SWI.jl's `combinedphase` is the output of
 *                    `getcombinedphase`, i.e. the UNWRAPPED, HIGH-PASS-FILTERED
 *                    combined field that `createphasemask!` consumes. That is
 *                    exactly the viewer's preferred `filteredPhase` input, so in
 *                    a Julia folder it is promoted and the warning is suppressed.
 *
 * Keyed by normalized stem, not by catalogue id, so a 4D `aspireM.nii` dropped
 * into a Julia folder keeps its own `magnitude` role.
 */
const JULIA_STEM_ROLE: Record<string, OutputKind["recomputeInput"]> = {
  combined_mag: "echoCombined",
  combined_magnitude: "echoCombined",
  combinedphase: "filteredPhase",
  combined_phase: "filteredPhase",
  // CLEAR-SWI.jl thresholds the voxelquality ONCE, at 0.40, and uses the result
  // in both mask roles. Its `vq_mask` is therefore ICE's estimator
  // mask; there is no separate 0.15 display mask on that side.
  vq_mask: "estimatorMask",
  vqmask: "estimatorMask",
  estimator_mask: "estimatorMask",
};

/**
 * The ICE scaling strength as recorded on the filtered-phase
 * series' image type.
 *
 * ICE appends it as an `ImageTypeValue4` element, `STRENGTH_15`. The standard
 * DICOM `ImageType` element 4 collapses to `NONE` in Enhanced MR conversion -
 * which is why this was long believed lost - but dcm2niix also emits the
 * untouched text as `ImageTypeText`, and the token survives there. dcm2niix
 * splits on underscores, so it arrives either as one `STRENGTH_15` token or as
 * the pair `"STRENGTH", "15"`; both forms are accepted.
 *
 * Returned in ICE units. Null when the token is absent, which is the normal case
 * for any series other than the filtered phase.
 */
export function strengthFromImageType(tokens?: string[]): number | null {
  if (!tokens) return null;
  for (let i = 0; i < tokens.length; i++) {
    const t = String(tokens[i]).trim();
    const joined = /^strength[_-]?(\d+(?:\.\d+)?)$/i.exec(t);
    if (joined) {
      const v = Number(joined[1]);
      if (Number.isFinite(v) && v > 0) return v;
    }
    if (/^strength$/i.test(t) && i + 1 < tokens.length) {
      const v = Number(String(tokens[i + 1]).trim());
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return null;
}

/**
 * The relaxation mode the run used, from the same
 * `ImageTypeText` the strength travels in - ICE tags the series `RELAX_<n>`.
 *
 * It matters because the weight exports are not mode-neutral: a
 * relaxation mode = 4 run exports the ALREADY extent-gated magnitude term as
 * `_Romeo_KeepDarkWeight`, so previewing "Extended" from such a folder would gate
 * an already-gated term. A relaxation-off run is the cleanest source of all - the
 * exported phase mask is pure tanh with nothing baked in.
 *
 * Returned as the raw relaxation mode value (1 = off, 2 = balanced, 3 = strong,
 * 4 = extent-gated). Null when no series carries the token.
 */
export function relaxationFromImageType(tokens?: string[]): number | null {
  if (!tokens) return null;
  for (let i = 0; i < tokens.length; i++) {
    const t = String(tokens[i]).trim();
    const joined = /^relax[_-]?(\d+)$/i.exec(t);
    if (joined) {
      const v = Number(joined[1]);
      if (Number.isFinite(v) && v >= 1 && v <= 4) return v;
    }
    if (/^relax$/i.test(t) && i + 1 < tokens.length) {
      const v = Number(String(tokens[i + 1]).trim());
      if (Number.isFinite(v) && v >= 1 && v <= 4) return v;
    }
  }
  return null;
}

/** What CLEAR-SWI.jl and its command line write, in order of preference. */
const JULIA_SETTINGS_FILES = ["settings_swi.txt", "settings_clearswi.txt"];

/**
 * Read the phase scaling strength and type out of a CLEAR-SWI.jl
 * `settings_swi.txt`, or out of the command line's `settings_clearswi.txt` with
 * dashed keys, which is all it wrote before 1.8. Null for what is not recorded.
 *
 * The strength is the one input to the phase mask that is not carried by the
 * voxels, and defaulting it rescales the tanh (a protocol's strength can be far
 * from ICE's own default of 40, which changes the contrast severalfold).
 *
 * Two layouts are in the wild - `saveconfiguration`'s `key: value` and the
 * parity harness's annotated `key = 1.5   (ICE scaling strength = 15)` - so both separators
 * are accepted and the first number after them is taken. The strength returned is
 * in JULIA units (ICE's over ten); the annotation, when present, is ignored
 * rather than trusted, since only the leading number is the setting itself.
 */
export async function readJuliaSettings(
  files: File[],
): Promise<{ strength: number | null; scalingType: string | null }> {
  const named = (name: string) => files.find((x) => normalize(x.name) === name);
  const f = JULIA_SETTINGS_FILES.map(named).find(Boolean);
  const text = (await f?.text().catch(() => "")) ?? "";
  const strength = Number(
    /phase[-_]scaling[-_]strength\s*[:=]\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/i.exec(
      text,
    )?.[1],
  );
  const type = /phase[-_]scaling[-_]type\s*[:=]\s*:?(\w+)/i.exec(text)?.[1];
  return {
    strength: Number.isFinite(strength) && strength > 0 ? strength : null,
    scalingType: type?.toLowerCase() ?? null,
  };
}

/**
 * True when the selection looks like a CLEAR-SWI.jl `writesteps` folder. A
 * settings file that `saveconfiguration` writes is decisive; otherwise two
 * or more Julia-only stems are required so a single oddly-named ICE file cannot
 * flip a whole folder.
 */
export function detectJuliaWritesteps(
  files: File[],
  echoCounts?: Map<string, number>,
): boolean {
  if (files.some((f) => JULIA_SETTINGS_FILES.includes(normalize(f.name)))) return true;
  // CLEAR-SWI.jl writes its `combined_mag` 3D, so a 4D one rules the folder out.
  if (files.some((f) => isNifti(f.name) && isEchoCombinedStem(f.name) && (echoCounts?.get(f.name) ?? 1) > 1)) {
    return false;
  }
  const stems = new Set(
    files
      .filter((f) => isNifti(f.name) && !isMultiEchoMagnitude(f, echoCounts))
      .map((f) => normalize(stripNiftiSuffix(f.name))),
  );
  let hits = 0;
  for (const s of JULIA_MARKER_STEMS) if (stems.has(s)) hits++;
  return hits >= 2;
}

/** Stems that are CLEAR-SWI.jl's 3D echo-combined magnitude in a Julia folder
 *  and a 4D per-echo magnitude anywhere else (see `JULIA_STEM_ROLE`). */
function isEchoCombinedStem(name: string): boolean {
  return JULIA_STEM_ROLE[normalize(stripNiftiSuffix(name))] === "echoCombined";
}

/** True when this `combined_mag` is not CLEAR-SWI.jl's 3D one: its header says
 *  several echoes, or could not be read. Then it is no Julia marker and keeps
 *  its per-echo role. Without `echoCounts` nothing is known and it counts. */
function isMultiEchoMagnitude(f: File, echoCounts?: Map<string, number>): boolean {
  return isEchoCombinedStem(f.name) && !!echoCounts && echoCounts.get(f.name) !== 1;
}

/**
 * The echo count of every file whose role hangs on it (`combined_mag`), read
 * from the NIfTI header, for `classify` and `detectJuliaWritesteps`. A file
 * whose header cannot be read gets no entry.
 */
export async function readEchoCounts(files: File[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const f of files) {
    if (!isNifti(f.name) || !isEchoCombinedStem(f.name)) continue;
    const dims = await readNiftiDims(f);
    if (dims) out.set(f.name, dims[3]);
  }
  return out;
}

/**
 * Classify every NIfTI file in the selection. Non-NIfTI files are ignored.
 * `meta` (keyed by NIfTI filename) supplies DICOM-header classification for the
 * DICOM-ingest path; files without an entry fall back to filename matching.
 *
 * The Siemens product image is detected structurally: its name is the bare
 * protocol (e.g. `CLEAR-SWI`) that every CLEAR-SWI output extends
 * (`CLEAR-SWI_Aspire_M`, `CLEAR-SWI_CLEAR-SWI`, …). It collides with the SWI by
 * both filename and (when ImageType is just `M`) header, so we identify it as
 * the series whose name equals the folder's protocol (see `protocolPrefix`) and
 * label it from the M/P role - the SWI keeps its `_CLEAR-SWI` postfix and stays
 * distinct. When the protocol was only *guessed* from the name shapes (no DICOM
 * header to read it from), CLEAR-SWI.jl's bare output names (`swi`, `aspire`, …)
 * are exempt: `swi.nii` alongside `swi_mag.nii` is a real output that merely
 * happens to prefix its sibling. A header-supplied protocol needs no such
 * exemption - a Siemens protocol really can be called `CLEAR-SWI`, and then the
 * series named exactly that is the product image, not the SWI.
 */
export function classify(
  files: File[],
  meta?: Map<string, DicomMeta>,
  /** The user's raw selection, used only to sniff provenance. Defaults to
   *  `files`; pass the unfiltered pick so `settings_swi.txt` is visible, since
   *  `files` is NIfTI-only (and, on the DICOM path, converted rather than
   *  picked). */
  selection?: File[],
  /** Echo counts from `readEchoCounts`. A 4D `combined_mag` keeps its per-echo
   *  magnitude role whatever the folder looks like. */
  echoCounts?: Map<string, number>,
): ClassifiedOutput[] {
  const items = files
    .filter((f) => isNifti(f.name))
    .map((file) => {
      const stem = stripNiftiSuffix(file.name);
      const m = meta?.get(file.name);
      // SeriesDescription is cleaner than the filename for prefix detection
      // (no echo/part suffixes); fall back to the stem when it is absent.
      const norm = normalize((m?.seriesDescription ?? "").trim() || stem);
      return { file, stem, m, norm };
    });

  const { value: protocol, fromHeader } = protocolPrefix(items);
  // A guessed protocol that reads as a standard SWI (`sub-01_swi` beside
  // `sub-01_swi_mip`) is not a protocol: those are standard SWI images, and the
  // bare one must not become a product magnitude, which would feed the recompute.
  // Unless a sibling is a CLEAR-SWI output (`t2_swi_filtered_phase`): then it
  // is the protocol, and the bare series its product image. A standard SWI
  // sibling (`t2_swi_mIP_Images(SW)`) is no such evidence.
  const swiProtocol =
    !fromHeader &&
    !!protocol &&
    matchStandardSwi(protocol) !== null &&
    !items.some((i) => {
      if (!i.norm.startsWith(protocol + "_")) return false;
      const k = matchKind(i.norm);
      return k !== null && k.group !== "Comparison";
    });
  const exempt = (n: string) => !fromHeader && (EXACT_NAMES.has(n) || swiProtocol);
  // Provenance decides only the recompute *roles* below (see `JULIA_STEM_ROLE`).
  // It deliberately does NOT gate the bare-protocol product-image rule: that rule
  // is already inert on a writesteps folder, because `protocolPrefix` only ever
  // proposes a candidate that other stems extend at an `_` boundary and that at
  // least half the folder agrees on, and any bare catalogue name it did land on
  // is exempt. The short Julia stems (`swi_final`, `swimag`, `swiphase`) never
  // clear that bar, so no extra guard is needed.
  const julia = detectJuliaWritesteps(selection ?? files, echoCounts);

  return items.map(({ file, stem, m, norm }) => {
    let kind: OutputKind | null;
    if (protocol && norm === protocol && !exempt(norm)) {
      // Bare-protocol series = the Siemens product image (mag unless ImageType P).
      const isPhase = (m?.imageType ?? []).some((s) => s.toUpperCase() === "P");
      kind = kindById(isPhase ? "product_phase" : "product_mag");
    } else {
      kind = m
        ? classifyWithMeta(m, stem, fromHeader ? protocol : "")
        : // A name extending the guessed protocol is an output of that protocol,
          // not a standard SWI, whatever its words.
          (matchKind(stem) ??
          (protocol && norm.startsWith(protocol + "_") && !swiProtocol
            ? null
            : matchStandardSwi(stem)));
    }
    // Re-point the two stems whose recompute role depends on which pipeline wrote
    // the folder (see JULIA_STEM_ROLE). Copy rather than mutate: the catalogue
    // entry is shared across files, and the id is preserved so lookups by id and
    // the grouped UI are unaffected.
    if (julia && kind && !isMultiEchoMagnitude(file, echoCounts)) {
      const role = JULIA_STEM_ROLE[normalize(stem)];
      if (role && role !== kind.recomputeInput) {
        kind = { ...kind, recomputeInput: role };
      }
    }
    return { file, stem, kind };
  });
}

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------
// What the voxel values MEAN once `scl_slope`/`scl_inter` have been applied.
//
// Every entry below was read off real ICE exports (the per-frame
// PixelValueTransformationSequence of the DICOM, which is where ICE puts the
// rescale -- NOT the shared functional group) and cross-checked against the
// recon stage that writes it. `RescaleType` is `US` (unspecified) on every series,
// so DICOM itself declares no units and this table is the only place that knows.
//
// The honest default is `null`: many ICE outputs are display codes on 0-4095
// with `RescaleSlope = 1`, and calling those "a.u." in a colorbar is more
// informative than inventing a unit. A `note` is shown under the colorbar when
// the scaling carries a caveat worth stating at the point of use.
export interface OutputUnits {
  /** Unit symbol for the colorbar caption, or null when the values carry no
   *  physical unit. */
  unit: string | null;
  /** One-line caveat about the scaling, shown under the colorbar. */
  note?: string;
}

export const OUTPUT_UNITS: Record<string, OutputUnits> = {
  // --- genuinely physical -------------------------------------------------
  // slope 1000/4096, intercept -500: raw 0-4095 spans exactly +/- the B0 range setting.
  romeo_b0: { unit: "Hz", note: "full scale is ± the B0 range setting, ±500 Hz by default" },
  // The recon sets RescaleSlope = 1/10 and documents "original value in Hz",
  // i.e. a rate in s^-1.
  r2star: { unit: "1/s" },
  // The recon sets RescaleSlope = 1000/2e4, "value in s, times 1000 -> ms".
  t2star: { unit: "ms" },
  // slope 2pi/4096*... -> measured slope 0.0153398, intercept -31.4159 = -10*pi.
  romeo_p: { unit: "rad" },

  // --- dimensionless, but genuinely normalised ----------------------------
  // All four carry RescaleSlope = 1/4095, so they arrive as true 0-1 fractions.
  voxelquality: { unit: null, note: "dimensionless, 0-1" },
  clearswi_relaxation_weight: { unit: null, note: "dimensionless, 0-1" },
  weight_vq: { unit: null, note: "dimensionless, 0-1" },
  weight_keepdark: { unit: null, note: "dimensionless, 0-1" },
  phase_trust_weight: { unit: null, note: "dimensionless, 0-1" },
  romeo_mask: { unit: null, note: "binary 0/1" },
  romeo_estimator_mask: { unit: null, note: "binary 0/1" },
  voxelquality_mask: { unit: null, note: "binary 0/1" },
  phase_brain_mask: { unit: null, note: "binary 0/1" },

  // --- phase that is NOT in radians ---------------------------------------
  // The recon writes RescaleSlope = 2, RescaleIntercept = -4096 for these,
  // so the scaled value spans +/-4096 representing +/-pi. Multiply by pi/4096 for
  // radians. Deliberately not labelled "rad": that would be wrong by 4096/pi.
  combined_phase: { unit: null, note: "Siemens phase codes: ±4096 ≙ ±π rad" },
  product_phase: { unit: null, note: "Siemens phase codes: ±4096 ≙ ±π rad" },
  uncorrected_phase: { unit: null, note: "Siemens phase codes: ±4096 ≙ ±π rad" },

  // --- voxel-count scaling ---------------------------------------------------
  // The exported values are the true radians multiplied by the voxel count
  // (nx*ny*nz).
  laplacian: {
    unit: null,
    note: "scaled by the voxel count — divide by nx·ny·nz for rad",
  },

  // --- adaptive or relative scalings --------------------------------------
  // RescaleSlope is set per volume from the data, so the numbers are comparable
  // within one volume and not across volumes.
  clearswi_filtered_phase: { unit: null, note: "per-volume adaptive scaling" },
  sensitivity: { unit: null, note: "relative gain, normalised per volume" },
  sensitivity_corrected_mag: { unit: null, note: "normalised per volume" },

  // --- display codes -------------------------------------------------------
  // RescaleSlope = 1, so these arrive as the raw 0-4095 display range.
  m0: { unit: null, note: "display codes 0-4095 (ICE exports M0 with no rescale)" },
  qmetric: { unit: null, note: "display codes 0-4095" },
  clearswi_phasemask: { unit: null, note: "display codes 0-4095 (divide by 4095 for 0-1)" },
};

/** Units for a classified output, or null when the catalogue has no entry. */
export function unitsFor(kind: OutputKind | null | undefined): OutputUnits | null {
  if (!kind) return null;
  return OUTPUT_UNITS[kind.id] ?? null;
}

/** Whether an output is quantitative enough to deserve a colorbar. */
export function wantsColorbar(kind: OutputKind | null | undefined): boolean {
  if (!kind) return false;
  return kind.role === "quantitative" || kind.role === "fieldmap";
}
