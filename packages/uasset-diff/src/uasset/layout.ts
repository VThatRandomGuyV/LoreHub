/**
 * The byte layout of a package: which bytes belong to what, validated, so that a comparison
 * can say exactly which data it decoded, which it compared only as a hash, and which it did
 * not compare at all (docs/format-support.md, "Generic comparison").
 *
 * An editor-saved UE5 package is, in file order:
 *
 *   [0, first export)          header: summary, name/import/export tables, thumbnails, asset
 *                              registry data and the other index tables. Not compared directly.
 *   export serial ranges       one per export, back to back: native data before the tagged
 *                              properties, the tagged properties, native data after them.
 *   [last export, trailer)     data the package writes after its exports (bulk data stored
 *                              inline, when there is any).
 *   [trailer, end of file)     the package trailer (FPackageTrailer): its payload table and the
 *                              payloads stored in this file, such as editor source data.
 *
 * Bulk data can also live outside the file (.ubulk / .uptnl sidecars, or a virtualization
 * backend the trailer only references); none of that is in these regions, so nothing here
 * claims to cover a file's bulk data.
 *
 * The layout is rejected, never guessed, when the summary's header size is not inside the file
 * (or ends before the export table starts), an export's range is outside the file or starts
 * inside the header, its script offsets fall outside its range, or two exports overlap. Bytes between exports (a gap)
 * are kept as their own region: nothing claims them.
 */
import type { Package } from "./package.ts";

export type RegionKind = "header" | "gap" | "after-exports" | "trailer";

export interface Region {
  kind: RegionKind;
  /** Absolute offsets, end exclusive. */
  start: number;
  end: number;
}

export interface Layout {
  /** Problems that make the layout unusable; empty when it is valid. Fixed wording, no file data. */
  problems: string[];
  /** Regions outside the exports, in file order. Empty when the layout is not valid. */
  regions: Region[];
}

/** Validates the export ranges and lists the regions around them. Never throws. */
export function packageLayout(pkg: Pick<Package, "objects" | "bytes" | "offsets">): Layout {
  const size = pkg.bytes.byteLength;
  const problems: string[] = [];
  const ok = (n: number) => Number.isSafeInteger(n) && n >= 0;
  for (const o of pkg.objects) {
    const { start, scriptStart, scriptEnd, end } = o.range;
    if (![start, scriptStart, scriptEnd, end].every(ok) || end < start || end > size) {
      problems.push(`export ${o.index} has a byte range outside the file`);
    } else if (!(start <= scriptStart && scriptStart <= scriptEnd && scriptEnd <= end)) {
      problems.push(`export ${o.index} has property offsets outside its byte range`);
    }
  }
  // The header ends where the summary says (TotalHeaderSize), not where the export table
  // starts: the table is inside the header (F090).
  const headerEnd = pkg.offsets.totalHeaderSize;
  if (!ok(headerEnd) || headerEnd > size || headerEnd < pkg.offsets.exportOffset) problems.push("the package header size is not valid");
  if (problems.length) return { problems, regions: [] };

  // Empty exports take no bytes and so cannot overlap anything.
  const ranges = pkg.objects.map(o => o.range).filter(r => r.end > r.start).sort((a, b) => a.start - b.start);
  const first = ranges.length ? ranges[0]!.start : size;
  if (ranges.length && first < headerEnd) problems.push("an export starts inside the package header");
  const regions: Region[] = [];
  // The header is what the summary says it is; bytes between it and the first export are a gap.
  const head = ranges.length ? headerEnd : size;
  if (head > 0) regions.push({ kind: "header", start: 0, end: head });
  let at = head;
  for (const r of ranges) {
    if (r.start < at) { problems.push("two exports overlap"); break; }
    if (r.start > at) regions.push({ kind: "gap", start: at, end: r.start });
    at = r.end;
  }
  if (problems.length) return { problems, regions: [] };

  // After the exports: split at the trailer only when the summary's offset says where it is.
  const toc = pkg.offsets.payloadTocOffset;
  if (ranges.length && Number.isSafeInteger(toc) && toc >= at && toc <= size) {
    if (toc > at) regions.push({ kind: "after-exports", start: at, end: toc });
    if (size > toc) regions.push({ kind: "trailer", start: toc, end: size });
  } else if (size > at) {
    regions.push({ kind: "after-exports", start: at, end: size });
  }
  return { problems, regions };
}

/** How a region is described to people. Deliberately says what is not covered. */
export const REGION_LABEL: Record<RegionKind, string> = {
  header: "package header (summary, name/import/export tables, thumbnail, asset registry data)",
  gap: "bytes between exports that no export claims",
  "after-exports": "package data after the exports (inline bulk data, if any)",
  trailer: "package trailer (payload table and the payloads stored in this file)",
};
