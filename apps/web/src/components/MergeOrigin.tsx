/**
 * An imported Git merge on the revision page (docs/git-import.md, "Merges"; owner walkthrough
 * W1): who made the merge, the commits it brought in and their authors, and for each changed file
 * whether the merge kept the merged branch's version or has a combined version none of its parents
 * had. These are facts about whole file versions, never about who wrote a line, and a combined
 * version is never attributed to anyone. Names are recorded claims, not verified accounts. When
 * the import did not record the merged commits, the panel says so.
 */
import type { MergeDetail, MergedCommit, MergedPath, RevisionDetail } from "@lorehub/api-types";
import { Label } from "@primer/react";
import { AUTHOR_UNKNOWN, gitTime, NAME_NOTE, peopleOf, recordedName } from "../lib/authors.ts";
import { mergeLead } from "../lib/merge.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";

/** Rows shown in each list before the rest are counted. */
const MAX_ROWS = 300;
const short = (id: string) => id.slice(0, 10);

function Who({ name }: { name: string | null }) {
  const n = recordedName(name);
  return n === null ? <span className="italic">{AUTHOR_UNKNOWN}</span> : <span className="font-medium text-fg" title={NAME_NOTE}>{visibleName(n)}</span>;
}

function CommitLine({ c }: { c: MergedCommit }) {
  const t = c.authored ? gitTime(c.authored) : null;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 py-0.5">
      <code className="font-mono text-xs text-muted" title={`Git commit ${c.commit}`}>{short(c.commit)}</code>
      <Who name={c.author} />
      {t && <time className="text-xs text-muted" dateTime={new Date(t.ms).toISOString()} title={`${t.original} (in Git)`}>{t.local}</time>}
      <span className="min-w-0 break-words">{visibleMessage(c.subject) || <span className="italic text-muted">Empty message</span>}</span>
      {c.merge && <Label size="small" variant="secondary">merge on the branch</Label>}
    </li>
  );
}

/** What is known about the version the merge kept, for a file taken from the merged branch. */
function KeptVersion({ p, detail }: { p: MergedPath; detail: MergeDetail }) {
  const source = p.source === null ? null : detail.commits[p.source] ?? null;
  if (p.version === "one_commit" && source) return <>this file version from <Who name={source.author} />'s commit <code className="font-mono">{short(source.commit)}</code></>;
  if (p.version === "several_commits") return <>several merged commits produced this version; which one is not known</>;
  if (p.version === "branch_did_not_change") return <>not changed on the merged branch: the merge kept the branch's older version over the first parent's</>;
  return <>which merged commit produced this version is not known</>;
}

function Files({ detail }: { detail: MergeDetail }) {
  const made = detail.paths.filter(p => p.origin === "combined_in_merge");
  const from = detail.paths.filter(p => p.origin === "merged_branch");
  const unlisted = detail.pathsTotal - detail.paths.length;
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-link">Where each changed file came from ({detail.pathsTotal})</summary>
      {made.length > 0 && (
        <>
          <p className="mt-2 font-medium text-fg">Combined in the merge ({made.length})</p>
          <p className="text-xs">The merge's version is none of its parents' versions. Git may have combined both sides' edits on its own, or the merge resolved a conflict or edited the file: which one, and who wrote these lines, is not recorded.</p>
          <ul className="mt-1">
            {made.slice(0, MAX_ROWS).map(p => (
              <li key={p.path} className="break-all py-0.5"><code className="font-mono text-xs text-fg">{p.path}</code>
                {p.commits.length > 0 && <span className="text-xs"> · changed on the branch by {p.commits.map(i => recordedName(detail.commits[i]?.author ?? null) ?? AUTHOR_UNKNOWN).filter((n, k, a) => a.indexOf(n) === k).map(visibleName).join(", ")}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {from.length > 0 && (
        <>
          <p className="mt-2 font-medium text-fg">Taken from the merged branch ({from.length})</p>
          <p className="text-xs">The commit named made the whole file version the merge kept; lines in it may have been written earlier, by others.</p>
          <ul className="mt-1">
            {from.slice(0, MAX_ROWS).map(p => (
              <li key={p.path} className="break-all py-0.5"><code className="font-mono text-xs text-fg">{p.path}</code>
                <span className="text-xs"> · <KeptVersion p={p} detail={detail} /></span>
              </li>
            ))}
          </ul>
        </>
      )}
      {(made.length > MAX_ROWS || from.length > MAX_ROWS || unlisted > 0) && (
        <p className="mt-2 text-xs italic">{unlisted > 0 ? `${unlisted} more files were not recorded. ` : ""}{made.length > MAX_ROWS || from.length > MAX_ROWS ? `Lists show their first ${MAX_ROWS}.` : ""}</p>
      )}
    </details>
  );
}

export function MergeOrigin({ detail: d }: { detail: RevisionDetail }) {
  const merge = d.git?.merge;
  if (!merge) return null;
  const lead = mergeLead(merge, peopleOf(d).author, d.git!.parents.length);
  const record = merge.state === "recorded" ? d.mergeDetail ?? null : null;
  return (
    <section className="mb-6 rounded-md border border-line bg-subtle px-4 py-3 text-sm text-muted" aria-label="Git merge">
      <p className="text-fg">{lead}</p>
      {record && merge.state === "recorded" && (
        <>
          <details className="mt-2" open={record.commits.length <= 10}>
            <summary className="cursor-pointer text-link">Merged commits ({merge.commits})</summary>
            <ol className="mt-1">{record.commits.slice(0, MAX_ROWS).map(c => <CommitLine key={c.commit} c={c} />)}</ol>
            {merge.commitsListed < merge.commits && <p className="mt-1 text-xs italic">Only the first {merge.commitsListed} were recorded.</p>}
          </details>
          {record.pathsTotal > 0 && <Files detail={record} />}
        </>
      )}
    </section>
  );
}
