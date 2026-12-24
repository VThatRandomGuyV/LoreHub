/**
 * Whether one revision comes before another in Lore's line of history, and which ones lie between
 * (docs/builds.md, "Builds in the browser").
 *
 * The line follows first parents, like the Commits page: a revision that was only merged into it
 * is not on it. Lore's own listing is not taken at its word: each entry must be the first parent
 * that the entry before it names. So `found` and `start` are proven, and anything else is `unknown`.
 */
import type { HistoryPage, RevisionSummary } from "@lorehub/api-types";

/** How many revisions of a line are looked at, the one it starts from included. None beyond them is ever asked about. */
export const MAX_FOLLOWED = 1000;

export interface Line {
  /** `found`: a wanted revision is on the line. `start`: it isn't, the whole line was read. `unknown`: neither could be shown. */
  end: "found" | "start" | "unknown";
  /** The wanted revision that was met first. */
  found: string | null;
  /** The line down to there, newest first, without the wanted one. */
  revisions: RevisionSummary[];
}

/** Reads the line from `from`, itself included, until `wanted` says yes. `page` lists the history from a revision; what it throws goes on to the caller. */
export async function followFirstParents(page: (from: string) => Promise<HistoryPage>, from: string, wanted: (revision: string) => boolean): Promise<Line> {
  const revisions: RevisionSummary[] = [];
  const line = (end: Line["end"], found: string | null = null): Line => ({ end, found, revisions });
  let next: string | undefined = from;
  while (next !== undefined) {
    const entries: RevisionSummary[] = (await page(next)).revisions;
    if (entries.length === 0) return line("unknown");
    for (const entry of entries) {
      if (entry.revision !== next) return line("unknown");
      if (wanted(entry.revision)) return line("found", entry.revision);
      revisions.push(entry);
      next = entry.parents[0];
      if (next !== undefined && revisions.length === MAX_FOLLOWED) return line("unknown");
    }
  }
  return line("start");
}
