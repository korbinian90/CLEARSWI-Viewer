// Classify a folder of NIfTI files against the CLEAR-SWI ICE pipeline output
// catalogue.
//
// Every ICE output carries a fixed SequenceDescription postfix (e.g.
// `_CLEAR-SWI`, `_Romeo_B0`). After DICOM -> NIfTI conversion that postfix
// survives in the filename, so we can classify purely by name match - no
// header parse. Matching is deliberately flexible: case-insensitive, and `-`
// and `_` are treated as interchangeable, so `CLEAR-SWI`, `clear_swi` and
// `CLEAR_SWI` all resolve to the same kind.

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
   *  First catalogue entry whose pattern is found in the (normalized) filename
   *  stem wins, so more specific entries must precede their prefixes. */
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
   *  `phase` = the raw combined phase, used only as a fallback), or the pair used
   *  to recover the coil-sensitivity field (`echoCombined` / `correctedMag`). */
  recomputeInput?:
    | "magnitude"
    | "phase"
    | "filteredPhase"
    | "echoCombined"
    | "correctedMag";
}

// Order matters: longer / more specific postfixes come before the prefixes
// they extend (e.g. `_clear_swi_mag` before `_clear_swi`).
export const OUTPUT_CATALOG: OutputKind[] = [
  // ---- CLEAR-SWI core outputs --------------------------------------------
  {
    id: "clearswi_mip",
    label: "CLEAR-SWI mIP",
    group: "CLEAR-SWI",
    role: "mip",
    defaultColormap: "gray",
    patterns: ["_clear_swi_mip"],
    exact: ["mip", "clearswi_mip"],
    requirement: "Needs 3D / ≥8 slices",
  },
  {
    id: "clearswi_mag",
    label: "CLEAR-SWI magnitude",
    group: "CLEAR-SWI",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_clear_swi_mag"],
  },
  {
    id: "clearswi_phasemask",
    label: "CLEAR-SWI phase mask",
    group: "CLEAR-SWI",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_clear_swi_phasemask"],
    exact: ["clear_swi_phase", "clearswi_phase", "phasemask", "phase_mask"],
  },
  {
    // The pre-tanh, high-pass-filtered combined phase (ICE filtered-phase export,
    // already in radians). This is the preferred phase input for the live mask
    // recompute. Must precede `clearswi` since its name contains `_clear_swi`.
    id: "clearswi_filtered_phase",
    label: "CLEAR-SWI filtered phase",
    group: "CLEAR-SWI",
    role: "phase",
    defaultColormap: "gray",
    patterns: ["_filtered_phase"],
    exact: ["filtered_phase", "clear_swi_filtered_phase"],
    requirement: "Needs the filtered-phase export",
    recomputeInput: "filteredPhase",
  },
  {
    id: "clearswi",
    label: "CLEAR-SWI",
    group: "CLEAR-SWI",
    role: "swi",
    defaultColormap: "gray",
    patterns: ["_clear_swi"],
    exact: ["swi", "clearswi", "clear_swi"],
  },
  {
    id: "echo_combined",
    label: "Echo-combined magnitude",
    group: "CLEAR-SWI",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_echocombined"],
    requirement: "Multi-echo only",
    recomputeInput: "echoCombined",
  },
  {
    id: "sensitivity_corrected_mag",
    label: "Sensitivity-corrected magnitude",
    group: "CLEAR-SWI",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_sensitivity_corrected_mag"],
    exact: ["corrected_magnitude", "corrected_mag", "sensitivity_corrected"],
    recomputeInput: "correctedMag",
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
    patterns: ["_magofcxsum"],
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
  },
  {
    id: "romeo_mask",
    label: "ROMEO mask",
    group: "Phase / field maps",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_romeo_mask"],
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
];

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

/** Match a single filename stem to a catalogue kind (first specific match).
 *  Exact whole-stem names (CLEAR-SWI.jl outputs) are tried before the substring
 *  postfix patterns (ICE DICOM-export outputs). */
export function matchKind(stem: string): OutputKind | null {
  const norm = normalize(stem);
  for (const kind of OUTPUT_CATALOG) {
    if (kind.exact?.includes(norm)) return kind;
    if (kind.patterns.some((p) => norm.includes(p))) return kind;
  }
  return null;
}

/** Classify every NIfTI file in the selection. Non-NIfTI files are ignored. */
export function classify(files: File[]): ClassifiedOutput[] {
  const out: ClassifiedOutput[] = [];
  for (const file of files) {
    if (!isNifti(file.name)) continue;
    const stem = stripNiftiSuffix(file.name);
    out.push({ file, stem, kind: matchKind(stem) });
  }
  return out;
}
