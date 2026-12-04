/**
 * `/:server/:repo/revision/:rev?branch=`: one revision's metadata, its semantic report if
 * there is one, and the paths it changed against its first parent, grouped by kind. Moves show
 * `old → new`.
 *
 * The revision's details are authoritative. The report is looked up on every visit and only
 * adds summaries to the changed paths it agrees with (lib/report.ts). The changed paths never
 * wait for it, and text diffs don't depend on it.
 */
import { useMemo } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import type { ChangeKind, ChangedPath, RevisionDetail } from "@lorehub/api-types";
import { RepoHeader, Section } from "../components/Layout.tsx";
import { ReportPanel } from "../components/ReportPanel.tsx";
import { FileSummary, OutcomeLabel } from "../components/SemanticDetails.tsx";
import { Empty, ErrorView, IdentityMismatch, invalidAddress, Loading } from "../components/States.tsx";
import { TextDiffToggle } from "../components/TextDiff.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { AUTHOR_NOT_RECORDED, formatTime, shortHash } from "../lib/format.ts";
import { ABSENT, DISAGREES, entryKey, reconcile, type Reconciled } from "../lib/report.ts";
import { routes } from "../lib/routes.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";
import { useEntry, useIdentityAgreement, useReport, useRevision } from "../queries.ts";

const GROUPS: Array<{ kind: ChangeKind; title: string; badge: string }> = [
  { kind: "added", title: "Added", badge: "bg-green-100 text-green-900" },
  { kind: "modified", title: "Modified", badge: "bg-blue-100 text-blue-900" },
  { kind: "moved", title: "Moved", badge: "bg-purple-100 text-purple-900" },
  { kind: "copied", title: "Copied", badge: "bg-teal-100 text-teal-900" },
  { kind: "removed", title: "Removed", badge: "bg-red-100 text-red-900" },
];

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

  return (
    <>
      {header}
      <div className="mb-6 rounded-md border border-neutral-200 p-4">
        {d.message === null ? (
          <p className="text-neutral-500 italic">No message recorded.</p>
        ) : (
          <pre className="font-sans text-base whitespace-pre-wrap break-words">{visibleMessage(d.message) || <span className="text-neutral-500 italic">Empty message</span>}</pre>
        )}
        <dl className="mt-4 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-neutral-500">Revision</dt>
          <dd className="font-mono break-all">{d.revision}</dd>
          <dt className="text-neutral-500">Number</dt>
          <dd>#{d.number} <span className="text-xs text-neutral-500">(repeats across branches; for orientation only)</span></dd>
          <dt className="text-neutral-500">Time</dt>
          <dd>{formatTime(d.timestamp)}</dd>
          <dt className="text-neutral-500">Author</dt>
          <dd className="text-neutral-600">{AUTHOR_NOT_RECORDED}</dd>
          <dt className="text-neutral-500">Parents</dt>
          <dd className="flex flex-wrap gap-3">
            {d.parents.length === 0 ? <span className="text-neutral-600">None (first revision)</span> : d.parents.map(p => (
              <Link key={p} to={routes.revision(server, repo, p, branch)} className="font-mono text-blue-700 hover:underline" title={p}>{shortHash(p)}</Link>
            ))}
          </dd>
          <dt className="text-neutral-500">Compared with</dt>
          <dd>{d.base ? <span className="font-mono" title={d.base}>{shortHash(d.base)} (first parent)</span> : <span className="text-neutral-600">nothing: the first revision's own changes</span>}</dd>
        </dl>
        <div className="mt-4 flex gap-4 text-sm">
          <Link to={routes.tree(server, repo, d.revision, "", branch)} className="text-blue-700 hover:underline">Browse files at this revision</Link>
          <Link to={routes.history(server, repo, d.revision, null, branch)} className="text-blue-700 hover:underline">History from here</Link>
        </div>
      </div>

      {(d.warnings.length > 0 || d.incomplete) && (
        <div role="note" className="mb-6 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {d.incomplete && <p className="font-medium">Some entries could not be classified; this list may be incomplete.</p>}
          {d.warnings.length > 0 && <ul className="list-disc pl-5">{d.warnings.map((w, i) => <li key={i}>{visibleMessage(w)}</li>)}</ul>}
        </div>
      )}

      {/* Keyed by entry: messages and opened files of one visit never appear on the next. */}
      <ReportPanel key={`panel:${entry}`} server={server} repo={repo} detail={d} report={report} reconciled={reconciled} />

      <Section key={`paths:${entry}`} title={`Changed paths (${d.changes.length})`}>
        {d.changes.length === 0 ? (
          <Empty>This revision changed no paths.</Empty>
        ) : (
          GROUPS.map(g => {
            const changes = d.changes.filter(c => c.kind === g.kind);
            if (changes.length === 0) return null;
            return (
              <div key={g.kind} className="mb-4">
                <h3 className="mb-1 flex items-center gap-2 text-sm font-medium">
                  <span className={`rounded px-1.5 py-0.5 text-xs ${g.badge}`}>{g.title}</span>
                  <span className="text-neutral-500">{changes.length}</span>
                </h3>
                <ul className="divide-y divide-neutral-200 rounded-md border border-neutral-200 font-mono text-sm">
                  {changes.map((c, i) => (
                    <ChangeRow key={`${entryKey(c)}:${i}`} server={server} repo={repo} branch={branch} detail={d} change={c} reconciled={reconciled} />
                  ))}
                </ul>
              </div>
            );
          })
        )}
      </Section>
    </>
  );
}

/** One changed path: its name, what the report says about it (if anything), and its text diff on request. */
function ChangeRow({ server, repo, branch, detail, change, reconciled }: {
  server: string; repo: string; branch: string | null; detail: RevisionDetail; change: ChangedPath; reconciled: Reconciled | undefined;
}) {
  // A removed path exists only in the base revision; everything else in this one.
  const at = change.kind === "removed" ? detail.base : detail.revision;
  const label = visibleName(change.path);
  const relocated = change.kind === "moved" || change.kind === "copied";
  const available = reconciled?.state === "available" ? reconciled : null;
  const entry = available?.entry(change);
  return (
    <li className="px-3 py-2">
      <div className="break-all">
        {change.previousPath !== undefined && relocated && (
          <><span className="text-neutral-600">{visibleName(change.previousPath)}</span> <span className="text-neutral-400">→</span>{" "}</>
        )}
        {at ? <Link to={routes.blob(server, repo, at, change.path, branch)} className="text-blue-700 hover:underline">{label}</Link> : <span>{label}</span>}
        {relocated && <span className="ml-2 font-sans text-xs text-neutral-500">{change.contentChanged ? "content changed" : "content unchanged"}</span>}
      </div>
      {/* Keyed by generation: a replaced report starts closed. */}
      {available && entry?.state === "matched" && <FileSummary key={available.report.generation} file={entry.file} label={label} />}
      {entry?.state === "absent" && <div className="mt-1"><OutcomeLabel value={ABSENT} /></div>}
      {entry?.state === "disagrees" && <div className="mt-1"><OutcomeLabel value={DISAGREES} /></div>}
      <TextDiffToggle server={server} repo={repo} branch={branch} repositoryId={detail.repositoryId} label={label} change={change} base={detail.base} revision={detail.revision} />
    </li>
  );
}
