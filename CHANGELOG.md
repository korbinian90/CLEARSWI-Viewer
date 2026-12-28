# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [Unreleased]

### Changed

- NiiVue updated from 1.0.0-rc.11 to 1.0.0-rc.335, still pinned to an exact version and still on
  the WebGL2 backend.
- Files dropped on the image itself are no longer loaded; they showed under the name and units of the
  selected output. Folders are loaded with the folder picker as before.
- NiiVue's own keyboard shortcuts over the image (H/J/K/L, A, C, Ctrl+U/D) are off, its new default.

### Fixed

- The colorbar caption of a quantitative output (R2*, T2*, B0, ...) now shows the displayed range
  as soon as the output is loaded, instead of only after the window was changed by dragging.
- The colorbar caption is hidden while a label colormap (Random, Freesurfer, ...) is selected, since
  NiiVue draws no continuous colorbar for those.
- The value in the status bar is read again after switching outputs or recomputing; it used to keep
  the previous output's value next to the new unit until the crosshair moved.
- Switching to another output and back before it has loaded no longer shows the other output under
  the first one's name.
- Recomputing works after leaving a DICOM folder that is still converting; it used to wait forever.
- Picking a new folder clears the image, and an output that cannot be read shows a message instead of
  the previous image and crosshair position.
- While another output loads for longer than a moment, a message covers the previous image, which used
  to stay visible under the new name.
- Live recomputation from NIfTI-2 inputs keeps their voxel size and orientation; the recomputed
  volumes used to come out with zero spacing and a zero affine.
- The scaling types positive, negative and triangular are disabled, with a note, when the phase
  scale comes from the exported data; they used to show the tanh result there without saying so.

## [0.8.0] - 2026-12-07

### Added

- First public release under the MIT licence.
- Live recomputation for CLEARSWI.jl 1.8.0 output written with `viewer_dir`, loaded with the
  multi-echo magnitude given to CLEARSWI.jl; tested for parity on a synthetic phantom.
- A standard SWI and its mIP are listed under "Comparison" for display next to the CLEAR-SWI
  outputs; they never feed the recomputation.
