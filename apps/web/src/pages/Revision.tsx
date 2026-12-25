/**
 * `/:server/:repo/revision/:rev?branch=&file=`: one revision's metadata, its semantic report if
 * there is one, and the paths it changed against its first parent, grouped by kind. Moves show
 * `old → new`.
 *
 * The revision's details are authoritative. The report is looked up on every visit and only
 * adds summaries to the changed paths it agrees with (lib/report.ts). The changed paths never
 * wait for it, and text diffs don't depend on it. `file` (a link from a file's history, W6) opens
 * that changed path and brings it into view, or says that the revision doesn't list it.
 */
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { Button, CounterLabel, Label, LinkButton, SegmentedControl, TreeView } from "@primer/react";
import { FoldIcon, UnfoldIcon } from "@primer/octicons-react";
import type { ChangeKind, ChangedPath, ReportFile, RevisionDetail, SemanticDiff } from "@lorehub/api-types";
import { CodeIcon, ChevronIcon } from "../components/Icons.tsx";
import { RepoHeader } from "../components/Layout.tsx";
import { Byline } from "../components/Byline.tsx";
import { MergeOrigin } from "../components/MergeOrigin.tsx";
import { RevisionBuilds } from "../components/RevisionBuilds.tsx";
import { ChangeView, type ViewMode } from "../components/ChangeView.tsx";
import { Explained } from "../components/Explained.tsx";
import { useReportPanel } from "../components/ReportPanel.tsx";
import { FileChanges, hasDetails, OutcomeLabel } from "../components/SemanticDetails.tsx";
import { Empty, ErrorView, IdentityMismatch, invalidAddress, Loading, REVISION_FORM } from "../components/States.tsx";
import { AutoTextDiff, TextDiffToggle, type TextTotals } from "../components/TextDiff.tsx";
import { FileTypeIcon, STATUS, StatusMark, typeTitle } from "../components/FileType.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { shortHash } from "../lib/format.ts";
import { isEngineHandler } from "../lib/changeview.ts";
import { AUTO_TEXT_DIFFS, mayBeText, sidecarOwners } from "../lib/sidecars.ts";
import { linkedFile } from "../lib/filehistory.ts";
import { fileTree, treeFolderId, type TreeNode } from "../lib/filetree.ts";
import { classifyPaths, GENERATED_WORD, type Generated } from "../lib/generated.ts";
import { classifyFile, type FileType } from "../lib/filetypes.ts";
import { semanticHeadline } from "../lib/headline.ts";
import { gapOf, summarize, type RevisionSummary } from "../lib/summary.ts";
import { navigationReady, revealPlan, type PendingTarget } from "../lib/reveal.ts";
import { coverageGroup, filterCounts, filtersActive, gapLine, hiddenBy, NO_FILTERS, tally, without, type CoverageGroup, type FilterCounts, type FilterRow, type Filters } from "../lib/filefilter.ts";
import { FileFilters, type FilterNotice } from "../components/FileFilters.tsx";
import { ABSENT, changesFound, DISAGREES, entryKey, incompleteReasons, limitsText, outcome, plural, reconcile, sentence, textDiffSides, withoutFolderNotes, type Reconciled } from "../lib/report.ts";
import { SUPPORT, supportOf } from "../lib/support.ts";
import { isMergeNote, mergeTitle } from "../lib/merge.ts";
import { MERGED_ON_PAGE } from "../lib/query-core.ts";
import { routes } from "../lib/routes.ts";
import { firstLine, visibleMessage, visibleName } from "../lib/text.ts";
import { useEntry, useIdentityAgreement, useMerged, useReport, useRevision } from "../queries.ts";

const ORDER: ChangeKind[] = ["added", "modified", "moved", "copied", "removed"];

/** Unreal packages are binary: a line diff of them says nothing. */
const BINARY = /\.(uasset|umap)$/i;

export function RevisionPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const branch = search.get("branch");
  const file = search.get("file");
  const valid = isRevisionHash(rev);
  const entry = useEntry();
  const detail = useRevision(server, repo, rev, valid);
  const report = useReport(server, repo, rev, entry, valid);
  const conflict = useIdentityAgreement(server, repo, detail.data?.repositoryId, report.data?.repositoryId);
  const reconciled = useMemo(() => (detail.data && report.data ? reconcile(detail.data, report.data) : undefined), [detail.data, report.data]);
  const mergedCommits = useMerged(server, repo, detail.data ? [detail.data] : [], MERGED_ON_PAGE);

  // Two repositories under one name: nothing of either is shown (design 4.2).
  if (conflict) return <><RepoHeader server={server} repo={repo} active="files" /><IdentityMismatch error={conflict} /></>;

  const merged = detail.data && mergedCommits.of(detail.data), ownTitle = detail.data ? mergeTitle(detail.data, merged) : null;
  const name = ownTitle ?? visibleMessage(firstLine(detail.data?.message ?? ""));
  const header = (
    <RepoHeader server={server} repo={repo} active="revision" rev={valid ? rev : undefined} branch={branch} repositoryId={detail.data?.repositoryId}
      title={valid ? (name === "" ? [`Revision ${shortHash(rev)}`] : [name, shortHash(rev)]) : []} />
  );
  if (!valid) return <>{header}<ErrorView error={invalidAddress(REVISION_FORM)} /></>;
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
              {ownTitle !== null ? <span className="font-normal text-muted italic" title="This merge has no message">{ownTitle}</span>
                : title === null ? <span className="font-normal text-muted italic">No message recorded.</span> : title || <span className="font-normal text-muted italic">Empty message</span>}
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
            <span className="min-w-0 break-all">commit <code className="font-mono text-fg" title={d.revision}>{d.revision}</code></span>
          </span>
        </div>
      </section>

      <MergeOrigin detail={d} merged={merged} onRetry={mergedCommits.retry} commitTo={r => routes.revision(server, repo, r, branch)} />

      <RevisionBuilds server={server} repo={repo} branch={branch} detail={d} />

      {/* Keyed by entry: messages, opened files and the filters of one visit never appear on the next. */}
      <RevisionBody key={`body:${entry}`} server={server} repo={repo} branch={branch} detail={d} report={report} reconciled={reconciled} counts={counts} file={file} />
    </>
  );
}

/**
 * One changed path, with its place in the list and the report entry used for it. `owner`: the
 * index of the asset it is a sidecar of (shown inside that asset's box), or -1. `autoText`: its
 * text diff loads with the page.
 */
interface Row {
  change: ChangedPath; key: string; id: string; file: ReportFile | null; owner: number; autoText: boolean; generated: Generated | null; movedInto: Generated | null;
  /** Its file type (lib/filetypes.ts), from its path and, once matched, its report entry. */
  type: FileType;
  /** Its coverage group for the filters (lib/filefilter.ts), null without a usable report or a gap. */
  coverage: CoverageGroup | null;
}

const events = (r: Row) => (r.file?.semantic ? changesFound(r.file.semantic) : 0);

/**
 * Everything below the revision's header: the report's state only when it needs the reader, the
 * details' own warnings, a line saying when the comparison is incomplete, then the changed files
 * with generated and local files in a group of their own. Owner walkthrough, December 20: the
 * changed files are the report, so there is no summary box repeating them and no diagnostics box;
 * the report's reload button sits with the list's own buttons. The tree opens a file through
 * `reveal`, so the state of the boxes lives here.
 */
function RevisionBody({ server, repo, branch, detail: d, report, reconciled, counts, file: linked }: {
  server: string; repo: string; branch: string | null; detail: RevisionDetail; report: ReturnType<typeof useReport>; reconciled: Reconciled | undefined;
  counts: Array<{ kind: ChangeKind; n: number }>;
  /** The changed path a link asked for (`?file=`). */
  file: string | null;
}) {
  const available = reconciled?.state === "available" ? reconciled : null;
  const classes = useMemo(() => classifyPaths(d.changes), [d.changes]);
  const rows: Row[] = useMemo(() => {
    const owners = sidecarOwners(d.changes);
    let auto = 0;
    return d.changes.map((change, i) => {
      const e = available?.entry(change);
      const file = e?.state === "matched" ? e.file : null;
      const { generated, movedInto } = classes[i]!;
      // Text files without a semantic view: their headline should show without a click. Never a
      // generated or local file: those start collapsed.
      const text = generated === null && !BINARY.test(change.path) && mayBeText(change.path) && textDiffSides(change, d.base, d.revision) !== null && !(file && hasDetails(file));
      const autoText = text && auto < AUTO_TEXT_DIFFS;
      if (autoText) auto++;
      const type = classifyFile(change.path, file && { handler: file.handler, assetClass: file.semantic?.assetClass ?? null });
      const coverage = e ? coverageGroup(gapOf({ change, id: "", entry: e, generated, nested: false })) : null;
      return { change, key: `${entryKey(change)}:${i}`, id: `change-${i}`, file, owner: owners[i]!, autoText, generated, movedInto, type, coverage };
    });
  }, [d.changes, d.base, d.revision, available, classes]);
  /** In the generated group: a generated or local file, or a sidecar drawn inside one. */
  const inGenerated = useCallback((r: Row) => (r.owner >= 0 ? rows[r.owner]!.generated : r.generated) !== null, [rows]);

  // Search, type, coverage and "With semantic changes" filters (PR #64; lib/filefilter.ts), for
  // this visit only. Coverage and "With semantic changes" need a usable report. If a reload finds
  // the report missing or unusable, they are switched off (not just hidden), so every changed path
  // shows again and a report that comes back later doesn't hide files without the user asking
  // (review finding F068). Search and types need only the paths.
  const [filters, setFiltersNow] = useState<Filters>(NO_FILTERS);
  if (!available && (filters.onlyChanges || filters.coverage.size > 0)) setFiltersNow({ ...filters, onlyChanges: false, coverage: new Set() });
  // A filter that a reveal switched off, until the reviewer changes the filters again.
  const [notice, setNotice] = useState<FilterNotice | null>(null);
  const setFilters = useCallback((next: Filters) => { setFiltersNow(next); setNotice(null); }, []);
  const filterRows: FilterRow[] = useMemo(() => rows.map(r => ({
    path: r.change.path, ...(r.change.previousPath !== undefined && { previousPath: r.change.previousPath }),
    category: r.type.category, coverage: r.coverage, changes: events(r),
  })), [rows]);
  // Typing stays quick in a revision of hundreds of files: the list follows the search a moment later.
  const shownFilters = useDeferredValue(filters);
  const listing = useMemo(() => filterCounts(filterRows, shownFilters), [filterRows, shownFilters]);
  // Generated and local files start collapsed, in a group that starts closed.
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set(rows.filter(inGenerated).map(r => r.key)));
  const [generatedOpen, setGeneratedOpen] = useState(false);
  // A navigation from the tree or a header link (lib/reveal.ts navigationReady): checked after every
  // commit, carried out on the first one where the list shows the current filters and the
  // destination is on the page and visible, then never again (PR #64 review, F1).
  const [target, setTarget] = useState<PendingTarget | null>(null);
  const navigated = useRef(0);
  useLayoutEffect(() => {
    const el = target && document.getElementById(target.id);
    if (!navigationReady(target, navigated.current, shownFilters === filters, el !== null && el.offsetParent !== null)) return;
    navigated.current = target!.n;
    el!.scrollIntoView({ block: "start" });
    el!.focus({ preventScroll: true });
  });

  const toggle = (key: string) => setClosed(c => { const n = new Set(c); if (!n.delete(key)) n.add(key); return n; });
  /** Switches filters off to show something, keeping what they were so the reviewer can restore them. */
  const relax = (next: Filters, shown: string) => {
    setNotice(n => ({ shown, restore: n?.restore ?? filters }));
    setFiltersNow(next);
  };
  // Opening a file the filters hide switches off exactly the filters that hide it, says so, and
  // offers to restore them. The tree lists only files the filters show, so this is the case of the generated count and the Incomplete line.
  const reveal = (r: Row) => {
    const index = rows.indexOf(r);
    const plan = revealPlan(rows.map(x => ({ key: x.key, owner: x.owner, changes: events(x), inGenerated: inGenerated(x) })), index, i => hiddenBy(filterRows[i]!, filters).length === 0);
    setClosed(c => { const n = new Set(c); for (const k of plan.open) n.delete(k); return n; });
    if (plan.openGenerated) setGeneratedOpen(true);
    if (plan.clearFilter) relax(without(filters, hiddenBy(filterRows[index]!, filters)), visibleName(r.change.path));
    setTarget(t => ({ id: r.id, n: (t?.n ?? 0) + 1 }));
  };
  const link = linked === null ? null : linkedFile(d.changes.map(c => c.path), linked);
  // Once per visit (the body is keyed by it): later choices of the reader are never undone.
  useEffect(() => { if (link && "index" in link) reveal(rows[link.index]!); }, []);
  useHeldAtTop(link && "index" in link ? rows[link.index]!.id : null);
  const openGenerated = () => {
    setGeneratedOpen(true);
    if (rows.some((r, i) => inGenerated(r) && hiddenBy(filterRows[i]!, filters).length > 0)) relax(NO_FILTERS, "every generated or local file");
    setTarget(t => ({ id: "generated-files", n: (t?.n ?? 0) + 1 }));
  };
  // The line above the files: the list narrowed to the files whose changes may be missing.
  const showGaps = () => {
    setFilters({ ...NO_FILTERS, coverage: new Set(rows.flatMap(r => (r.coverage ? [r.coverage] : []))) });
    setTarget(t => ({ id: "changed-paths", n: (t?.n ?? 0) + 1 }));
  };

  const summary = useMemo(
    () => summarize(rows.map(r => ({ change: r.change, id: r.id, entry: available ? available.entry(r.change) : null, generated: r.generated, movedInto: r.movedInto, nested: r.owner >= 0 })), available !== null),
    [rows, available],
  );
  const reasons = useMemo(() => {
    if (!available) return [];
    return [...incompleteReasons(available, d), ...(available.report.coverage.limited > 0 ? [limitsText(available.report)] : [])].map(sentence);
  }, [available, d]);
  const gaps = rows.filter(r => r.coverage !== null).length;
  const { panel, control } = useReportPanel({ server, repo, detail: d, report, reconciled });
  // Folders Lore lists beside their files say nothing the list doesn't (lib/report.ts withoutFolderNotes); that this is a merge, the panel above says.
  const warnings = useMemo(() => withoutFolderNotes(d.warnings, d.changes).filter(w => !isMergeNote(w)), [d.warnings, d.changes]);
  const noteList = <ul className="list-disc pl-5">{warnings.map((w, i) => <li key={i}>{visibleMessage(w)}</li>)}</ul>;

  return (
    <>
      {panel}

      {link && "problem" in link && (
        <p role="note" className="mb-6 rounded-md border border-chg/40 bg-chg-soft px-4 py-3 text-sm text-fg">
          The link names <span className="font-mono break-all">{visibleName(linked!)}</span>, which {link.problem === "missing" ? "isn't among the files listed for this revision" : "is listed more than once for this revision"}, so no file was opened.
        </p>
      )}

      {(warnings.length > 0 || d.incomplete) && (
        <div role="note" className="mb-6 rounded-md border border-chg/40 bg-chg-soft px-4 py-3 text-sm text-fg">
          {d.incomplete
            ? <Explained about="the files that could not be listed" details={warnings.length > 0 ? noteList : "Lore gave entries for this revision that LoreHub could not account for."}>Some changed files could not be listed.</Explained>
            : noteList}
        </div>
      )}

      {reasons.length > 0 && (
        <div className="mb-3 flex items-start gap-2 text-sm text-amber-950">
          <span aria-hidden="true" className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full bg-amber-400" />
          <Explained
            about="what may be missing" className="min-w-0"
            actions={gaps > 0 && <button type="button" onClick={showGaps} className="rounded text-link hover:underline">Show only {gaps === 1 ? "this file" : "these files"}</button>}
            details={<ul className="list-disc pl-5 text-muted">{reasons.map(r => <li key={r}>{r}</li>)}</ul>}
          >
            {gapLine(rows.map(r => r.coverage))}
          </Explained>
        </div>
      )}

      <ChangedFiles
        server={server} repo={repo} branch={branch} detail={d} reconciled={reconciled} counts={counts} rows={rows} inGenerated={inGenerated}
        filters={filters} shownFilters={shownFilters} setFilters={setFilters} listing={listing} notice={notice}
        onRestore={() => { if (notice) { setFiltersNow(notice.restore); setNotice(null); } }}
        closed={closed} setClosed={setClosed} toggle={toggle} reveal={reveal}
        generatedOpen={generatedOpen} setGeneratedOpen={setGeneratedOpen} generated={summary.generated} onOpenGenerated={openGenerated} reportControl={control}
      />
    </>
  );
}

/**
 * The changed paths: a tree of them beside the file boxes (after GitLab's commit page), the filter
 * bar (PR #64: search, types, coverage) and the filter for files with semantic changes, and
 * collapse / expand all. The list keeps the details' order; filters only hide boxes, and say how
 * many. The tree lists the same files, stays in view while the list scrolls (desktop) and marks the
 * file at the top of the screen. Generated and local files follow in a group of their own, closed at
 * first, in the same order.
 */
function ChangedFiles({ server, repo, branch, detail: d, reconciled, counts, rows, inGenerated, filters, shownFilters, setFilters, listing, notice, onRestore, closed, setClosed, toggle, reveal, generatedOpen, setGeneratedOpen, generated, onOpenGenerated, reportControl }: {
  server: string; repo: string; branch: string | null; detail: RevisionDetail; reconciled: Reconciled | undefined;
  counts: Array<{ kind: ChangeKind; n: number }>; rows: Row[]; inGenerated: (r: Row) => boolean;
  /** The filters as typed, and as the list currently shows them (a moment behind while typing). */
  filters: Filters; shownFilters: Filters; setFilters: (f: Filters) => void; listing: FilterCounts; notice: FilterNotice | null; onRestore: () => void;
  closed: ReadonlySet<string>; setClosed: (c: ReadonlySet<string>) => void; toggle: (key: string) => void; reveal: (r: Row) => void;
  generatedOpen: boolean; setGeneratedOpen: (v: boolean) => void; generated: RevisionSummary["generated"];
  /** Opens the generated group and goes to it. */
  onOpenGenerated: () => void;
  /** The report's reload button and what the last reload found (ReportPanel.tsx useReportPanel). */
  reportControl: ReactNode;
}) {
  const available = reconciled?.state === "available" ? reconciled : null;
  const withChanges = rows.filter(r => events(r) > 0).length;
  // Readable or Raw semantic rows (PR #62): for this visit only, like the filter. Switching keeps
  // which boxes are open, "Show all" in each, and the box at the top of the screen where it was.
  const [mode, setMode] = useState<ViewMode>("readable");
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const engineViews = available !== null && rows.some(r => r.file !== null && isEngineHandler(r.file.handler) && hasDetails(r.file));
  const switchMode = (next: ViewMode) => {
    if (next === mode) return;
    const boxes = [...document.querySelectorAll<HTMLElement>("li[id^='change-']")];
    const top = boxes.find(b => b.getBoundingClientRect().bottom > 0);
    anchor.current = top ? { id: top.id, top: top.getBoundingClientRect().top } : null;
    setMode(next);
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    const el = a && document.getElementById(a.id);
    if (a && el) window.scrollBy(0, el.getBoundingClientRect().top - a.top);
  }, [mode]);
  const active = filtersActive(shownFilters);
  const listed = rows.filter((_, i) => listing.listed[i]);
  // Sidecars are drawn inside their asset's box; one whose asset is filtered out is drawn on its own.
  const listedKeys = new Set(listed.map(r => r.key));
  const nested = (r: Row) => r.owner >= 0 && listedKeys.has(rows[r.owner]!.key);
  const shown = listed.filter(r => !nested(r));
  const sourceShown = shown.filter(r => !inGenerated(r));
  const generatedShown = shown.filter(inGenerated);
  const sidecars = new Map<Row, Row[]>();
  for (const r of listed) if (nested(r)) { const o = rows[r.owner]!; sidecars.set(o, [...(sidecars.get(o) ?? []), r]); }
  const current = useCurrentBox(listed.map(r => r.id).join(" "), generatedOpen);
  const box = (r: Row) => (
    <ChangeBox key={r.key} id={r.id} server={server} repo={repo} branch={branch} detail={d} change={r.change} reconciled={reconciled} mode={mode}
      open={!closed.has(r.key)} onToggle={() => toggle(r.key)} autoText={r.autoText} generated={r.generated} movedInto={r.movedInto} type={r.type}>
      {(sidecars.get(r) ?? []).map(c => (
        <ChangeBox key={c.key} id={c.id} server={server} repo={repo} branch={branch} detail={d} change={c.change} reconciled={reconciled} mode={mode}
          open={!closed.has(c.key)} onToggle={() => toggle(c.key)} autoText={c.autoText} generated={c.generated} movedInto={c.movedInto} type={c.type} sidecar />
      ))}
    </ChangeBox>
  );

  return (
    <section aria-labelledby="changed-paths">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="changed-paths" tabIndex={-1} className="flex scroll-mt-2 flex-wrap items-center gap-x-3 gap-y-1 text-sm focus-visible:outline-2 focus-visible:outline-offset-2">
          <span>{active ? "" : "Showing "}<strong>{d.changes.length} changed {d.changes.length === 1 ? "file" : "files"}</strong></span>
          {counts.map(c => <span key={c.kind} className="text-muted">{c.n} {STATUS[c.kind].word.toLowerCase()}</span>)}
          {generated.files > 0 && (
            <span className="text-muted">
              · <button type="button" onClick={onOpenGenerated} className="hover:text-link hover:underline">{generated.files} generated or local</button>
            </span>
          )}
          <span className="text-muted">
            {d.base ? <>· compared with <span className="font-mono" title={d.base}>{shortHash(d.base)}</span> (first parent)</> : "· the first revision's own changes"}
          </span>
        </h2>
        {d.changes.length > 0 && (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            {available && (
              <SegmentedControl aria-label="Files shown" size="small" onChange={i => setFilters({ ...filters, onlyChanges: i === 1 })}>
                <SegmentedControl.Button selected={!filters.onlyChanges}>{`All files (${rows.length})`}</SegmentedControl.Button>
                <SegmentedControl.Button selected={filters.onlyChanges}>{`With semantic changes (${withChanges})`}</SegmentedControl.Button>
              </SegmentedControl>
            )}
            {engineViews && (
              <span className="flex items-center gap-2">
                <span id="semantic-view-label" className="text-xs text-muted">Semantic changes</span>
                <SegmentedControl aria-labelledby="semantic-view-label" size="small" onChange={i => switchMode(i === 1 ? "raw" : "readable")}>
                  <SegmentedControl.Button selected={mode === "readable"}>Readable</SegmentedControl.Button>
                  <SegmentedControl.Button selected={mode === "raw"}>Raw</SegmentedControl.Button>
                </SegmentedControl>
              </span>
            )}
            <Button size="small" leadingVisual={FoldIcon} onClick={() => setClosed(new Set(rows.map(r => r.key)))}>Collapse all</Button>
            <Button size="small" leadingVisual={UnfoldIcon} onClick={() => setClosed(new Set())}>Expand all</Button>
            {reportControl}
          </span>
        )}
        {d.changes.length === 0 && reportControl && <span className="ml-auto flex items-center gap-2">{reportControl}</span>}
      </div>
      {d.changes.length === 0 ? (
        <Empty>This revision changed no paths.</Empty>
      ) : (
        <>
          <FileFilters filters={filters} onChange={setFilters} counts={listing} total={rows.length} notice={notice} onRestore={onRestore} />
          <div className="lg:grid lg:grid-cols-[280px_minmax(0,1fr)] lg:gap-4">
            <ChangedTree listed={listed} inGenerated={inGenerated} generatedOpen={generatedOpen} setGeneratedOpen={setGeneratedOpen} current={current} onOpen={reveal} />
            <div className="min-w-0">
              {shown.length === 0 ? (
                <Empty>
                  No changed file matches these filters.{" "}
                  <button type="button" onClick={() => setFilters(NO_FILTERS)} className="text-link hover:underline">Clear filters</button>
                </Empty>
              ) : (
                <>
                  {sourceShown.length > 0 && <ul>{sourceShown.map(box)}</ul>}
                  {generatedShown.length > 0 && (
                    <GeneratedGroup open={generatedOpen} onToggle={() => setGeneratedOpen(!generatedOpen)} files={generatedShown.length}
                      counts={tally(rows.flatMap((r, i) => (listing.listed[i] && inGenerated(r) ? [{ coverage: r.coverage, changes: events(r) }] : [])))}>
                      {generatedShown.map(box)}
                    </GeneratedGroup>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Keeps the file a link opened at the top of the screen while the page above it is still growing
 * (the report and the text diffs arrive after the list), until the reader does anything.
 */
function useHeldAtTop(id: string | null): void {
  useEffect(() => {
    if (id === null) return;
    const hold = new ResizeObserver(() => {
      const el = document.getElementById(id);
      if (el && el.offsetParent !== null) el.scrollIntoView({ block: "start" });
    });
    const release = () => { hold.disconnect(); for (const e of INPUT) window.removeEventListener(e, release, true); };
    for (const e of INPUT) window.addEventListener(e, release, { capture: true, passive: true });
    hold.observe(document.body);
    return release;
  }, [id]);
}
const INPUT = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * The id of the file box at the top of the screen (the deepest box, a sidecar inside its asset's,
 * whose area crosses a line just below the top), or of the next one below when the line falls
 * between boxes. Recomputed on scroll and when the listed boxes change.
 */
function useCurrentBox(listedIds: string, generatedOpen: boolean): string | null {
  const [current, setCurrent] = useState<string | null>(null);
  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const line = 48;
      let inside: string | null = null;
      let below: string | null = null;
      for (const el of document.querySelectorAll<HTMLElement>("li[id^='change-']")) {
        if (el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.top > line) { below = el.id; break; }
        if (r.bottom > line) inside = el.id;
      }
      setCurrent(inside ?? below);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => { window.removeEventListener("scroll", schedule); window.removeEventListener("resize", schedule); if (frame) cancelAnimationFrame(frame); };
  }, [listedIds, generatedOpen]);
  return current;
}

/**
 * The changed-file tree (desktop): the listed files only, sticky beside the list with its own
 * scrolling, marking the file at the top of the screen and keeping that item in view inside itself.
 * Generated and local files sit last, in a branch of their own that opens and closes with their
 * group in the list, as the list draws them.
 */
function ChangedTree({ listed, inGenerated, generatedOpen, setGeneratedOpen, current, onOpen }: {
  listed: Row[]; inGenerated: (r: Row) => boolean; generatedOpen: boolean; setGeneratedOpen: (v: boolean) => void; current: string | null; onOpen: (r: Row) => void;
}) {
  const nav = useRef<HTMLElement>(null);
  const tree = useMemo(() => fileTree(listed.filter(r => !inGenerated(r)), r => r.change.path), [listed, inGenerated]);
  const generated = useMemo(() => listed.filter(inGenerated), [listed, inGenerated]);
  const generatedTree = useMemo(() => fileTree(generated, r => r.change.path), [generated]);
  useEffect(() => {
    const box = nav.current;
    if (!box || !current || box.offsetParent === null) return;
    const item = document.getElementById(`tree-${current}`);
    if (!item || !box.contains(item)) return;
    const b = box.getBoundingClientRect(), r = item.getBoundingClientRect();
    // Scrolls the tree only, never the page: an item out of view comes to a third of the way down.
    const visibleBottom = Math.min(b.bottom, window.innerHeight);
    if (r.top < b.top || r.bottom > visibleBottom) box.scrollTop += r.top - b.top - (visibleBottom - b.top) / 3;
  }, [current, tree, generatedTree, generatedOpen]);
  return (
    <nav ref={nav} aria-label="Changed files" className="mb-4 hidden self-start overscroll-contain rounded-md border border-line py-1 lg:sticky lg:top-2 lg:block lg:max-h-[calc(100vh-1rem)] lg:overflow-auto">
      {listed.length === 0
        ? <p className="px-3 py-2 text-sm text-muted">No file matches.</p>
        : (
          <TreeView aria-label="Changed files" truncate>
            <FileTreeNodes nodes={tree} scope="source" current={current} onOpen={onOpen} />
            {generated.length > 0 && (
              <TreeView.Item id="tree-generated" expanded={generatedOpen} onExpandedChange={setGeneratedOpen}>
                <TreeView.LeadingVisual><TreeView.DirectoryIcon /></TreeView.LeadingVisual>
                <span className="italic">Generated or local files</span>
                <TreeView.TrailingVisual label={plural(generated.length, "file")}><CounterLabel aria-hidden="true">{generated.length}</CounterLabel></TreeView.TrailingVisual>
                <TreeView.SubTree><FileTreeNodes nodes={generatedTree} scope="generated" current={current} onOpen={onOpen} /></TreeView.SubTree>
              </TreeView.Item>
            )}
          </TreeView>
        )}
    </nav>
  );
}

/**
 * Generated and local files (lib/generated.ts), after the source files: a group closed at first,
 * whose header keeps the counts and any incomplete comparison visible while it is closed. Opening
 * it shows each file's box, collapsed, as any other.
 */
function GeneratedGroup({ open, onToggle, files, counts, children }: {
  /** `counts`: changes, and files whose changes may be missing, among the generated files listed (lib/filefilter.ts tally). */
  open: boolean; onToggle: () => void; files: number; counts: { changes: number; gaps: number }; children: ReactNode;
}) {
  return (
    <section id="generated-files" tabIndex={-1} aria-labelledby="generated-files-title" className="mb-4 scroll-mt-2 rounded-md border border-dashed border-line focus-visible:outline-2 focus-visible:outline-offset-2">
      <h3 id="generated-files-title" className="text-sm">
        <button type="button" aria-expanded={open} aria-controls="generated-files-list" onClick={onToggle}
          className="flex w-full flex-wrap items-center gap-2 rounded-md px-3 py-2 text-left hover:bg-hover">
          <ChevronIcon open={open} className="text-muted" />
          <span className="font-semibold">Generated or local files</span>
          <CounterLabel>{files}</CounterLabel>
          {counts.changes > 0 && <span className="text-muted">{plural(counts.changes, "change")}</span>}
          {counts.gaps > 0 && <Label variant="attention">{plural(counts.gaps, "file")} not fully shown</Label>}
          <span className="basis-full pl-6 text-xs font-normal text-muted">
            Editor caches and per-machine files, recognised by their folder (such as Unity Library, Unreal Saved, Godot .godot). Each is still listed and can be opened.
          </span>
        </button>
      </h3>
      <ul id="generated-files-list" hidden={!open} className="border-t border-dashed border-line px-2 pt-2">
        {open && children}
      </ul>
    </section>
  );
}

function FileTreeNodes({ nodes, scope, current, onOpen }: { nodes: TreeNode<Row>[]; scope: "source" | "generated"; current: string | null; onOpen: (r: Row) => void }): ReactNode {
  return nodes.map(n => n.kind === "folder" ? (
    <TreeView.Item key={`d:${n.path}`} id={treeFolderId(scope, n.path)} defaultExpanded>
      <TreeView.LeadingVisual><TreeView.DirectoryIcon /></TreeView.LeadingVisual>
      {visibleName(n.name)}
      <TreeView.SubTree><FileTreeNodes nodes={n.children} scope={scope} current={current} onOpen={onOpen} /></TreeView.SubTree>
    </TreeView.Item>
  ) : (
    <FileTreeItem key={`f:${n.item.key}`} row={n.item} name={n.name} current={n.item.id === current} onOpen={onOpen} />
  ));
}

/**
 * One file in the tree: its type icon first (named by a hidden label), then its name, then its
 * semantic change count and change status (named together by a hidden label).
 */
function FileTreeItem({ row, name, current, onOpen }: { row: Row; name: string; current: boolean; onOpen: (r: Row) => void }) {
  const status = STATUS[row.change.kind];
  const StatusIcon = status.icon;
  const n = events(row);
  return (
    <TreeView.Item id={`tree-${row.id}`} current={current} onSelect={() => onOpen(row)}>
      <TreeView.LeadingVisual label={row.type.label}><FileTypeIcon type={row.type} /></TreeView.LeadingVisual>
      <span title={`${visibleName(row.change.path)} · ${typeTitle(row.type)} · ${status.word}`}>{visibleName(name)}</span>
      <TreeView.TrailingVisual label={`${status.word}${n > 0 ? `, ${plural(n, "semantic change")}` : ""}`}>
        <span aria-hidden="true" className="inline-flex items-center gap-1.5">
          {n > 0 && <CounterLabel>{n}</CounterLabel>}
          <StatusIcon size={14} className={status.tone} />
        </span>
      </TreeView.TrailingVisual>
    </TreeView.Item>
  );
}

/** What a file's Blueprint graphs have to show, in words; null when it has none to speak of. */
function graphViewsText(views: NonNullable<SemanticDiff["graphViews"]>, events: number): string | null {
  if (views.state === "invalid") return "This file's graphs can't be shown.";
  if (views.semantic + views.layout === 0) return views.omitted > 0 ? `${plural(views.omitted, "graph")} can't be shown.` : null;
  return [
    events === 0 && views.layout > 0 ? `Only the layout changed, in ${plural(views.layout, "graph")}` : null,
    events > 0 || views.semantic > 0 ? `${plural(views.semantic, "graph")} with changes${views.layout > 0 ? `, ${views.layout} with only layout changes` : ""}` : null,
    views.omitted > 0 ? `${views.omitted} more can't be shown` : null,
  ].filter(Boolean).join("; ") + ".";
}

/** The line about a file's Blueprint graphs, and the way to them. */
function GraphViewsNote({ text, link, bordered }: { text: string; link: string | null; bordered: boolean }) {
  return (
    <p className={`flex flex-wrap items-center gap-x-2 px-4 py-1.5 text-xs text-muted ${bordered ? "border-t border-line" : ""}`}>
      <span>{text}</span>
      {link && <Link to={link} className="text-link hover:underline">View graphs</Link>}
    </p>
  );
}

/**
 * One changed path as a file box: header bar with its kind, path, outcome and signals, then the
 * semantic changes and the text diff. `children`: the boxes of its sidecar files, drawn inside it
 * (`sidecar` marks such a box: no gap, no sticky header).
 */
function ChangeBox({ id, server, repo, branch, detail, change, reconciled, mode, open, onToggle, autoText, generated, movedInto = null, type, sidecar = false, children }: {
  id: string; server: string; repo: string; branch: string | null; detail: RevisionDetail; change: ChangedPath; reconciled: Reconciled | undefined; mode: ViewMode;
  open: boolean; onToggle: () => void; autoText: boolean; generated: Generated | null; movedInto?: Generated | null; type: FileType; sidecar?: boolean; children?: ReactNode;
}) {
  // Line totals of a text diff once it has loaded (with the page or on a click): never fetched for the header.
  const [totals, setTotals] = useState<TextTotals | null>(null);
  // A removed path exists only in the base revision; everything else in this one.
  const at = change.kind === "removed" ? detail.base : detail.revision;
  const label = visibleName(change.path);
  const relocated = change.kind === "moved" || change.kind === "copied";
  const available = reconciled?.state === "available" ? reconciled : null;
  const entry = available?.entry(change);
  const matched = available && entry?.state === "matched" ? entry.file : null;
  const label2 = matched ? outcome(matched) : entry?.state === "absent" ? ABSENT : entry?.state === "disagrees" ? DISAGREES : null;
  const details = matched !== null && hasDetails(matched);
  // Same condition as TextDiffToggle: an addition, removal or unchanged relocation has nothing to compare.
  const textDiff = !BINARY.test(change.path) && textDiffSides(change, detail.base, detail.revision) !== null;
  // Stage 3: stored Blueprint graph views, opened on their own page by the entry's index in the report.
  const views = matched?.semantic?.graphViews;
  const viewCount = views?.state === "stored" ? views.semantic + views.layout : 0;
  const graphs = viewCount > 0 ? routes.graph(server, repo, detail.revision, available!.report.files.indexOf(matched!), matched!.path, null, branch) : null;
  const graphsText = views ? graphViewsText(views, matched!.semantic!.eventCount) : null;
  const support = matched ? supportOf(matched) : null;
  // The exact reason behind a short label: with the notes when the file has details, else on a line of its own.
  const why = details ? undefined : label2?.detail;
  const body = details || textDiff || graphsText !== null || why !== undefined;
  const sidecars = Array.isArray(children) ? children.length : children ? 1 : 0;
  // The change summary takes the place of an outcome that only counts changes, and "Not supported" or
  // "Partly supported" that of one that says no more; any other outcome (not compared, failed, no
  // changes …) keeps its label. No semantic diff for the type is a quiet note.
  const headline = matched && label2?.tone === "changes" ? semanticHeadline(matched) : null;
  const quiet = matched?.code === "no_handler";
  // "Added", "Removed" and "Moved from …, content unchanged" only repeat the status and old path beside the name.
  const restates = matched?.code === "added" || matched?.code === "removed" || (matched?.code === "unchanged" && relocated);
  const slash = change.path.lastIndexOf("/");
  const folder = visibleName(change.path.slice(0, slash + 1));
  const fileName = visibleName(change.path.slice(slash + 1));
  const name = <>{folder && <span className="text-muted">{folder}</span>}<span className="font-semibold">{fileName}</span></>;
  return (
    // Focusable from script only: the tree and the header links move the focus here.
    <li id={id} tabIndex={-1} className={`${sidecar ? "scroll-mt-2 border-t border-line" : "mb-4 scroll-mt-2 rounded-md border border-line"} focus-visible:outline-2 focus-visible:outline-offset-2`}>
      <div className={`${sidecar ? "" : "sticky top-0 z-10 rounded-t-md"} flex flex-wrap items-center gap-2 bg-subtle px-3 py-2 ${open && body ? "border-b border-line" : sidecar ? "" : "rounded-b-md"}`}>
        {body ? (
          <button type="button" aria-expanded={open} onClick={onToggle} className="rounded p-0.5 text-muted hover:bg-hover" aria-label={`${open ? "Collapse" : "Expand"} ${label}`}>
            <ChevronIcon open={open} />
          </button>
        ) : <span className="w-5" />}
        {/* The type icon stays beside the path when a long path wraps. */}
        <span className="flex min-w-0 items-start gap-2">
          <span title={typeTitle(type)} className="inline-flex pt-0.5"><FileTypeIcon type={type} /></span>
          <span className="min-w-0 font-mono text-[13px] break-all">
            {change.previousPath !== undefined && relocated && (
              <><span className="text-muted">{visibleName(change.previousPath)}</span> <span className="text-muted">→</span>{" "}</>
            )}
            {at ? <Link to={routes.blob(server, repo, at, change.path, branch)} title={label} className="text-fg hover:text-link hover:underline">{name}</Link> : <span title={label}>{name}</span>}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
          <span title={typeTitle(type)}>{type.label}</span>
          <span aria-hidden="true">·</span>
          <StatusMark kind={change.kind} />
          {relocated && <><span aria-hidden="true">·</span><span>{change.contentChanged ? "content changed" : "content unchanged"}</span></>}
          {/* A modification's mark is an icon alone, which already sets the summary apart. */}
          {(headline || totals) && change.kind !== "modified" && <span aria-hidden="true">·</span>}
          {headline && <span className="text-fg">{headline}</span>}
          {/* R63-1: a diff that changed no line's text says what changed instead of "+0 −0". */}
          {totals?.only && <span title={`Text diff: ${totals.only.toLowerCase()}; no line's text changed`}>{totals.only}</span>}
          {totals && !totals.only && (
            <span title={`Text diff: ${plural(totals.added, "line")} added, ${plural(totals.removed, "line")} removed`} className="font-mono">
              <span aria-hidden="true"><span className="text-add">+{totals.added.toLocaleString("en-US")}</span> <span className="text-del">−{totals.removed.toLocaleString("en-US")}</span></span>
              <span className="sr-only">text diff: {plural(totals.added, "line")} added, {plural(totals.removed, "line")} removed</span>
            </span>
          )}
        </span>
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {sidecar && <span className="text-xs text-muted">sidecar file</span>}
          {generated && <Label variant="secondary" title={generated.reason}>{GENERATED_WORD[generated.kind]}</Label>}
          {movedInto && <Label variant="attention" title={movedInto.reason}>Moved from source into a {GENERATED_WORD[movedInto.kind].toLowerCase()} folder</Label>}
          {label2 && !headline && !restates && support === null && (quiet
            ? <span className="text-xs text-muted">{label2.text}</span>
            : <OutcomeLabel value={label2} />)}
          {support && <Label variant="attention" title={SUPPORT[support].line}>{SUPPORT[support].label}</Label>}
          {graphs && <LinkButton as={Link} to={graphs} size="small">View graphs</LinkButton>}
          <LinkButton as={Link} to={routes.fileHistory(server, repo, detail.revision, change.path, branch)} size="small" aria-label={`History of ${label}`}>History</LinkButton>
          {at && <LinkButton as={Link} to={routes.blob(server, repo, at, change.path, branch)} size="small">View file</LinkButton>}
        </span>
      </div>
      {/* Keyed by generation: a replaced report starts closed. */}
      <div hidden={!open}>
        {details && (isEngineHandler(matched!.handler)
          ? <ChangeView key={available!.report.generation} file={matched!} label={label} mode={mode} />
          : <FileChanges key={available!.report.generation} file={matched!} label={label} />)}
        {why !== undefined && (
          <Explained about={label} className={`px-4 py-1.5 text-xs text-muted ${textDiff || graphsText !== null ? "border-b border-line" : ""}`} details={visibleName(why)}>
            {support && SUPPORT[support].line}
          </Explained>
        )}
        {graphsText !== null && <GraphViewsNote text={graphsText} link={graphs} bordered={details} />}
        {textDiff && (
          <div className={`px-3 py-2 empty:hidden ${details ? "border-t border-line" : ""}`}>
            {autoText
              ? <AutoTextDiff server={server} repo={repo} branch={branch} repositoryId={detail.repositoryId} label={label} change={change} base={detail.base} revision={detail.revision} onTotals={setTotals} />
              : <TextDiffToggle server={server} repo={repo} branch={branch} repositoryId={detail.repositoryId} label={label} change={change} base={detail.base} revision={detail.revision} onTotals={setTotals} />}
          </div>
        )}
      </div>
      {sidecars > 0 && <ul aria-label={`Sidecar files of ${label}`} className="border-t border-line">{children}</ul>}
    </li>
  );
}
