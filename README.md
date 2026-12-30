# CLEAR-SWI Viewer

**Research use only. Not a medical device. Not intended for diagnosis, treatment or clinical decisions.**

A browser-based viewer for the outputs of a [CLEAR-SWI](https://doi.org/10.1016/j.neuroimage.2021.118175)
reconstruction of multi-echo gradient-echo data. Drop in a folder of NIfTI or DICOM files and
inspect the SWI, magnitude, phase, field maps and quantitative maps in a WebGL viewer
([NiiVue](https://github.com/niivue/niivue)). When the per-echo magnitude and the filtered phase
are present, the later part of CLEAR-SWI (echo combination, magnitude scaling, phase mask, SWI
and minimum-intensity projection) can be recomputed live with sliders.

Everything runs client-side: no server, no upload, no network access. The app builds to a single
self-contained `index.html` that opens from the local file system.

## Use it

- Online: <https://korbinian90.github.io/CLEARSWI-Viewer/>, the latest release. The page only reads
  the files you drop into it, in your browser; nothing is uploaded.
- Offline: download the HTML file from the [latest release](https://github.com/korbinian90/CLEARSWI-Viewer/releases/latest)
  and open it in a current desktop browser with WebGL2.

## Build from source

Requires Node.js (CI uses version 24).

```bash
cd viewer
npm ci
npm run dev          # local development server
npm run build        # viewer/dist/index.html (single self-contained file)
```

Open `viewer/dist/index.html` in a current desktop browser with WebGL2; no server is needed.

Tests and checks:

```bash
cd viewer
npm test             # unit tests
npm run check        # Svelte and TypeScript checks
npm run coverage     # unit tests with coverage
npm run build && npm run test:e2e    # browser smoke test of the built page, needs Chrome
```

## What it loads

NIfTI (`.nii`, `.nii.gz`) or DICOM (`.dcm`, including enhanced MR). DICOM is converted to NIfTI
in the browser with a WebAssembly build of [dcm2niix](https://github.com/rordenlab/dcm2niix)
that is bundled into the single HTML file, so it also works offline. Per-echo series are merged
into one 4D volume.

Files are recognised by the postfix of their name or series description (case-insensitive,
`-` and `_` treated alike):

| Group | Postfixes |
| --- | --- |
| CLEAR-SWI | `_CLEAR-SWI`, `_CLEAR-SWI_mIP`, `_CLEAR-SWI_Mag`, `_CLEAR-SWI_phasemask`, `_CLEAR-SWI_filtered_phase`, `_CLEAR-SWI_relaxation_weight`, `_EchoCombined`, `_sensitivity_corrected_mag` |
| Coil combination | `_Aspire_M`, `_Vrc_M`, `_storedPO_M`, `_Aspire_P`, `_Vrc_P`, `_storedPO_P`, `_Qmetric`, `_magOfCxSum` |
| Phase and field maps | `_Romeo_P`, `_Romeo_B0`, `_LaplacianUnwrapped`, `_Romeo_Mask`, `_Romeo_Estimator_Mask`, `_Romeo_VoxelQuality` |
| Quantitative | `_R2star`, `_T2star`, `_M0` |

The left panel lists the full catalogue: outputs that are present can be opened, absent ones are
greyed out with a note on what they need (for example, R2\*, T2\* and M0 need at least three
echoes).

**CLEARSWI.jl.** The output of [CLEARSWI.jl](https://github.com/korbinian90/CLEARSWI.jl) 1.8.0
supports the live recomputation when it was run with the `viewer_dir` option. Load the
`viewer_dir` files (`combined_mag`, `sensitivity_corrected_mag`, `filtered_phase`,
`voxelquality`, `estimator_mask`) together with the 4D multi-echo magnitude given to CLEARSWI.jl,
named `mag`, `magnitude` or `aspireM`. The input phase (`phase`), the SWI and mIP (`swi`,
`clearswi`, `mip`) and `settings_swi.txt` are recognised too; the scaling strength is read from
`settings_swi.txt` (or
`settings_clearswi.txt`), without it the slider starts at CLEARSWI.jl's default of 4. With CLEARSWI.jl's
default options the recomputed phase mask matches its `swiphase`, and the recomputed SWI and mIP
(over the same 7 slices) match its own up to one global intensity scale.

**Standard SWI.** An SWI that is not a CLEAR-SWI output, such as the scanner's own SWI and mIP
series or a NIfTI with `swi` as a word after the first in its name (for example
`sub-01_swi.nii.gz`), is listed under "Comparison". It can be loaded alongside the CLEAR-SWI
outputs for comparison only: it is never used by the recomputation. A file named just `swi` is
taken as the CLEARSWI.jl output.

## Live recomputation

With a 4D per-echo magnitude and a phase loaded, the right panel recomputes:

1. echo combination: SNR-weighted (root sum of squares), average, last echo or a chosen echo;
2. optional sensitivity correction, when the echo-combined and sensitivity-corrected magnitudes
   are both present;
3. optional softplus magnitude scaling;
4. the phase mask from the phase with a strength control, with optional weighting at the brain
   boundary by voxel quality (including a soft border shell);
5. SWI as magnitude times phase mask;
6. minimum-intensity projection over a chosen number of slices.

The phase mask uses the high-pass filtered phase (`_CLEAR-SWI_filtered_phase`) when it is
present; the combined phase is only a fallback. The viewer does not filter the phase itself:
it expects the high-pass filtering to have been done in the reconstruction. Spatial smoothing is
used only for the optional boundary weighting (on the brain mask and the voxel quality), and the
minimum-intensity projection combines neighbouring slices. The result is written as NIfTI in the
input geometry and overlays the inputs exactly.

## Citation

If you use this software, please cite it (see [CITATION.cff](CITATION.cff)) and the CLEAR-SWI
method:

Eckstein K, Bachrata B, Hangel G, et al. Improved susceptibility weighted imaging at ultra-high
field using bipolar multi-echo acquisition and optimized image processing: CLEAR-SWI.
NeuroImage. 2021;237:118175. https://doi.org/10.1016/j.neuroimage.2021.118175

## License

MIT, see [LICENSE](LICENSE). Third-party components and their licences are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
