# CLEARSWI.jl fixture

Synthetic data, no subject data. A small multi-echo gradient-echo phantom (40 x 40 x 16 voxels,
1 x 1 x 2 mm, three echoes at 5, 10 and 15 ms): an ellipsoid with T2\* decay and a smooth
receive-coil bias, three cylinders as veins, a background field that wraps across the echoes,
and complex Gaussian noise.

- Generator: `viewer/scripts/make-clearswi-fixture.jl`
- Processed with CLEARSWI.jl 1.8.0 from the Julia General registry (Julia 1.13.0,
  MriResearchTools 3.8.1, ROMEO 1.7.0), default options, `viewer_dir` and `writesteps` set
- Used by `viewer/src/processing/clearswi-jl.test.ts`

| Folder | Files |
| --- | --- |
| `input/` | `mag.nii.gz`, `phase.nii.gz`: the 4D inputs given to CLEARSWI.jl |
| `output/` | the `viewer_dir` files (`combined_mag`, `sensitivity_corrected_mag`, `filtered_phase`, `voxelquality`, `estimator_mask`), `settings_swi.txt` and `citations_swi.txt`, and `swi` and `mip` as in the CLEARSWI.jl README |
| `steps/` | `swimag`, `swiphase` from `writesteps`, the two factors of the SWI |

Licence: MIT, as part of this repository.
