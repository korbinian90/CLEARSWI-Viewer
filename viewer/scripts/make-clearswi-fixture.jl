# Generates the synthetic CLEARSWI.jl fixture used by the viewer's unit tests
# (viewer/src/processing/fixtures/clearswi-jl/).
#
# It builds a small multi-echo gradient-echo phantom: an ellipsoid "head" with
# T2* decay and a smooth receive-coil bias, three cylinders as "veins" (shorter
# T2*, a frequency shift that makes their phase grow with TE, and the exterior
# dipole pattern of a cylinder perpendicular to B0), a smooth background field
# that wraps across the echoes, and complex Gaussian noise. It then runs the
# public CLEARSWI.jl release on it as its README describes, with
# `viewer_dir` set, and writes:
#
#   input/   mag.nii.gz, phase.nii.gz      the 4D inputs given to CLEARSWI.jl
#   output/  the `viewer_dir` files (combined_mag, sensitivity_corrected_mag,
#            filtered_phase, voxelquality, estimator_mask), settings_swi.txt and
#            citations_swi.txt from `saveconfiguration`, and swi.nii.gz and
#            mip.nii.gz as in the README example
#   steps/   swimag.nii.gz, swiphase.nii.gz from `writesteps`, the two factors
#            of the SWI, for the stage-by-stage comparison
#
# The data are synthetic; no subject data are involved. The voxel count is a
# perfect square (160^2), so CLEARSWI.jl's quantile sampling covers every voxel
# and the softplus offset can be reproduced exactly.
#
# Usage, from any directory (the package version is pinned on purpose):
#
#   julia --project=<env> -e 'using Pkg; Pkg.add(name="CLEARSWI", version="1.8.0"); Pkg.add("CodecZlib")'
#   julia --project=<env> viewer/scripts/make-clearswi-fixture.jl
#
# The noise comes from Julia's default random number generator with a fixed
# seed; another Julia version may draw different noise. Regenerating there may
# change the files; the tests only depend on CLEARSWI.jl's outputs being
# consistent with its inputs.

using CLEARSWI
using CodecZlib
using Random

const OUT = joinpath(@__DIR__, "..", "src", "processing", "fixtures", "clearswi-jl")
const NX, NY, NZ = 40, 40, 16
const VOXEL_MM = (1.0, 1.0, 2.0)
const TES = [5.0, 10.0, 15.0] # ms
const NOISE = 0.01

function phantom()
    Random.seed!(20261204)
    cx, cy, cz = (NX + 1) / 2, (NY + 1) / 2, (NZ + 1) / 2
    mag = zeros(Float32, NX, NY, NZ, length(TES))
    phase = zeros(Float32, NX, NY, NZ, length(TES))
    for z in 1:NZ, y in 1:NY, x in 1:NX
        # positions in mm, relative to the centre
        px, py, pz = (x - cx) * VOXEL_MM[1], (y - cy) * VOXEL_MM[2], (z - cz) * VOXEL_MM[3]
        inhead = (px / 17)^2 + (py / 15)^2 + (pz / 14)^2 <= 1

        r2s = 1 / 35   # tissue, 1/ms
        df = 0.0       # local frequency offset, Hz
        if inhead
            # two veins parallel to B0 (z): uniform shift inside, none outside
            for (vx, vy, rad, shift) in ((-6.0, 3.0, 1.6, 8.0), (7.0, -5.0, 1.2, 10.0))
                if (px - vx)^2 + (py - vy)^2 <= rad^2
                    r2s = 1 / 12
                    df += shift
                end
            end
            # one vein perpendicular to B0, along x: inside shift plus the 2D
            # exterior dipole pattern  shift/2 * (rad/r)^2 * cos(2 phi)
            vy, vz, rad, shift = 8.0, 2.0, 1.4, 9.0
            dy, dz = py - vy, pz - vz
            r = sqrt(dy^2 + dz^2)
            if r <= rad
                r2s = 1 / 12
                df += -shift / 6
            else
                cos2phi = (dz^2 - dy^2) / r^2
                df += shift / 2 * (rad / r)^2 * cos2phi
            end
        end

        # smooth background field (Hz), wraps across the echoes
        b0 = 25 + 1.8 * px - 1.2 * py + 0.9 * pz + 0.04 * (px^2 - py^2)
        # receive-coil bias that the sensitivity correction should remove
        coil = 1.0 + 0.5 * exp(-((px - 20)^2 + (py + 5)^2) / 300)
        rho = inhead ? 1.0 : 0.0

        for (e, te) in enumerate(TES)
            s = rho * coil * exp(-te * r2s) * cis(2pi * (b0 + df) * te / 1000 + 0.4)
            s += NOISE * complex(randn(), randn())
            mag[x, y, z, e] = abs(s)
            phase[x, y, z, e] = angle(s)
        end
    end
    return mag, phase
end

function gzip_copy(src, dst)
    mkpath(dirname(dst))
    write(dst, transcode(GzipCompressor, read(src)))
end

function main()
    work = mktempdir()
    mag, phase = phantom()
    savenii(mag, "mag", work; voxel_size=VOXEL_MM)
    savenii(phase, "phase", work; voxel_size=VOXEL_MM)

    # as in the CLEARSWI.jl README: read the inputs back from disk
    magvol = readmag(joinpath(work, "mag.nii"))
    phasevol = readphase(joinpath(work, "phase.nii"))
    data = Data(magvol, phasevol, magvol.header, TES)

    # relative folder names, so settings_swi.txt records no local path
    outdir = joinpath(work, "output")
    stepsdir = joinpath(work, "steps")
    cd(work) do
        mkpath("output")
        mkpath("steps")
        options = Options(viewer_dir="output", writesteps="steps")
        saveconfiguration(options, "output")
        swi = calculateSWI(data, options)
        mip = createMIP(swi)
        savenii(swi, joinpath("output", "swi.nii"); header=magvol.header)
        savenii(mip, joinpath("output", "mip.nii"); header=magvol.header)
    end

    for sub in ("input", "output", "steps") # README.md stays
        rm(joinpath(OUT, sub); recursive=true, force=true)
    end
    for name in ("mag", "phase")
        gzip_copy(joinpath(work, "$name.nii"), joinpath(OUT, "input", "$name.nii.gz"))
    end
    for name in ("combined_mag", "sensitivity_corrected_mag", "filtered_phase",
                 "voxelquality", "estimator_mask", "swi", "mip")
        gzip_copy(joinpath(outdir, "$name.nii"), joinpath(OUT, "output", "$name.nii.gz"))
    end
    for name in ("settings_swi.txt", "citations_swi.txt")
        cp(joinpath(outdir, name), joinpath(OUT, "output", name))
    end
    for name in ("swimag", "swiphase")
        gzip_copy(joinpath(stepsdir, "$name.nii"), joinpath(OUT, "steps", "$name.nii.gz"))
    end

    version = pkgversion(CLEARSWI)
    println("CLEARSWI.jl $version, Julia $VERSION")
    println("wrote ", normpath(OUT))
end

main()
