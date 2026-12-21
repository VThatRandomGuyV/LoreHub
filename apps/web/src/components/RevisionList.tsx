/** Revisions newest first, grouped by day: the Commits page and a file's history (W6). */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { Button, IconButton } from "@primer/react";
import type { Icon } from "@primer/octicons-react";
import type { RevisionSummary } from "@lorehub/api-types";
import { timesOf } from "../lib/authors.ts";
import { shortHash } from "../lib/format.ts";
import { mergeNote } from "../lib/merge.ts";
import { firstLine, visibleMessage } from "../lib/text.ts";
import { Byline } from "./Byline.tsx";
import { CommitIcon } from "./Icons.tsx";

export interface RevisionRow {
  revision: RevisionSummary;
  /** Where the message and the hash lead. */
  to: string;
  /** What the row's icon button opens; none when there is nothing to open. */
  open: { to: string; icon: Icon; label: string } | null;
  /** Under the byline: what this revision did, for a list about one file. */
  detail?: ReactNode;
  /** A line between this row and the older ones. */
  after?: ReactNode;
}

const day = (ms: number | null) => ms === null ? "an unknown date" : new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Consecutive revisions of the same day, in the given order. */
function byDay(rows: RevisionRow[]): Array<{ day: string; rows: RevisionRow[] }> {
  const groups: Array<{ day: string; rows: RevisionRow[] }> = [];
  for (const r of rows) {
    // The time the page shows for the revision: Git's authored time when valid, else Lore's.
    const t = timesOf(r.revision);
    const d = day(t.kind === "git" ? t.authored.ms : t.dated);
    const last = groups.at(-1);
    if (last && last.day === d) last.rows.push(r);
    else groups.push({ day: d, rows: [r] });
  }
  return groups;
}

/** `title`: what a day's rows are, "Commits" or "Changes". */
export function RevisionList({ rows, title }: { rows: RevisionRow[]; title: string }) {
  return byDay(rows).map((g, i) => (
    <div key={`${g.day}:${i}`} className="relative mb-2 pb-4 pl-7">
      <span aria-hidden="true" className="absolute top-6 bottom-0 left-[7px] w-0.5 bg-line" />
      <h2 className="mb-2 flex items-center gap-2 text-sm text-muted">
        <CommitIcon className="absolute left-0 bg-canvas text-muted" />
        {title} on {g.day}
      </h2>
      <ol className="divide-y divide-line rounded-md border border-line">
        {g.rows.flatMap(({ revision: r, to, open, detail, after }) => [
          <li key={r.revision} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 hover:bg-subtle">
            <div className="min-w-0 grow basis-60">
              <Link to={to} className="text-base font-semibold break-words text-fg hover:text-link hover:underline">
                {r.message === null ? <span className="font-normal text-muted italic">No message</span> : visibleMessage(firstLine(r.message)) || <span className="font-normal text-muted italic">Empty message</span>}
              </Link>
              <p className="mt-1 text-xs text-muted">
                <Byline revision={r} /> · #{r.number}{mergeNote(r) !== null && <> · {mergeNote(r)}</>}
              </p>
              {detail}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button as={Link} to={to} size="small" className="font-mono" title={r.revision}>{shortHash(r.revision)}</Button>
              {open && <IconButton as={Link} to={open.to} size="small" icon={open.icon} aria-label={open.label} />}
            </div>
          </li>,
          ...(after ? [<li key={`${r.revision}:after`} className="bg-subtle px-4 py-2 text-xs text-muted">{after}</li>] : []),
        ])}
      </ol>
    </div>
  ));
}
