// DICOM -> NIfTI conversion via dcm2niix compiled to WebAssembly, run in a Web
// Worker. The whole toolchain is vendored locally (worker.jpeg.js +
// dcm2niix.jpeg.js + dcm2niix.jpeg.wasm) and pulled in with `?worker&inline`, so
// Vite base64-inlines the worker AND the wasm into the single self-contained
// index.html. Nothing is fetched at runtime - it works offline under file://.
//
// This mirrors the proven pattern in the sibling MRSI-VoxelSpectrum-App viewer.
// We convert the picked DICOMs to NIfTI once at folder-ingest time; the rest of
// the app (classify, display, live recompute) then runs unchanged on NIfTI, so
// the per-voxel pipeline never has to know about DICOM. The conversion is a
// one-off (not per-slider), so the file-in/file-out wasm round-trip is fine -
// the same reasoning that rules niimath out for the per-voxel math does not
// apply here.

import Dcm2niixWorker from "./worker.jpeg.js?worker&inline";
import { concatEchoesToNifti } from "./nifti";

/** Default dcm2niix arguments for the CLEAR-SWI exports:
 *   -f %d  name each output by its DICOM SeriesDescription, so the CLEAR-SWI
 *          postfix (`_Aspire_M`, `_CLEAR-SWI_filtered_phase`, ...) survives into
 *          the filename and the classifier matches it exactly as for a real
 *          NIfTI export. dcm2niix also rescales phase series to radians and
 *          carries the slope/intercept into the header.
 *
 * Note: we deliberately do NOT pass `-m y`. Merging a multi-echo series into a
 * 4D volume re-hands dcm2niix's x-axis (the merged srow flips sign) relative to
 * the single-volume 3D series, which would silently misalign the voxel-wise
 * recompute. Instead we let each echo convert as its own (correctly oriented)
 * volume and stack them ourselves (`stackEchoes`).
 */
export const CLEARSWI_DCM2NIIX_ARGS = ["-f", "%d"];

interface ConformedFile {
  file: File;
  webkitRelativePath: string;
}

interface WorkerResult {
  type?: "error";
  message?: string;
  convertedFiles?: File[];
  exitCode?: number;
}

/**
 * Convert a flat list of DICOM `File`s to NIfTI `File`s with dcm2niix-wasm.
 * Resolves to the produced `.nii` / `.nii.gz` files (JSON sidecars and other
 * outputs are dropped). dcm2niix exit code 0 (success) and 3 (some series
 * converted, some skipped) are both treated as success, matching the wasm
 * wrapper's contract.
 */
export async function runDcm2niix(
  files: File[],
  args: string[] = CLEARSWI_DCM2NIIX_ARGS,
): Promise<File[]> {
  if (!files || files.length === 0) return [];

  const worker = new Dcm2niixWorker();

  return new Promise<File[]>((resolve, reject) => {
    // Guard only the worker spin-up (wasm load); the conversion itself can take
    // arbitrarily long for large multi-echo volumes and is not timed out.
    const initTimeout = setTimeout(() => {
      worker.terminate();
      reject(new Error("dcm2niix worker initialisation timed out"));
    }, 20000);

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: string };
      if (data && data.type === "ready") {
        clearTimeout(initTimeout);

        const conformedFileList: ConformedFile[] = Array.from(files).map(
          (file) => ({
            file,
            webkitRelativePath: file.webkitRelativePath || file.name,
          }),
        );

        // The worker prepends ["-o", outDir] and appends the input dir, so we
        // pass only the conversion flags. A fresh copy: the worker mutates it.
        worker.postMessage({ fileList: conformedFileList, cmd: [...args] });

        worker.onmessage = (e: MessageEvent) => {
          worker.terminate();
          const res = e.data as WorkerResult;
          if (res.type === "error") {
            reject(new Error(res.message ?? "dcm2niix conversion failed"));
            return;
          }
          const { convertedFiles = [], exitCode } = res;
          if (exitCode === 0 || exitCode === 3) {
            resolve(convertedFiles.filter((f) => /\.nii(\.gz)?$/i.test(f.name)));
          } else {
            reject(new Error(`dcm2niix exited with code ${exitCode}`));
          }
        };
      }
    };

    worker.onerror = (err: ErrorEvent) => {
      clearTimeout(initTimeout);
      worker.terminate();
      reject(new Error(`dcm2niix worker failed to load: ${err.message}`));
    };
  });
}

/** True for filenames that look like DICOM (`.dcm` / `.dicom`, case-insensitive).
 *  The CLEAR-SWI ICE DICOM export writes `*.dcm`; the raw ICE `.ima`
 *  dumps that may sit alongside are deliberately excluded (they are not standard
 *  DICOM and dcm2niix cannot read them). */
export function isDicomName(name: string): boolean {
  return /\.(dcm|dicom)$/i.test(name);
}

/** Parse dcm2niix's per-echo filename suffix, e.g. `..._e2` / `..._e2_ph`. The
 *  group key is the name with the echo index removed (so all echoes of a series
 *  share it, and magnitude vs `_ph` phase stay distinct); `echo` is the 1-based
 *  echo number for ordering. Returns null for names without an `_e<N>` token. */
function echoParts(
  name: string,
): { key: string; echo: number; rest: string; ext: string } | null {
  const m = name.match(/^(.*?)_e(\d+)(_ph|_real|_imaginary)?(\.nii(?:\.gz)?)$/i);
  if (!m) return null;
  return { key: m[1] + (m[3] ?? ""), echo: parseInt(m[2], 10), rest: m[3] ?? "", ext: m[4] };
}

/**
 * Stack dcm2niix's per-echo outputs into 4D. Files that share a series (same
 * `echoParts.key`) and have more than one echo are concatenated into one 4D
 * NIfTI in echo order (so `_Aspire_M_e1..e4` -> a 4D `_Aspire_M`, which the live
 * recompute combines); single-volume outputs pass through unchanged. Stacking
 * preserves each echo's exact voxels and the shared geometry (see
 * `concatEchoesToNifti`), keeping every recompute input on one voxel grid.
 */
export async function stackEchoes(files: File[]): Promise<File[]> {
  const groups = new Map<string, { echo: number; file: File }[]>();
  const passthrough: File[] = [];
  for (const f of files) {
    const p = echoParts(f.name);
    if (!p) {
      passthrough.push(f);
      continue;
    }
    const g = groups.get(p.key);
    if (g) g.push({ echo: p.echo, file: f });
    else groups.set(p.key, [{ echo: p.echo, file: f }]);
  }

  const stacked: File[] = [];
  for (const [key, members] of groups) {
    if (members.length === 1) {
      // Single echo (e.g. the combined filtered phase): keep it as-is.
      stacked.push(members[0].file);
      continue;
    }
    members.sort((a, b) => a.echo - b.echo);
    const p = echoParts(members[0].file.name)!;
    stacked.push(
      await concatEchoesToNifti(members.map((m) => m.file), `${key}${p.ext}`),
    );
  }
  return [...stacked, ...passthrough];
}

/**
 * Full DICOM -> NIfTI ingest: convert with dcm2niix-wasm, then stack per-echo
 * outputs into 4D. Returns NIfTI `File`s ready for the classifier.
 */
export async function convertDicomFolder(files: File[]): Promise<File[]> {
  const converted = await runDcm2niix(files);
  return stackEchoes(converted);
}
