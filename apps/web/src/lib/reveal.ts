/**
 * Opening one changed file from the summary or the file tree (UI improvement 1). Pure: the
 * revision page applies the plan, then scrolls to the file's box and moves the focus there.
 *
 * The "With semantic changes" filter lists a file by its own changes only (`listedUnderFilter`),
 * the same predicate the page draws with. A sidecar with none is hidden under the filter even when
 * its asset has changes, so opening it must switch the filter off (F3 of the PR #61 review).
 * Since PR #64 the page passes its whole listing rule (lib/filefilter.ts: search, types, coverage
 * and that filter), and switches off the filters that hide the file.
 */

/** Whether a file is listed: every file without the filter, only one with changes found under it. */
export const listedUnderFilter = (changes: number, onlyChanges: boolean): boolean => !onlyChanges || changes > 0;

export interface RevealRow {
  key: string;
  /** The index of the asset this file is a sidecar of, or -1. */
  owner: number;
  /** Changes found in this file (report.ts changesFound), 0 without a usable report. */
  changes: number;
  /** In the generated group: a generated or local file, or a sidecar drawn inside one. */
  inGenerated: boolean;
}

export interface RevealPlan {
  /** Boxes to open: the file's, and its asset's when it is drawn inside it. */
  open: string[];
  openGenerated: boolean;
  /** Switch filters off: they hide the file. */
  clearFilter: boolean;
}

/** `listed`: whether the page lists a row under its current filters (one row, by its index). */
export function revealPlan(rows: ReadonlyArray<RevealRow>, index: number, listed: (index: number) => boolean): RevealPlan {
  const r = rows[index]!;
  return {
    open: r.owner >= 0 ? [r.key, rows[r.owner]!.key] : [r.key],
    openGenerated: r.inGenerated,
    clearFilter: !listed(index),
  };
}
