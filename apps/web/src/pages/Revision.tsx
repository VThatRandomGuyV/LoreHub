/**
 * `/:server/:repo/revision/:rev?branch=`: one revision's metadata, its semantic report if
 * there is one, and the paths it changed against its first parent, grouped by kind. Moves show
 * `old → new`.
 *
 * The revision's details are authoritative. The report is looked up on every visit and only
 * adds summaries to the changed paths it agrees with (lib/report.ts). The changed paths never
 * wait for it, and text diffs don't depend on it.
 */
import { useMemo, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { Button, CounterLabel, Label, LinkButton, SegmentedControl, TreeView } from "@primer/react";
import { FileAddedIcon, FileDiffIcon, FileMovedIcon, FileRemovedIcon, FoldIcon, UnfoldIcon, type Icon } from "@primer/octicons-react";
import type { ChangeKind, ChangedPath, ReportFile, RevisionDetail, SemanticDiff } from "@lorehub/api-types";
import { CodeIcon, ChevronIcon } from "../components/Icons.tsx";
import { RepoHeader } from "../components/Layout.tsx";
import { Byline } from "../components/Byline.tsx";
import { ChangeView } from "../components/ChangeView.tsx";
import { ReportPanel } from "../components/ReportPanel.tsx";
import { FileChanges, hasDetails, OutcomeLabel } from "../components/SemanticDetails.tsx";
import { Empty, ErrorView, IdentityMismatch, invalidAddress, Loading } from "../components/States.tsx";
import { AutoTextDiff, TextDiffToggle } from "../components/TextDiff.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { shortHash } from "../lib/format.ts";
import { isEngineHandler } from "../lib/changeview.ts";
import { AUTO_TEXT_DIFFS, mayBeText, sidecarOwners } from "../lib/sidecars.ts";
import { fileTree, type TreeNode } from "../lib/filetree.ts";
import { ABSENT, changesFound, DISAGREES, entryKey, fileSignals, incompleteText, outcome, plural, reconcile, textDiffSides, type Reconciled } from "../lib/report.ts";
import { routes } from "../lib/routes.ts";
import { firstLine, visibleMessage, visibleName } from "../lib/text.ts";
import { useEntry, useIdentityAgreement, useReport, useRevision } from "../queries.ts";

const KINDS: Record<ChangeKind, { letter: string; word: string; badge: string; icon: Icon; tone: string }> = {
  added: { letter: "A", word: "Added", badge: "border-add/30 bg-add-soft text-add", icon: FileAddedIcon, tone: "text-add" },
  modified: { letter: "M", word: "Modified", badge: "border-chg/30 bg-chg-soft text-chg", icon: FileDiffIcon, tone: "text-chg" },
  moved: { letter: "R", word: "Moved", badge: "border-mov/30 bg-mov-soft text-mov", icon: FileMovedIcon, tone: "text-mov" },
  copied: { letter: "C", word: "Copied", badge: "border-teal-600/30 bg-teal-50 text-teal-700", icon: FileMovedIcon, tone: "text-teal-700" },
  removed: { letter: "D", word: "Removed", badge: "border-del/30 bg-del-soft text-del", icon: FileRemovedIcon, tone: "text-del" },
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
          <LinkButton as={Link} to={routes.tree(server, repo, d.revision, "", branch)} leadingVisual={CodeIcon}>Browse files</LinkButton>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-b-md border-t border-line bg-subtle px-4 py-2 text-sm text-muted">
          <span><Byline revision={d} full /> · <span title="Revision numbers repeat across branches; for orientation only">#{d.number}</span></span>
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

      <ChangedFiles key={`paths:${entry}`} server={server} repo={repo} branch={branch} detail={d} reconciled={reconciled} counts={counts} />
    </>
  );
}

/**
 * One changed path, with its place in the list and the report entry used for it. `owner`: the
 * index of the asset it is a sidecar of (shown inside that asset's box), or -1. `autoText`: its
 * text diff loads with the page.
 */
interface Row { change: ChangedPath; key: string; id: string; file: ReportFile | null; owner: number; autoText: boolean }

const events = (r: Row) => (r.file?.semantic ? changesFound(r.file.semantic) : 0);

/**
 * The changed paths: a tree of them beside the file boxes (after GitLab's commit page), a filter
 * for files with semantic changes, and collapse / expand all. The list keeps the details' order;
 * the filter only hides boxes, and says how many.
 */
function ChangedFiles({ server, repo, branch, detail: d, reconciled, counts }: {
  server: string; repo: string; branch: string | null; detail: RevisionDetail; reconciled: Reconciled | undefined;
  counts: Array<{ kind: ChangeKind; n: number }>;
}) {
  const [onlyChanges, setOnlyChanges] = useState(false);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const available = reconciled?.state === "available" ? reconciled : null;
  // The filter needs a usable report. If a reload finds the report missing or unusable, the
  // filter is switched off (not just hidden), so every changed path shows again and a report
  // that comes back later doesn't hide files without the user asking (review finding F068).
  if (onlyChanges && !available) setOnlyChanges(false);
  const rows: Row[] = useMemo(() => {
    const owners = sidecarOwners(d.changes);
    let auto = 0;
    return d.changes.map((change, i) => {
      const e = available?.entry(change);
      const file = e?.state === "matched" ? e.file : null;
      // Text files without a semantic view: their headline should show without a click.
      const text = !BINARY.test(change.path) && mayBeText(change.path) && textDiffSides(change, d.base, d.revision) !== null && !(file && hasDetails(file));
      const autoText = text && auto < AUTO_TEXT_DIFFS;
      if (autoText) auto++;
      return { change, key: `${entryKey(change)}:${i}`, id: `change-${i}`, file, owner: owners[i]!, autoText };
    });
  }, [d.changes, d.base, d.revision, available]);
  const withChanges = rows.filter(r => events(r) > 0).length;
  const listed = onlyChanges ? rows.filter(r => events(r) > 0) : rows;
  // Sidecars are drawn inside their asset's box; one whose asset is filtered out is drawn on its own.
  const listedKeys = new Set(listed.map(r => r.key));
  const nested = (r: Row) => r.owner >= 0 && listedKeys.has(rows[r.owner]!.key);
  const shown = listed.filter(r => !nested(r));
  const sidecars = new Map<Row, Row[]>();
  for (const r of listed) if (nested(r)) { const o = rows[r.owner]!; sidecars.set(o, [...(sidecars.get(o) ?? []), r]); }
  const toggle = (key: string) => setClosed(c => { const n = new Set(c); if (!n.delete(key)) n.add(key); return n; });
  const reveal = (r: Row) => {
    setClosed(c => { const n = new Set(c); n.delete(r.key); if (r.owner >= 0) n.delete(rows[r.owner]!.key); return n; });
    document.getElementById(r.id)?.scrollIntoView({ block: "start" });
  };

  return (
    <section aria-labelledby="changed-paths">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="changed-paths" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span>Showing <strong>{d.changes.length} changed {d.changes.length === 1 ? "file" : "files"}</strong></span>
          {counts.map(c => <span key={c.kind} className="text-muted">{c.n} {KINDS[c.kind].word.toLowerCase()}</span>)}
          <span className="text-muted">
            {d.base ? <>· compared with <span className="font-mono" title={d.base}>{shortHash(d.base)}</span> (first parent)</> : "· the first revision's own changes"}
          </span>
        </h2>
        {d.changes.length > 0 && (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {available && (
              <SegmentedControl aria-label="Files shown" size="small" onChange={i => setOnlyChanges(i === 1)}>
                <SegmentedControl.Button selected={!onlyChanges}>{`All files (${rows.length})`}</SegmentedControl.Button>
                <SegmentedControl.Button selected={onlyChanges}>{`With semantic changes (${withChanges})`}</SegmentedControl.Button>
              </SegmentedControl>
            )}
            <Button size="small" leadingVisual={FoldIcon} onClick={() => setClosed(new Set(rows.map(r => r.key)))}>Collapse all</Button>
            <Button size="small" leadingVisual={UnfoldIcon} onClick={() => setClosed(new Set())}>Expand all</Button>
          </span>
        )}
      </div>
      {d.changes.length === 0 ? (
        <Empty>This revision changed no paths.</Empty>
      ) : (
        <div className="lg:grid lg:grid-cols-[280px_minmax(0,1fr)] lg:gap-4">
          <nav aria-label="Changed files" className="mb-4 hidden self-start rounded-md border border-line py-1 lg:sticky lg:top-2 lg:block lg:max-h-[calc(100vh-1rem)] lg:overflow-auto">
            <TreeView aria-label="Changed files" truncate>
              <FileTreeNodes nodes={fileTree(listed, r => r.change.path)} onOpen={reveal} />
            </TreeView>
          </nav>
          <div className="min-w-0">
            {onlyChanges && listed.length < rows.length && (
              <p className="mb-3 text-sm text-muted">
                {rows.length - listed.length} of {rows.length} files are hidden: they have no semantic changes in the report, or weren't compared.{" "}
                <button type="button" onClick={() => setOnlyChanges(false)} className="text-link hover:underline">Show all files</button>
              </p>
            )}
            {shown.length === 0 ? (
              <Empty>No file in this revision has semantic changes in the report.</Empty>
            ) : (
              <ul>
                {shown.map(r => (
                  <ChangeBox key={r.key} id={r.id} server={server} repo={repo} branch={branch} detail={d} change={r.change} reconciled={reconciled}
                    open={!closed.has(r.key)} onToggle={() => toggle(r.key)} autoText={r.autoText}>
                    {(sidecars.get(r) ?? []).map(c => (
                      <ChangeBox key={c.key} id={c.id} server={server} repo={repo} branch={branch} detail={d} change={c.change} reconciled={reconciled}
                        open={!closed.has(c.key)} onToggle={() => toggle(c.key)} autoText={c.autoText} sidecar />
                    ))}
                  </ChangeBox>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function FileTreeNodes({ nodes, onOpen }: { nodes: TreeNode<Row>[]; onOpen: (r: Row) => void }): ReactNode {
  return nodes.map(n => n.kind === "folder" ? (
    <TreeView.Item key={`d:${n.path}`} id={`tree-d:${n.path}`} defaultExpanded>
      <TreeView.LeadingVisual><TreeView.DirectoryIcon /></TreeView.LeadingVisual>
      {visibleName(n.name)}
      <TreeView.SubTree><FileTreeNodes nodes={n.children} onOpen={onOpen} /></TreeView.SubTree>
    </TreeView.Item>
  ) : (
    <FileTreeItem key={`f:${n.item.key}`} row={n.item} name={n.name} onOpen={onOpen} />
  ));
}

function FileTreeItem({ row, name, onOpen }: { row: Row; name: string; onOpen: (r: Row) => void }) {
  const kind = KINDS[row.change.kind];
  const KindIcon = kind.icon;
  const n = events(row);
  return (
    <TreeView.Item id={`tree-f:${row.key}`} onSelect={() => onOpen(row)}>
      <TreeView.LeadingVisual><KindIcon className={kind.tone} aria-label={kind.word} /></TreeView.LeadingVisual>
      <span title={visibleName(row.change.path)}>{visibleName(name)}</span>
      {n > 0 && <TreeView.TrailingVisual><CounterLabel aria-label={`${n} semantic changes`}>{n}</CounterLabel></TreeView.TrailingVisual>}
    </TreeView.Item>
  );
}

/** What the report stored as Blueprint graph views for a file: a line, and the way to them. */
function GraphViewsNote({ views, events, link, bordered }: { views: NonNullable<SemanticDiff["graphViews"]>; events: number; link: string | null; bordered: boolean }) {
  const text = views.state === "invalid"
    ? "The stored graph views of this file failed validation, so none can be shown. The changes above are unaffected."
    : views.semantic + views.layout === 0
      ? `No graph view was stored for this file${views.omitted > 0 ? ` (${plural(views.omitted, "graph was", "graphs were")} left out)` : ""}.`
      : [
          events === 0 && views.layout > 0 ? `No semantic changes; layout changed in ${plural(views.layout, "graph")}` : null,
          events > 0 || views.semantic > 0 ? `${plural(views.semantic, "graph")} with changes${views.layout > 0 ? `, ${views.layout} with only layout changes` : ""}` : null,
          views.omitted > 0 ? `${views.omitted} more not stored` : null,
        ].filter(Boolean).join("; ") + ".";
  return (
    <p className={`flex flex-wrap items-center gap-x-2 px-4 py-1.5 text-xs text-muted ${bordered ? "border-t border-line" : ""}`}>
      <span>Graph views: {text}</span>
      {link && <Link to={link} className="text-link hover:underline">Open the graph view</Link>}
    </p>
  );
}

/**
 * One changed path as a file box: header bar with its kind, path, outcome and signals, then the
 * semantic changes and the text diff. `children`: the boxes of its sidecar files, drawn inside it
 * (`sidecar` marks such a box: no gap, no sticky header).
 */
function ChangeBox({ id, server, repo, branch, detail, change, reconciled, open, onToggle, autoText, sidecar = false, children }: {
  id: string; server: string; repo: string; branch: string | null; detail: RevisionDetail; change: ChangedPath; reconciled: Reconciled | undefined;
  open: boolean; onToggle: () => void; autoText: boolean; sidecar?: boolean; children?: ReactNode;
}) {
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
  // Stage 3: stored Blueprint graph views, opened on their own page by the entry's index in the report.
  const views = matched?.semantic?.graphViews;
  const viewCount = views?.state === "stored" ? views.semantic + views.layout : 0;
  const graphs = viewCount > 0 ? routes.graph(server, repo, detail.revision, available!.report.files.indexOf(matched!), matched!.path, null, branch) : null;
  const body = details || textDiff || views !== undefined;
  const signals = matched ? fileSignals(matched) : null;
  const notes = matched?.semantic && details ? matched.semantic.warnings.length : 0;
  const sidecars = Array.isArray(children) ? children.length : children ? 1 : 0;
  return (
    <li id={id} className={sidecar ? "scroll-mt-2 border-t border-line" : "mb-4 scroll-mt-2 rounded-md border border-line"}>
      <div className={`${sidecar ? "" : "sticky top-0 z-10 rounded-t-md"} flex flex-wrap items-center gap-2 bg-subtle px-3 py-2 ${open && body ? "border-b border-line" : sidecar ? "" : "rounded-b-md"}`}>
        {body ? (
          <button type="button" aria-expanded={open} onClick={onToggle} className="rounded p-0.5 text-muted hover:bg-hover" aria-label={`${open ? "Collapse" : "Expand"} ${label}`}>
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
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {sidecar && <span className="text-xs text-muted">sidecar file</span>}
          {label2 && <OutcomeLabel value={label2} />}
          {signals?.completeness?.state === "incomplete" && <Label variant="attention" title={incompleteText(signals.completeness)}>Incomplete</Label>}
          {signals?.generic && <Label variant="secondary" title="Compared generically: this class is not yet on the verified list. Nothing is known to be missing.">Generic comparison</Label>}
          {notes > 0 && <span className="text-xs text-muted">{plural(notes, "note")}</span>}
          {graphs && <LinkButton as={Link} to={graphs} size="small">View graphs</LinkButton>}
          {at && <LinkButton as={Link} to={routes.blob(server, repo, at, change.path, branch)} size="small">View file</LinkButton>}
        </span>
      </div>
      {/* Keyed by generation: a replaced report starts closed. */}
      <div hidden={!open}>
        {details && (isEngineHandler(matched!.handler)
          ? <ChangeView key={available!.report.generation} file={matched!} label={label} />
          : <FileChanges key={available!.report.generation} file={matched!} label={label} />)}
        {views !== undefined && <GraphViewsNote views={views} events={matched!.semantic!.eventCount} link={graphs} bordered={details} />}
        {textDiff && (
          <div className={`px-3 py-2 empty:hidden ${details ? "border-t border-line" : ""}`}>
            {autoText
              ? <AutoTextDiff server={server} repo={repo} branch={branch} repositoryId={detail.repositoryId} label={label} change={change} base={detail.base} revision={detail.revision} />
              : <TextDiffToggle server={server} repo={repo} branch={branch} repositoryId={detail.repositoryId} label={label} change={change} base={detail.base} revision={detail.revision} />}
          </div>
        )}
      </div>
      {sidecars > 0 && <ul aria-label={`Sidecar files of ${label}`} className="border-t border-line">{children}</ul>}
    </li>
  );
}
