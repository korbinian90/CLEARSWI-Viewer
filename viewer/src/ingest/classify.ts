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
    exact: ["mip", "clearswi_mip", "swi_mip"],
    requirement: "Needs 3D / ≥8 slices",
  },
  {
    id: "clearswi_mag",
    label: "CLEAR-SWI magnitude",
    group: "CLEAR-SWI",
    role: "magnitude",
    defaultColormap: "gray",
    patterns: ["_clear_swi_mag"],
    exact: ["swimag"],
  },
  {
    id: "clearswi_phasemask",
    label: "CLEAR-SWI phase mask",
    group: "CLEAR-SWI",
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
    exact: ["swi", "clearswi", "clear_swi", "swi_final"],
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
    // CLEAR-SWI.jl `writesteps` only. The smooth coil-sensitivity (receive bias)
    // field that is divided out of the echo-combined magnitude.
    id: "sensitivity",
    label: "Coil sensitivity field",
    group: "CLEAR-SWI",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_sensitivity_field"],
    exact: ["sensitivity", "sensitivity_field"],
  },
  {
    // CLEAR-SWI.jl `writesteps` only: the brain mask the high-pass smoother and
    // the tanh-scale median are confined to (`robustmask` of echo 1, or the
    // voxelquality mask on the branch builds).
    id: "phase_brain_mask",
    label: "Brain mask (for phase)",
    group: "CLEAR-SWI",
    role: "mask",
    defaultColormap: "gray",
    patterns: [],
    exact: ["maskforphase", "mask_for_phase", "vq_mask", "brainmask", "mask"],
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
    exact: ["aspirem", "aspire_m", "input_mag", "input_magnitude", "mag"],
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
    exact: ["aspirep", "aspire_p", "input_phase"],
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
  },
  {
    id: "romeo_mask",
    label: "ROMEO mask",
    group: "Phase / field maps",
    role: "mask",
    defaultColormap: "gray",
    patterns: ["_romeo_mask"],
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
    exact: ["unwrappedphase", "unwrapped_phase", "lapunwrapped"],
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
    id: "voxelquality",
    label: "Voxel quality (ROMEO)",
    group: "Phase / field maps",
    role: "quantitative",
    defaultColormap: "viridis",
    patterns: ["_voxelquality"],
    exact: ["vq", "voxelquality"],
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

/** DICOM header fields used for classification, read from the dcm2niix BIDS
 *  JSON sidecar. All optional - any may be absent (e.g. anonymised exports drop
 *  SeriesDescription), but `imageType` is virtually always present. */
export interface DicomMeta {
  /** ImageType (0008,0008), e.g. `["ORIGINAL","PRIMARY","M","ND","SWI"]`. */
  imageType?: string[];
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
  return best?.kind ?? null;
}

const BY_ID = new Map(OUTPUT_CATALOG.map((k) => [k.id, k]));
function kindById(id: string): OutputKind | null {
  return BY_ID.get(id) ?? null;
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
 */
export function classifyWithMeta(meta: DicomMeta, stem: string): OutputKind | null {
  const it = meta.imageType ?? [];
  const desc = (meta.seriesDescription ?? "").trim();
  const byName = (desc && matchKind(desc)) || matchKind(stem);
  const byType = it.length ? classifyByImageType(it) : null;

  // When the name resolves to the generic SWI but ImageType *positively*
  // identifies a different combined image (an ASPIRE/GlobalScaling magnitude or
  // phase), trust ImageType. We deliberately do NOT downgrade to a product image
  // on the mere absence of an `SWI` marker: some recons tag the CLEAR-SWI output
  // without one, and mislabelling the real SWI as a product hides it entirely.
  if (
    byName?.id === "clearswi" &&
    (byType?.id === "combined_mag" || byType?.id === "combined_phase")
  ) {
    return byType;
  }
  // Name is authoritative when it matched; ImageType fills the gap when the name
  // matched nothing (anonymised description / numeric filenames) - including the
  // product magnitude/phase.
  return byName ?? byType;
}

/**
 * Longest common prefix of the normalized names (the shared protocol prefix,
 * e.g. `clear_swi` when every series is `CLEAR-SWI[_…]`). "" when there is no
 * shared prefix or fewer than two names. Used to spot the bare-protocol series.
 */
function commonPrefix(norms: string[]): string {
  if (norms.length < 2) return "";
  let p = norms[0];
  for (let i = 1; i < norms.length && p; i++) {
    const n = norms[i];
    let j = 0;
    while (j < p.length && j < n.length && p[j] === n[j]) j++;
    p = p.slice(0, j);
  }
  return p;
}

/**
 * Stems that only CLEAR-SWI.jl's `writesteps` produces. ICE names every series
 * with a protocol prefix plus a postfix (`…_Aspire_M`), so these bare stems never
 * occur in an ICE export and their co-occurrence identifies a Julia folder.
 */
const JULIA_MARKER_STEMS = [
  "swiphase",
  "swimag",
  "maskforphase",
  "swi_final",
  "combinedphase",
  "sensitivity_corrected_mag",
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
};

/**
 * True when the selection looks like a CLEAR-SWI.jl `writesteps` folder. The
 * `settings_swi.txt` that `saveconfiguration` writes is decisive; otherwise two
 * or more Julia-only stems are required so a single oddly-named ICE file cannot
 * flip a whole folder.
 */
export function detectJuliaWritesteps(files: File[]): boolean {
  if (files.some((f) => normalize(f.name) === "settings_swi.txt")) return true;
  const stems = new Set(
    files
      .filter((f) => isNifti(f.name))
      .map((f) => normalize(stripNiftiSuffix(f.name))),
  );
  let hits = 0;
  for (const s of JULIA_MARKER_STEMS) if (stems.has(s)) hits++;
  return hits >= 2;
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
 * the series whose name equals the folder's common prefix and label it from the
 * M/P role - the SWI keeps its `_CLEAR-SWI` postfix and stays distinct.
 */
export function classify(
  files: File[],
  meta?: Map<string, DicomMeta>,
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

  // The bare-protocol / common-prefix trick is an ICE-export convention. A Julia
  // writesteps folder has no shared protocol prefix, and its short stems can
  // share an accidental one (`swi_final` / `swimag` / `swiphase` -> `swi`), which
  // would wrongly flag one series as the Siemens product image. Skip it there.
  const julia = detectJuliaWritesteps(files);
  const protocol = julia ? "" : commonPrefix(items.map((i) => i.norm));

  return items.map(({ file, stem, m, norm }) => {
    let kind: OutputKind | null;
    if (protocol && norm === protocol) {
      // Bare-protocol series = the Siemens product image (mag unless ImageType P).
      const isPhase = (m?.imageType ?? []).some((s) => s.toUpperCase() === "P");
      kind = kindById(isPhase ? "product_phase" : "product_mag");
    } else {
      kind = m ? classifyWithMeta(m, stem) : matchKind(stem);
    }
    // Re-point the two stems whose recompute role depends on which pipeline wrote
    // the folder (see JULIA_STEM_ROLE). Copy rather than mutate: the catalogue
    // entry is shared across files, and the id is preserved so lookups by id and
    // the grouped UI are unaffected.
    if (julia && kind) {
      const role = JULIA_STEM_ROLE[normalize(stem)];
      if (role && role !== kind.recomputeInput) {
        kind = { ...kind, recomputeInput: role };
      }
    }
    return { file, stem, kind };
  });
}
