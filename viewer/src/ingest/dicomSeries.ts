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
  /** SeriesDescription as it appears in the filename, shared by every file of
   *  the series (all echoes, all slices). This is the series identity. */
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

/**
 * Group DICOM files into series by filename. Insertion order is preserved so a
 * folder that is already in a sensible order stays that way.
 */
export function groupDicomSeries(files: File[]): DicomSeries[] {
  const bySeries = new Map<string, DicomSeries>();
  for (const file of files) {
    const stem = dicomSeriesStem(file.name);
    let s = bySeries.get(stem);
    if (!s) {
      s = { stem, files: [], kind: matchKind(stem) };
      bySeries.set(stem, s);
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
