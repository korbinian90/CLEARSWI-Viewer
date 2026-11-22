// Grouping ICE DICOM exports into series, so conversion can be staged instead
// of done in one blocking pass.
//
// Why this exists: convertDicomFolder() hands every .dcm in the folder to
// dcm2niix at once, and nothing renders until all of it is done. On a full
// CLEAR-SWI export that is 60+ series and tens of seconds of staring at
// "Converting…" before the one image anybody wants to see first appears.
//
// The ICE export names files `EnhancedMRImage_<SeriesDescription>_NNNNN.dcm`, so
// the series a file belongs to is recoverable from its NAME, with no conversion
// and no header read. That is enough to convert the CLEAR-SWI series first, show
// it, and bring up the rest afterwards.
//
// NOTE on the trailing index: `_NNNNN` is a GLOBAL image counter, not a
// per-series one, and it maps to different echoes between runs. It is therefore
// only ever stripped, never interpreted - the SeriesDescription is the identity.

import { matchKind, type OutputKind } from "./classify";

export interface DicomSeries {
  /** Human-readable series identity: the SeriesDescription, from whichever of
   *  the two layouts the folder uses. Shared by every file of the series (all
   *  echoes, all slices). */
  stem: string;
  files: File[];
  /** Catalogue match from the name alone. Refined from the DICOM header after
   *  conversion, which is authoritative; this is only good enough to decide the
   *  conversion ORDER. */
  kind: OutputKind | null;
}

/** Strip the ICE export's fixed prefix and its trailing global image index. */
export function dicomSeriesStem(name: string): string {
  return name
    .replace(/\.dcm$/i, "")
    .replace(/^EnhancedMRImage_/i, "")
    .replace(/_\d+$/, "");
}

/** Directory part of a picked file's path, "" when the pick was flat. */
function dirOf(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string })
    .webkitRelativePath;
  const path = rel && rel.length > 0 ? rel : file.name;
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut);
}

/**
 * Series identity for one file. TWO layouts have to work, and they put the
 * SeriesDescription in different places:
 *
 *   offline recon   flat folder, `EnhancedMRImage_<SeriesDescription>_NNNNN.dcm`
 *                    -> the FILENAME is the identity.
 *   scanner export   one folder per series, `<SeriesDescription>_<n>_MR/1.dcm`
 *                    -> the FOLDER is the identity and the filename is just an
 *                       index carrying nothing.
 *
 * Keying on the filename alone broke the second case badly: every series'
 * `1.dcm` grouped together, so each series got split across as many conversion
 * calls as it had slices and each call saw one slice of many series.
 *
 * So: a purely numeric (or empty) stem means the filename has no identity in it,
 * and the containing folder is used instead.
 */
function seriesIdentity(file: File): { key: string; label: string } {
  const dir = dirOf(file);
  const stem = dicomSeriesStem(file.name);
  if (/^\d*$/.test(stem)) {
    const leaf = dir.slice(dir.lastIndexOf("/") + 1);
    return { key: dir || stem, label: leaf || stem };
  }
  // Flat layout: include the directory so two folders holding identically named
  // series stay separate.
  return { key: dir ? `${dir}/${stem}` : stem, label: stem };
}

/**
 * Group DICOM files into series without reading any headers. Insertion order is
 * preserved so a folder that is already in a sensible order stays that way.
 */
export function groupDicomSeries(files: File[]): DicomSeries[] {
  const bySeries = new Map<string, DicomSeries>();
  for (const file of files) {
    const { key, label } = seriesIdentity(file);
    let s = bySeries.get(key);
    if (!s) {
      s = { stem: label, files: [], kind: matchKind(label) };
      bySeries.set(key, s);
    }
    s.files.push(file);
  }
  return [...bySeries.values()];
}

/**
 * Order series for staged conversion: the thing the user came to look at first,
 * then the rest.
 *
 * The head of the list is what gets converted before anything renders, so it is
 * deliberately just ONE series. Preference order:
 *   1. the CLEAR-SWI image itself
 *   2. its mIP, then its magnitude - the next most likely first look
 *   3. failing all that, the smallest series, so the first paint is quick
 *
 * Everything after the head keeps its original order.
 */
export function orderForDisplay(series: DicomSeries[]): DicomSeries[] {
  if (series.length <= 1) return series;
  const PREFERRED = ["clearswi", "clearswi_mip", "clearswi_mag"];
  let head: DicomSeries | undefined;
  for (const id of PREFERRED) {
    head = series.find((s) => s.kind?.id === id);
    if (head) break;
  }
  if (!head) {
    head = series.reduce((a, b) => (b.files.length < a.files.length ? b : a));
  }
  return [head, ...series.filter((s) => s !== head)];
}
