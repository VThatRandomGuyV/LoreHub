/**
 * `/:server/:repo/revision/:rev?branch=`: one revision's metadata, its semantic report if
 * there is one, and the paths it changed against its first parent, grouped by kind. Moves show
 * `old → new`.
 *
 * The revision's details are authoritative. The report is looked up on every visit and only
 * adds summaries to the changed paths it agrees with (lib/report.ts). The changed paths never
 * wait for it, and text diffs don't depend on it.
 */
import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import type { ChangeKind, ChangedPath, RevisionDetail } from "@lorehub/api-types";
import { CodeIcon, ChevronIcon } from "../components/Icons.tsx";
import { btn, RepoHeader } from "../components/Layout.tsx";
import { ReportPanel } from "../components/ReportPanel.tsx";
import { FileChanges, hasDetails, OutcomeLabel } from "../components/SemanticDetails.tsx";
import { Empty, ErrorView, IdentityMismatch, invalidAddress, Loading } from "../components/States.tsx";
import { TextDiffToggle } from "../components/TextDiff.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { AUTHOR_NOT_RECORDED, formatTime, shortHash } from "../lib/format.ts";
import { ABSENT, DISAGREES, entryKey, outcome, reconcile, textDiffSides, type Reconciled } from "../lib/report.ts";
import { routes } from "../lib/routes.ts";
import { firstLine, visibleMessage, visibleName } from "../lib/text.ts";
import { useEntry, useIdentityAgreement, useReport, useRevision } from "../queries.ts";

const KINDS: Record<ChangeKind, { letter: string; word: string; badge: string }> = {
  added: { letter: "A", word: "Added", badge: "border-add/30 bg-add-soft text-add" },
  modified: { letter: "M", word: "Modified", badge: "border-chg/30 bg-chg-soft text-chg" },
  moved: { letter: "R", word: "Moved", badge: "border-mov/30 bg-mov-soft text-mov" },
  copied: { letter: "C", word: "Copied", badge: "border-teal-600/30 bg-teal-50 text-teal-700" },
  removed: { letter: "D", word: "Removed", badge: "border-del/30 bg-del-soft text-del" },
};
const ORDER: ChangeKind[] = ["added", "modified", "moved", "copied", "removed"];

/** Unreal packages are binary: a line diff of them says nothing. */
const BINARY = /\.(uasset|umap)$/i;

export function RevisionPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const branch = search.get("branch");
  const valid = isRevisionHash(rev);
  const entry = useEntry();
  const detail = useRevision(server, repo, rev, valid);
  const report = useReport(server, repo, rev, entry, valid);
  const conflict = useIdentityAgreement(server, repo, detail.data?.repositoryId, report.data?.repositoryId);
  const reconciled = useMemo(() => (detail.data && report.data ? reconcile(detail.data, report.data) : undefined), [detail.data, report.data]);

  // Two repositories under one name: nothing of either is shown (design 4.2).
  if (conflict) return <><RepoHeader server={server} repo={repo} active="files" /><IdentityMismatch error={conflict} /></>;

  const header = <RepoHeader server={server} repo={repo} active="revision" rev={valid ? rev : undefined} branch={branch} repositoryId={detail.data?.repositoryId} />;
  if (!valid) return <>{header}<ErrorView error={invalidAddress("A revision must be a full 64-character lower-case hash.")} /></>;
  if (detail.isPending) return <>{header}<Loading label="Loading the revision…" /></>;
  if (detail.isError) return <>{header}<ErrorView error={detail.error} onRetry={() => detail.refetch()} /></>;

  const d = detail.data;
  const message = d.message === null ? null : visibleMessage(d.message);
  const title = message === null ? null : firstLine(message);
  const rest = message === null ? "" : message.slice(firstLine(message).length).trim();
  const counts = ORDER.map(kind => ({ kind, n: d.changes.filter(c => c.kind === kind).length })).filter(c => c.n > 0);

  return (
    <>
      {header}
      <section className="mb-6 rounded-md border border-line">
        <div className="flex flex-wrap items-start justify-between gap-4 p-4">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold break-words">
              {title === null ? <span className="font-normal text-muted italic">No message recorded.</span> : title || <span className="font-normal text-muted italic">Empty message</span>}
            </h1>
            {rest && <pre className="mt-2 font-sans text-sm whitespace-pre-wrap break-words text-muted">{rest}</pre>}
          </div>
          <Link to={routes.tree(server, repo, d.revision, "", branch)} className={btn}><CodeIcon className="text-muted" />Browse files</Link>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-b-md border-t border-line bg-subtle px-4 py-2 text-sm text-muted">
          <span>{AUTHOR_NOT_RECORDED} · committed {formatTime(d.timestamp)} · <span title="Revision numbers repeat across branches; for orientation only">#{d.number}</span></span>
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              {d.parents.length === 0 ? "no parent (first revision)" : d.parents.length === 1 ? "1 parent " : `${d.parents.length} parents `}
              {d.parents.map(p => (
                <Link key={p} to={routes.revision(server, repo, p, branch)} className="mr-1 font-mono text-link hover:underline" title={p}>{shortHash(p)}</Link>
              ))}
            </span>
            <span>commit <code className="font-mono text-fg" title={d.revision}>{d.revision}</code></span>
          </span>
        </div>
      </section>

      {(d.warnings.length > 0 || d.incomplete) && (
        <div role="note" className="mb-6 rounded-md border border-chg/40 bg-chg-soft px-4 py-3 text-sm text-fg">
          {d.incomplete && <p className="font-medium">Some entries could not be classified; this list may be incomplete.</p>}
          {d.warnings.length > 0 && <ul className="list-disc pl-5">{d.warnings.map((w, i) => <li key={i}>{visibleMessage(w)}</li>)}</ul>}
        </div>
      )}

      {/* Keyed by entry: messages and opened files of one visit never appear on the next. */}
      <ReportPanel key={`panel:${entry}`} server={server} repo={repo} detail={d} report={report} reconciled={reconciled} />

      <section key={`paths:${entry}`} aria-labelledby="changed-paths">
        <h2 id="changed-paths" className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span>Showing <strong>{d.changes.length} changed {d.changes.length === 1 ? "file" : "files"}</strong></span>
          {counts.map(c => <span key={c.kind} className="text-muted">{c.n} {KINDS[c.kind].word.toLowerCase()}</span>)}
          <span className="text-muted">
            {d.base ? <>· compared with <span className="font-mono" title={d.base}>{shortHash(d.base)}</span> (first parent)</> : "· the first revision's own changes"}
          </span>
        </h2>
        {d.changes.length === 0 ? (
          <Empty>This revision changed no paths.</Empty>
        ) : (
          <ul>
            {d.changes.map((c, i) => (
              <ChangeBox key={`${entryKey(c)}:${i}`} server={server} repo={repo} branch={branch} detail={d} change={c} reconciled={reconciled} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** One changed path as a file box: header bar with its kind, path and outcome, then the semantic changes and the text diff. */
function ChangeBox({ server, repo, branch, detail, change, reconciled }: {
  server: string; repo: string; branch: string | null; detail: RevisionDetail; change: ChangedPath; reconciled: Reconciled | undefined;
}) {
  const [open, setOpen] = useState(true);
  // A removed path exists only in the base revision; everything else in this one.
  const at = change.kind === "removed" ? detail.base : detail.revision;
  const label = visibleName(change.path);
  const relocated = change.kind === "moved" || change.kind === "copied";
  const available = reconciled?.state === "available" ? reconciled : null;
  const entry = available?.entry(change);
  const kind = KINDS[change.kind];
  const matched = available && entry?.state === "matched" ? entry.file : null;
  const label2 = matched ? outcome(matched) : entry?.state === "absent" ? ABSENT : entry?.state === "disagrees" ? DISAGREES : null;
  const details = matched !== null && hasDetails(matched);
  // Same condition as TextDiffToggle: an addition, removal or unchanged relocation has nothing to compare.
  const textDiff = !BINARY.test(change.path) && textDiffSides(change, detail.base, detail.revision) !== null;
  const body = details || textDiff;
  return (
    <li className="mb-4 rounded-md border border-line">
      <div className={`sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-t-md bg-subtle px-3 py-2 ${open && body ? "border-b border-line" : "rounded-b-md"}`}>
        {body ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="rounded p-0.5 text-muted hover:bg-hover" aria-label={`${open ? "Collapse" : "Expand"} ${label}`}>
            <ChevronIcon open={open} />
          </button>
        ) : <span className="w-5" />}
        <span title={kind.word} className={`inline-flex h-5 w-5 items-center justify-center rounded border font-mono text-[11px] font-semibold ${kind.badge}`}>
          <span aria-hidden="true">{kind.letter}</span><span className="sr-only">{kind.word}</span>
        </span>
        <span className="min-w-0 font-mono text-[13px] break-all">
          {change.previousPath !== undefined && relocated && (
            <><span className="text-muted">{visibleName(change.previousPath)}</span> <span className="text-muted">→</span>{" "}</>
          )}
          {at ? <Link to={routes.blob(server, repo, at, change.path, branch)} className="text-fg hover:text-link hover:underline">{label}</Link> : <span>{label}</span>}
          {relocated && <span className="ml-2 font-sans text-xs text-muted">{change.contentChanged ? "content changed" : "content unchanged"}</span>}
        </span>
        <span className="ml-auto flex items-center gap-2">
          {label2 && <OutcomeLabel value={label2} />}
          {at && <Link to={routes.blob(server, repo, at, change.path, branch)} className={`${btn} px-2 py-0.5 text-xs`}>View file</Link>}
        </span>
      </div>
      {/* Keyed by generation: a replaced report starts closed. */}
      <div hidden={!open}>
        {details && <FileChanges key={available!.report.generation} file={matched!} label={label} />}
        {textDiff && (
          <div className={`px-3 py-2 empty:hidden ${details ? "border-t border-line" : ""}`}>
            <TextDiffToggle server={server} repo={repo} branch={branch} repositoryId={detail.repositoryId} label={label} change={change} base={detail.base} revision={detail.revision} />
          </div>
        )}
      </div>
    </li>
  );
}
