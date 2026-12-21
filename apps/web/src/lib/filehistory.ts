/**
 * What the file history page says about its list (W6): where a separate earlier file begins, what
 * a merge entry leaves out, and why the list ends. The API's facts only (api-types
 * FileHistoryPage): no guess about reverts, renames or who wrote a change. Pure: no DOM, no React.
 */
import type { FileHistoryEntry, FileHistoryPage } from "@lorehub/api-types";
import { mergeOf } from "./merge.ts";
import { visibleName } from "./text.ts";

/**
 * Whether the opened path is a file at the opened revision, from the newest entry of its history
 * (the first page's, whichever page is shown). `null`: not known, so nothing is claimed or linked.
 */
export function fileAt(newest: FileHistoryEntry | undefined, path: string):
  { state: "present" } | { state: "removed"; number: number } | { state: "moved"; number: number; to: string } | null {
  if (newest === undefined) return null;
  const number = newest.revision.number;
  if (newest.kind === "removed") return { state: "removed", number };
  if (newest.path === path) return { state: "present" };
  return newest.kind === "moved" && newest.previousPath === path ? { state: "moved", number, to: newest.path } : null;
}

/** The entry adds the file and older entries follow: they belong to an earlier, separate file at the same path. */
export const startsOverAt = (page: Pick<FileHistoryPage, "entries" | "next">, i: number): boolean =>
  page.entries[i]!.kind === "added" && (i < page.entries.length - 1 || page.next !== null);

export const EARLIER_FILE = "An earlier file had the same path. The file above was added as a new one; the changes below are the earlier file's.";

/**
 * What a merge entry leaves out. A Lore merge keeps the merged branch: `branch` is its last
 * revision. A Git import flattens a merge into one revision, and the merged commits aren't in Lore.
 */
export function mergeGap(e: FileHistoryEntry): { text: string; branch: string | null } | null {
  const native = e.revision.parents[1] ?? null;
  if (native !== null) return { text: "This is the merge's whole change to the file; the merged branch's own changes to it aren't listed separately.", branch: native };
  if (mergeOf(e.revision) === null) return null;
  return { text: "This is the Git merge's whole change to the file. The merged branch's own commits weren't imported, so its separate changes can't be listed.", branch: null };
}

/**
 * How merges appear among these entries. Lore leaves out a merge that brought in a file its
 * branch had added, and nothing in the list tells where; an imported Git merge is always listed.
 * Each rule is given only when entries of its kind are shown, and named when both are.
 */
export function aboutMerges(entries: readonly FileHistoryEntry[]): string[] {
  const git = entries.some(e => e.revision.git !== null), lore = entries.some(e => e.revision.git === null);
  return [
    ...(lore ? [`${git ? "For revisions made in Lore: when" : "When"} a merge brought in a file that the merged branch had added, that branch's revisions are listed and the merge isn't.`] : []),
    ...(git ? [`${lore ? "For revisions imported from Git: a" : "Imported from Git: a"} merge is listed as one revision, also when it added the file. The merged branch's own commits weren't imported.`] : []),
  ];
}

/** Why the list stops, or null when it goes on (`next`). `gap`: older changes are, or may be, missing. */
export function endOfHistory(page: Pick<FileHistoryPage, "entries" | "end">): { text: string; gap: boolean } | null {
  const last = page.entries.at(-1);
  if (page.end === null || last === undefined) return null;
  const at = `#${last.revision.number}`;
  if (page.end === "copied") {
    return { text: `The file was copied in ${at}${last.previousPath === undefined ? "" : ` from ${visibleName(last.previousPath)}`}. Changes to the original before that aren't listed.`, gap: true };
  }
  if (page.end === "unknown") return { text: "Lore's history of this file stops here without the revision that added it. Older changes may be missing.", gap: true };
  const alsoBefore = page.end === "search_limit" ? " LoreHub found no earlier file at this path, but did not search the whole history before that." : "";
  const start = `The start of the recorded history: the file was added in ${at}.`;
  // Before the repository's first revision there is nothing to miss.
  if (last.revision.parents.length === 0) return { text: start, gap: false };
  return {
    text: `${start}${alsoBefore} If it had another name before, `
      + (last.revision.git
        ? "changes under that name aren't listed: a Git import records a rename as a removal and an addition."
        : "and the rename wasn't recorded in Lore as a move, changes under that name aren't listed."),
    gap: false,
  };
}

/** Which of a revision's changed files a link names (`?file=`): exactly one, or why none is opened. */
export function linkedFile(paths: readonly string[], file: string): { index: number } | { problem: "missing" | "ambiguous" } {
  const found = paths.flatMap((p, i) => (p === file ? [i] : []));
  return found.length === 1 ? { index: found[0]! } : { problem: found.length === 0 ? "missing" : "ambiguous" };
}
