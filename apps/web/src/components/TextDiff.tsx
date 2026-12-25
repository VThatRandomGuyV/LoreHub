/**
 * A text diff of one changed file, on demand (design
 * docs/design/semantic-diff-integration.md, section 9.5). Opening it fetches the two versions
 * of that file and nothing else. It does not depend on the semantic report. The diff itself is
 * made by lib/textdiff.ts.
 */
import { Fragment, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { ChangedPath } from "@lorehub/api-types";
import { formatSize } from "../lib/format.ts";
import { plural, textDiffSides } from "../lib/report.ts";
import { formattingOnly, opensByDefault, textHeadline } from "../lib/sidecars.ts";
import { routes } from "../lib/routes.ts";
import { hasBidiControls, visibleMessage } from "../lib/text.ts";
import { diffText, TEXT_DIFF_LIMITS, type DiffRow, type Hunk, type TextDiff } from "../lib/textdiff.ts";
import { useBlob, useIdentityAgreement } from "../queries.ts";
import { ErrorView, Loading } from "./States.tsx";

/** Diff lines put on the page before "Show all". */
export const INITIAL_ROWS = 500;

interface Side { rev: string; path: string }
/**
 * Lines added and removed in a loaded text diff, for the file's header (PR #63). `only`: what
 * changed when no line's text did ("Line endings only", R63-1), shown instead of +0 −0.
 */
export interface TextTotals { added: number; removed: number; only: string | null }

interface Context {
  server: string; repo: string; branch: string | null; repositoryId: string; label: string;
  /** Called with the diff's line totals once both versions are loaded and diffed as text. */
  onTotals?: (totals: TextTotals) => void;
}

/** Reports a text diff's totals to the header: only a real line diff, never a binary or identical file. */
function useReportTotals(diff: TextDiff | null, onTotals: Context["onTotals"]) {
  const added = diff?.kind === "diff" ? diff.addedLines : null;
  const removed = diff?.kind === "diff" ? diff.removedLines : null;
  const only = diff?.kind === "diff" ? formattingOnly(diff) : null;
  useEffect(() => {
    if (added !== null && removed !== null) onTotals?.({ added, removed, only });
  }, [added, removed, only, onTotals]);
}

/** "Show source text diff" for one changed path. Nothing when there are no two versions to compare. */
export function TextDiffToggle({ change, base, revision, ...context }: Context & { change: ChangedPath; base: string | null; revision: string }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const sides = textDiffSides(change, base, revision);
  if (!sides) return null;
  return (
    <div className="mt-1 font-sans text-sm">
      <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)} className="rounded text-xs text-link hover:underline">
        {open ? "Hide source text diff" : "Show source text diff"}{" "}<span className="sr-only">of {context.label}</span>
      </button>
      <div id={panel}>{open && <FileTextDiff {...sides} {...context} />}</div>
    </div>
  );
}

/**
 * A text diff loaded with the page (G1.5 PR 3): a headline "text diff +5 −1", open at first when
 * it is small (lib/sidecars.ts SMALL_TEXT_DIFF changed lines), closed with its headline otherwise.
 * Only for the first few text files of a revision; the rest keep "Show source text diff".
 */
export function AutoTextDiff({ change, base, revision, ...context }: Context & { change: ChangedPath; base: string | null; revision: string }) {
  const sides = textDiffSides(change, base, revision);
  if (!sides) return null;
  return <LoadedTextDiff {...sides} {...context} />;
}

function LoadedTextDiff({ server, repo, branch, repositoryId, label, onTotals, before, after }: Context & { before: Side; after: Side }) {
  const oldBlob = useBlob(server, repo, before.rev, before.path);
  const newBlob = useBlob(server, repo, after.rev, after.path);
  const oldConflict = useIdentityAgreement(server, repo, repositoryId, oldBlob.data?.repositoryId);
  const newConflict = useIdentityAgreement(server, repo, repositoryId, newBlob.data?.repositoryId);
  const diff = useMemo(() => (oldBlob.data && newBlob.data ? diffText(oldBlob.data.bytes, newBlob.data.bytes, { hasBidi: hasBidiControls }) : null), [oldBlob.data, newBlob.data]);
  useReportTotals(conflictFree(diff, oldBlob.data?.repositoryId, newBlob.data?.repositoryId, repositoryId), onTotals);
  const [open, setOpen] = useState<boolean | null>(null);
  const panel = useId();
  const conflict = oldConflict ?? newConflict;
  if (conflict) return <ErrorView error={conflict} />;
  const failed = oldBlob.isError ? oldBlob : newBlob.isError ? newBlob : null;
  if (failed) return <div className="mt-1"><ErrorView error={failed.error} onRetry={() => void failed.refetch()} /></div>;
  if (!diff) return <p className="mt-1 text-xs text-muted">Loading the text diff…</p>;
  if (diff.kind !== "diff") return <div className="mt-1 font-sans text-sm"><DiffOfBytes before={oldBlob.data!.bytes} after={newBlob.data!.bytes} label={label} /></div>;
  const shown = open ?? opensByDefault(diff.addedLines, diff.removedLines);
  const link = (side: Side, text: string) => <Link to={routes.blob(server, repo, side.rev, side.path, branch)} className="text-link hover:underline">{text}</Link>;
  return (
    <div className="mt-1 font-sans text-sm">
      <button type="button" aria-expanded={shown} aria-controls={panel} onClick={() => setOpen(!shown)} className="rounded text-xs text-link hover:underline">
        {formattingOnly(diff) === null ? textHeadline(diff.addedLines, diff.removedLines) : `text diff: ${formattingOnly(diff)!.toLowerCase()}`}{" "}<span className="sr-only">of {label}</span>
      </button>
      <div id={panel}>
        {shown && (
          <div className="mt-2">
            <ShownDiff diff={diff} label={label} />
            <p className="mt-1 text-xs">Open {link(before, "the version before")} or {link(after, "the version after")}.</p>
          </div>
        )}
      </div>
    </div>
  );
}

function FileTextDiff({ server, repo, branch, repositoryId, label, onTotals, before, after }: Context & { before: Side; after: Side }) {
  const oldBlob = useBlob(server, repo, before.rev, before.path);
  const newBlob = useBlob(server, repo, after.rev, after.path);
  // Both versions must come from the repository whose changed paths are on screen.
  const oldConflict = useIdentityAgreement(server, repo, repositoryId, oldBlob.data?.repositoryId);
  const newConflict = useIdentityAgreement(server, repo, repositoryId, newBlob.data?.repositoryId);
  const conflict = oldConflict ?? newConflict;
  if (conflict) return <ErrorView error={conflict} />;

  const link = (side: Side, text: string) => <Link to={routes.blob(server, repo, side.rev, side.path, branch)} className="text-link hover:underline">{text}</Link>;
  const links = <p className="mt-1 text-xs">Open {link(before, "the version before")} or {link(after, "the version after")}.</p>;
  const failed = oldBlob.isError ? oldBlob : newBlob.isError ? newBlob : null;
  if (failed) return <div className="mt-2"><ErrorView error={failed.error} onRetry={() => void failed.refetch()} />{links}</div>;
  if (!oldBlob.data || !newBlob.data) return <Loading label="Reading both versions…" />;
  return (
    <div className="mt-2">
      <DiffOfBytes before={oldBlob.data.bytes} after={newBlob.data.bytes} label={label} onTotals={onTotals} />
      {links}
    </div>
  );
}

function DiffOfBytes({ before, after, label, onTotals }: { before: Uint8Array; after: Uint8Array; label: string; onTotals?: Context["onTotals"] }) {
  const diff = useMemo(() => diffText(before, after, { hasBidi: hasBidiControls }), [before, after]);
  useReportTotals(diff, onTotals);
  switch (diff.kind) {
    case "identical": return <Note>Identical bytes</Note>;
    case "binary": return <Note>Binary file; no text diff</Note>;
    case "too-large":
      return <Note>Too large for an inline diff (over {diff.reason === "bytes" ? formatSize(TEXT_DIFF_LIMITS.maxBytes) : plural(TEXT_DIFF_LIMITS.maxInputLines, "line")})</Note>;
    case "too-complex":
      return <Note>{diff.reason === "lines" ? `Too large for an inline diff (over ${plural(TEXT_DIFF_LIMITS.maxLines, "line")} from the first change to the last)` : "Too many changes for an inline diff"}</Note>;
    case "diff": return <ShownDiff diff={diff} label={label} />;
  }
}

/** A diff only when both versions came from the repository on screen (otherwise the page shows the mismatch, and no totals). */
const conflictFree = (diff: TextDiff | null, a: string | undefined, b: string | undefined, id: string): TextDiff | null => (a === id && b === id ? diff : null);

const Note = ({ children }: { children: ReactNode }) => <p className="rounded-md border border-dashed border-line px-3 py-2 text-muted">{children}</p>;

type Shown = Extract<TextDiff, { kind: "diff" }>;

/** The changes that are not in the text of any line, each in words. */
function otherChanges({ bom, eol, finalNewline }: Shown): string[] {
  const notes: string[] = [];
  if (bom) notes.push(`Byte order mark ${bom}`);
  if (eol) {
    const where = `${eol.examples.length < eol.count ? "for example " : ""}${eol.examples.length === 1 ? "line" : "lines"} ${eol.examples.join(", ")}`;
    notes.push(`Line endings changed on ${plural(eol.count, "line")} (${eol.change}): ${where}`);
  }
  if (finalNewline) notes.push(`Final newline ${finalNewline}`);
  return notes;
}

function onlyOther({ bom, eol, finalNewline }: Shown): string {
  const what = [...(eol ? ["line endings"] : []), ...(finalNewline ? ["the final newline"] : []), ...(bom ? ["the byte order mark"] : [])];
  return `No changes to the text: only ${new Intl.ListFormat("en").format(what)} changed`;
}

function ShownDiff({ diff, label }: { diff: Shown; label: string }) {
  const [all, setAll] = useState(false);
  const limit = all ? diff.shownRows : Math.min(INITIAL_ROWS, diff.shownRows);
  const notes = otherChanges(diff);
  let left = limit;
  const hunks = diff.hunks.map(hunk => {
    const rows = hunk.rows.slice(0, left);
    left -= rows.length;
    return { hunk, rows };
  }).filter(h => h.rows.length > 0);
  return (
    <>
      {!diff.textChanged && <p className="mb-1 font-medium">{onlyOther(diff)}</p>}
      {notes.length > 0 && <ul className="mb-1 list-disc pl-5 text-xs text-neutral-700">{notes.map(n => <li key={n}>{n}</li>)}</ul>}
      {diff.bidi && (
        <p role="note" className="mb-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          This file has hidden characters (bidirectional controls) that can make its text look different from what is stored. They are written out below.
        </p>
      )}
      {hunks.length > 0 && (
        <>
          <p className="mb-1 text-xs text-muted">{plural(diff.addedLines, "line")} added, {plural(diff.removedLines, "line")} removed</p>
          <div tabIndex={0} role="region" aria-label={`Text diff of ${label}`} className="overflow-x-auto rounded-md border border-line">
            <table className="w-full border-collapse font-mono text-[13px] leading-5">
              <thead className="sr-only"><tr><th>Line before</th><th>Line after</th><th>Change</th><th>Text</th></tr></thead>
              <tbody>{hunks.map(({ hunk, rows }, i) => <HunkRows key={i} hunk={hunk} rows={rows} />)}</tbody>
            </table>
          </div>
          {limit < diff.shownRows && (
            <p className="mt-1">Showing {limit} of {diff.shownRows} diff lines. <button type="button" onClick={() => setAll(true)} className="rounded text-link hover:underline">Show all</button></p>
          )}
          {diff.shownRows < diff.totalRows && <p className="mt-1 text-amber-950">This diff is too long to show whole: these are the first {diff.shownRows.toLocaleString("en-US")} of {diff.totalRows.toLocaleString("en-US")} lines.</p>}
        </>
      )}
    </>
  );
}

const ROW: Record<DiffRow["type"], { marker: string; word: string; className: string }> = {
  context: { marker: "", word: "", className: "" },
  removed: { marker: "−", word: "removed", className: "bg-red-50" },
  added: { marker: "+", word: "added", className: "bg-green-50" },
};

const lineNumber = "w-px px-2 text-right align-top text-muted select-none";

function HunkRows({ hunk, rows }: { hunk: Hunk; rows: DiffRow[] }) {
  return (
    <>
      <tr className="bg-subtle text-muted">
        <td colSpan={4} className="px-3 py-0.5">{`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`}</td>
      </tr>
      {rows.map((r, i) => {
        const { marker, word, className } = ROW[r.type];
        return (
          <Fragment key={i}>
            <tr className={className} data-row={r.type}>
              <td className={lineNumber}>{r.oldLine}</td>
              <td className={lineNumber}>{r.newLine}</td>
              <td className="w-px px-1 align-top"><span aria-hidden="true">{marker}</span><span className="sr-only">{word}</span></td>
              <td dir="ltr" className="pr-3 whitespace-pre">
                {visibleMessage(r.text)}{r.cutChars > 0 && <span className="text-muted">… ({plural(r.cutChars, "more character")})</span>}
              </td>
            </tr>
            {r.noNewline && (
              <tr className={className}>
                <td colSpan={3} />
                <td className="pr-3 text-muted">\ No newline at end of file</td>
              </tr>
            )}
          </Fragment>
        );
      })}
    </>
  );
}
