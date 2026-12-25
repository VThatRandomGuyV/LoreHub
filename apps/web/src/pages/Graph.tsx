/**
 * `/:server/:repo/revision/:rev/graph?entry=&path=&graph=&branch=`: the stored Blueprint graph
 * views of one report entry, drawn read-only before and after (docs/design/blueprint-graph-visualization.md,
 * Stage 3; docs/web-app.md, "Graph views"). Loaded only when a graph is opened (App.tsx), and the
 * renderer only once a view is drawn (graph/renderer.ts).
 *
 * - The report is looked up on every entry to the page; its generation and the entry's index bind
 *   every graph request, and the entry's path must still be the one in the address. A replaced
 *   report (409 report_replaced) is looked up again.
 * - Graphs are chosen by GUID from the entry's index; a nested graph's label is its breadcrumb.
 * - Highlights, row targets and locations come from the route only: nothing here compares graphs.
 * - The change list is always shown; when a side can't be drawn it is what remains.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { Button, LinkButton, SegmentedControl } from "@primer/react";
import type { GraphEvent, GraphIndex, GraphIndexEntry, GraphKind, GraphNodeMark, GraphSideView, GraphViewAnswer } from "@lorehub/api-types";
import { Explained } from "../components/Explained.tsx";
import { RepoHeader } from "../components/Layout.tsx";
import { Empty, ErrorView, invalidAddress, Loading } from "../components/States.tsx";
import { ApiFailure, isRevisionHash } from "../lib/api.ts";
import {
  breadcrumb, coverageNote, coverageText, defaultDrawn, eventsNotice, firstChange, layoutOf, LISTED_KINDS, LOCATED_TEXT, MARK_WORDS, navigate,
  omittedText, RENDER_CAP, rowTargets, sideHighlights, SIDES, type FocusWindow, type Side, type SideHighlights,
} from "../lib/graph.ts";
import { shortHash } from "../lib/format.ts";
import { opMarker, plural, sentence } from "../lib/report.ts";
import { baseName, routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { atTitle } from "../lib/title.ts";
import { useEntry, useGraphIndex, useGraphView, useReport } from "../queries.ts";
import type { DrawnSide, MountedSide } from "../graph/renderer.ts";

const GUID = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
const SIDE_WORD: Record<Side, string> = { before: "Before", after: "After" };
const KIND_WORD: Record<GraphKind, string> = {
  event_graph: "Event graph", function: "Function", macro: "Macro", delegate: "Delegate", state_machine: "State machine",
  state: "State", transition: "Transition rule", conduit: "Conduit", subgraph: "Collapsed graph",
};
/** Why a graph route had no view (404 graph_view_missing), shown on request. */
const MISSING_WORDS: Record<string, string> = {
  no_such_entry: "The report has no such file entry.",
  not_eligible: "This file has no Blueprint comparison with graph views.",
  malformed_output: "The stored result for this file is malformed.",
  no_views_in_report: "This report was made before graph views were stored, or with them turned off.",
  not_stored: "No graph view was stored for this graph.",
  graph_views_invalid: "The stored graph views of this file failed validation, so none is shown.",
};
const NO_GRAPH = "This graph can't be shown. Its changes are listed on the revision page.";

const isReplaced = (e: unknown) => e instanceof ApiFailure && e.code === "report_replaced";

export default function GraphPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const branch = search.get("branch");
  const entryText = search.get("entry") ?? "";
  const entry = /^\d{1,6}$/.test(entryText) ? Number(entryText) : -1;
  const path = search.get("path");
  const graphParam = search.get("graph");
  const valid = isRevisionHash(rev) && entry >= 0 && path !== null && (graphParam === null || GUID.test(graphParam));
  const visit = useEntry();
  const report = useReport(server, repo, rev, visit, valid);
  const lookup = report.data;
  const available = lookup?.state === "available" ? lookup.report : null;
  const file = available?.files[entry];
  const fileOk = file !== undefined && file.path === path;
  const generation = fileOk ? available!.generation : undefined;
  const index = useGraphIndex(server, repo, rev, generation, entry, path ?? "");
  const graphId = graphParam ?? index.data?.views[0]?.id;
  const view = useGraphView(server, repo, rev, generation, entry, path ?? "", index.data ? graphId : undefined);

  // A replaced report: look it up again, once per generation; the page then follows the new one.
  const [replacedFrom, setReplacedFrom] = useState<string | null>(null);
  const replaced = isReplaced(index.error) || isReplaced(view.error);
  useEffect(() => {
    if (replaced && generation !== undefined && replacedFrom !== generation) {
      setReplacedFrom(generation);
      void report.refetch();
    }
  }, [replaced, generation, replacedFrom, report]);

  const back = routes.revision(server, repo, rev, branch);
  const shown = index.data?.views.find(v => v.id === graphId);
  const header = (
    <RepoHeader server={server} repo={repo} active="revision" rev={isRevisionHash(rev) ? rev : undefined} branch={branch} repositoryId={lookup?.repositoryId}
      title={valid ? [shown ? visibleName(shown.label ?? shown.name) : "Blueprint graphs", atTitle(visibleName(baseName(path)), shortHash(rev))] : []} />
  );
  const title = (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h1 className="min-w-0 text-lg font-semibold break-all">
        Blueprint graphs <span className="font-mono text-base font-normal text-muted">{path === null ? "" : visibleName(path)}</span>
      </h1>
      <LinkButton as={Link} to={back} size="small">Back to the revision</LinkButton>
    </div>
  );
  const page = (body: ReactNode) => <>{header}{title}{body}</>;

  if (!valid) return page(<ErrorView error={invalidAddress("A graph address needs a full revision hash, an entry number, a path and, optionally, a graph GUID.")} />);
  if (report.isPending) return page(<Loading label="Looking up the report…" />);
  if (report.isError) return page(<ErrorView error={report.error} onRetry={() => report.refetch()} />);
  if (!available) return page(<Empty>There is no usable report for this revision now, so no graph can be shown. <Link to={back} className="text-link hover:underline">Back to the revision</Link></Empty>);
  if (!fileOk) {
    return page(<Empty>The report for this revision changed and no longer has this file at this place. <Link to={back} className="text-link hover:underline">Open the revision again</Link></Empty>);
  }
  const notice = replacedFrom !== null && replacedFrom !== generation
    ? <p role="status" className="mb-3 rounded-md border border-chg/40 bg-chg-soft px-3 py-2 text-sm">The report was replaced while you were viewing it; this is the new one.</p>
    : null;
  if (replaced && replacedFrom === generation && !report.isFetching) {
    return page(<ErrorView error={index.error ?? view.error} onRetry={() => { setReplacedFrom(null); }} />);
  }
  if (index.isPending || replaced) return page(<>{notice}<Loading label="Loading the graph views…" /></>);
  if (index.isError) return page(<>{notice}<GraphError error={index.error} onRetry={() => index.refetch()} /></>);
  const views = index.data.views;
  const graphLink = (id: string) => routes.graph(server, repo, rev, entry, path!, id, branch);

  return page(
    <>
      {notice}
      <div className="lg:grid lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-4">
        <GraphList index={index.data} selected={graphId} link={graphLink} />
        <div className="min-w-0">
          {views.length === 0 ? (
            <Empty>This file's graphs can't be shown. Its changes are listed on the revision page.</Empty>
          ) : view.isPending ? (
            <Loading label="Loading the graph…" />
          ) : view.isError ? (
            <GraphError error={view.error} onRetry={() => view.refetch()} />
          ) : (
            <GraphViewPanel key={`${generation}:${entry}:${view.data.graph.id}`} view={view.data} views={views} link={graphLink} />
          )}
        </div>
      </div>
    </>,
  );
}

function GraphError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiFailure && error.code === "graph_view_missing") {
    return (
      <div className="rounded-md border border-dashed border-line px-4 py-6 text-sm text-muted">
        <Explained about="the graph" details={MISSING_WORDS[error.reason ?? ""] ?? "No graph view was stored for this."}>{NO_GRAPH}</Explained>
      </div>
    );
  }
  return <ErrorView error={error} onRetry={onRetry} />;
}

/** The entry's stored views, chosen by GUID; nested graphs show their label. */
function GraphList({ index, selected, link }: { index: GraphIndex; selected: string | undefined; link: (id: string) => string }) {
  const omitted = omittedText(index.omitted);
  return (
    <nav aria-label="Graphs in this file" className="mb-4 self-start rounded-md border border-line text-sm lg:sticky lg:top-2">
      <h2 className="border-b border-line bg-subtle px-3 py-2 font-semibold">
        {plural(index.views.length, "graph")}
      </h2>
      <ul>
        {index.views.map(v => (
          <li key={v.id}>
            <Link
              to={link(v.id)} aria-current={v.id === selected ? "page" : undefined}
              className={`block border-b border-line/60 px-3 py-2 hover:bg-hover ${v.id === selected ? "bg-subtle font-medium" : ""}`}
              title={`Graph ${v.id}`}
            >
              <span className="block break-words">{visibleName(v.label ?? v.name)}</span>
              <span className="text-xs text-muted">{KIND_WORD[v.kind]} · {indexCounts(v)}</span>
            </Link>
          </li>
        ))}
      </ul>
      {omitted && (
        <Explained about="the graphs not shown" className="px-3 py-2 text-xs text-muted" details={omitted}>
          {plural(index.omitted.reduce((sum, o) => sum + o.count, 0), "more graph")} can't be shown.
        </Explained>
      )}
    </nav>
  );
}

const indexCounts = (v: GraphIndexEntry) =>
  v.eligibility === "layout" ? "layout only" : `${plural(v.eventCount, "change")}${v.layout.moved + v.layout.resized > 0 ? `, ${v.layout.moved + v.layout.resized} layout` : ""}`;

interface Focus { guid: string; seq: number }

/** One graph view: breadcrumb, coverage, the drawn sides and the change list. */
function GraphViewPanel({ view, views, link }: { view: GraphViewAnswer; views: GraphIndexEntry[]; link: (id: string) => string }) {
  // A listed kind (a state machine) shows every node of both sides: lists have no render cap.
  const listed = LISTED_KINDS.has(view.graph.kind);
  const cap = listed ? Infinity : RENDER_CAP;
  const layout = useMemo(() => layoutOf(view, cap), [view, cap]);
  const highlights = useMemo<Record<Side, SideHighlights>>(() => ({
    before: sideHighlights(view.before, view.marks.before), after: sideHighlights(view.after, view.marks.after),
  }), [view]);
  const [shown, setShown] = useState<Side>(layout.mode === "single" ? layout.first : "after");
  const [windows, setWindows] = useState<Partial<Record<Side, FocusWindow>>>({});
  const [focus, setFocus] = useState<Partial<Record<Side, Focus>>>({});
  const [failed, setFailed] = useState<Partial<Record<Side, string>>>({});
  const [drawnInfo, setDrawnInfo] = useState<Partial<Record<Side, DrawnSide>>>({});
  const [note, setNote] = useState<string | null>(null);
  const seq = useRef(0);
  const sides: Side[] = layout.mode === "both" ? ["before", "after"] : [shown];
  const drawnOf = (s: Side): number[] => windows[s]?.nodes ?? defaultDrawn(view[s]!, cap);

  /** Shows a change on both sides (lib/graph.ts, navigate; F117); a target that can't be located is said so (F119). */
  const go = (targets: Partial<Record<Side, string>>) => {
    const n = navigate(view, windows, targets, shown, layout.mode === "single", cap);
    const nextFocus: Partial<Record<Side, Focus>> = {};
    for (const s of SIDES) if (n.focus[s] !== undefined) nextFocus[s] = { guid: n.focus[s]!, seq: ++seq.current };
    setShown(n.shown);
    setWindows(n.windows);
    setFocus(nextFocus);
    setNote(n.missing.length > 0
      ? `${n.missing.map(s => SIDE_WORD[s]).join(" and ")}: this node is not shown on the graph.`
      : null);
  };
  /** The renderer could not centre a node it was asked to (F119). */
  const focusFailed = (s: Side) => setNote(`${SIDE_WORD[s]}: this change may not be shown on the graph.`);

  const crumbs = breadcrumb(views, view.graph);
  const g = view.graph;
  const allFailed = sides.every(s => failed[s] !== undefined);
  return (
    <section aria-labelledby="graph-title">
      <nav aria-label="Graph path" className="mb-1 flex flex-wrap items-center gap-1 text-sm text-muted">
        {crumbs.map((c, i) => (
          <span key={i} className="flex items-center gap-1">
            {i > 0 && <span aria-hidden="true">›</span>}
            {i === crumbs.length - 1 ? (
              <span id="graph-title" className="font-semibold text-fg break-all" aria-current="page">{visibleName(c.name)}</span>
            ) : c.id ? <Link to={link(c.id)} className="text-link hover:underline break-all">{visibleName(c.name)}</Link> : <span className="break-all">{visibleName(c.name)}</span>}
          </span>
        ))}
        <span className="ml-2 rounded-full border border-line px-2 text-xs">{KIND_WORD[g.kind]}</span>
      </nav>

      <div className="mb-3 space-y-1 text-sm">
        {g.eligibility === "layout" && <p className="text-muted">Only the layout of this graph changed.</p>}
        {listed && <p className="text-muted">State machines are shown as a list of their states.</p>}
        {!g.complete && (
          <Explained about="this graph" details={<span className="text-muted">Its node list could not be fully read: a node on one side only is unknown, not added or removed.</span>}>
            <span className="text-chg">This graph is only partly supported, so some nodes may be missing.</span>
          </Explained>
        )}
        {SIDES.map(s => {
          const side = view[s];
          if (!side) return <p key={s} className="text-muted">{s === "before" ? "This graph is new." : "This graph was removed."}</p>;
          const left = coverageNote(side.coverage);
          if (left === null) return null;
          return <Explained key={s} about={`the ${s} side`} className="text-muted" details={`${coverageText(side.coverage)}.`}>{SIDE_WORD[s]}: {left}.</Explained>;
        })}
      </div>

      {layout.mode === "single" && (
        <div className="mb-2 flex flex-wrap items-center gap-3 text-sm">
          {layout.toggle && (
            <SegmentedControl aria-label="Side shown" size="small" onChange={i => setShown(i === 0 ? "before" : "after")}>
              <SegmentedControl.Button selected={shown === "before"}>Before</SegmentedControl.Button>
              <SegmentedControl.Button selected={shown === "after"}>After</SegmentedControl.Button>
            </SegmentedControl>
          )}
          {layout.toggle && <span className="text-muted">Both sides together have more than {RENDER_CAP} nodes, so one side is drawn at a time.</span>}
        </div>
      )}

      {allFailed ? (
        <div role="alert" className="mb-3 rounded-md border border-del/40 bg-del-bg px-3 py-2 text-sm">
          <Explained about="the error" details={sentence(failed[sides[0]!]!)}>The graph could not be drawn. Its changes are listed below.</Explained>
        </div>
      ) : (
        <div className={`mb-3 grid gap-2 ${sides.length === 2 ? "md:grid-cols-2" : ""}`}>
          {sides.map(s => {
            const side = view[s]!;
            const drawn = drawnOf(s);
            const win = windows[s];
            return (
              <div key={s} className="min-w-0 rounded-md border border-line">
                <div className="flex flex-wrap items-center gap-2 border-b border-line bg-subtle px-3 py-1.5 text-sm">
                  <span className="font-semibold">{SIDE_WORD[s]}</span>
                  {win ? (
                    <>
                      <span className="text-muted">Focused on this change: {drawn.length} of {plural(side.nodes.length, "stored node")}.</span>
                      <Button size="small" variant="invisible" onClick={() => setWindows(w => { const n = { ...w }; delete n[s]; return n; })}>
                        Show the first {Math.min(RENDER_CAP, side.nodes.length)} again
                      </Button>
                    </>
                  ) : drawn.length < side.nodes.length ? (
                    <span className="text-muted">Drawing the first {drawn.length} of {plural(side.nodes.length, "stored node")}, the changes first.</span>
                  ) : null}
                  <DrawnNotice info={drawnInfo[s]} />
                </div>
                {listed ? (
                  <NodeList label={SIDE_WORD[s]} side={side} highlights={highlights[s]} focus={focus[s] ?? null} />
                ) : failed[s] !== undefined ? (
                  <div role="alert" className="px-3 py-6 text-sm">
                    <Explained about="the error" details={sentence(failed[s]!)}>This side could not be drawn. The changes are listed below.</Explained>
                  </div>
                ) : (
                  <Canvas
                    key={`${s}:${win?.guid ?? ""}`} label={SIDE_WORD[s]} side={side} drawn={drawn} highlights={highlights[s]}
                    focus={focus[s] ?? null} initial={firstChange(view, s)}
                    onFailed={e => setFailed(f => ({ ...f, [s]: e instanceof Error ? e.message : "renderer error" }))}
                    onDrawn={info => setDrawnInfo(d => ({ ...d, [s]: info }))} onFocusFailed={() => focusFailed(s)}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      <Legend />
      <ChangeList view={view} go={go} note={note} setNote={setNote} />
    </section>
  );
}

/**
 * One side drawn by the renderer, loaded on first use. Remounts when its node set changes (a focused
 * window); a focus request centres a node once drawn.
 */
function Canvas({ label, side, drawn, highlights, focus, initial, onFailed, onDrawn, onFocusFailed }: {
  label: string; side: GraphSideView; drawn: number[]; highlights: SideHighlights; focus: Focus | null; initial: string | null;
  onFailed: (e: unknown) => void; onDrawn: (info: DrawnSide) => void; onFocusFailed: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const mounted = useRef<MountedSide | null>(null);
  const [ready, setReady] = useState(false);
  const drawnKey = drawn.join(",");
  const latest = useRef({ focus, initial, onFailed, onDrawn, onFocusFailed, drawn });
  latest.current = { focus, initial, onFailed, onDrawn, onFocusFailed, drawn };

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    void (async () => {
      try {
        const { mountSide } = await import("../graph/renderer.ts");
        if (cancelled || !host.current) return;
        const m = await mountSide(host.current, side, latest.current.drawn, highlights);
        if (cancelled) { m.destroy(); return; }
        mounted.current = m;
        setReady(true);
        latest.current.onDrawn(m.drawn);
        const requested = latest.current.focus?.guid;
        if (requested) { if (!(await m.focus(requested))) latest.current.onFocusFailed(); }
        else if (latest.current.initial) await m.focus(latest.current.initial);
      } catch (e) {
        if (!cancelled) latest.current.onFailed(e);
      }
    })();
    return () => {
      cancelled = true;
      mounted.current?.destroy();
      mounted.current = null;
    };
  }, [side, drawnKey, highlights]);

  useEffect(() => {
    const m = mounted.current;
    if (!m) return;
    if (focus) void m.focus(focus.guid).then(ok => { if (!ok) latest.current.onFocusFailed(); });
    else m.clearFocus();
  }, [focus]);

  return (
    <div className="relative h-[520px]">
      {!ready && <div className="absolute inset-0 z-10 flex items-center justify-center bg-canvas/70"><Loading label={`Drawing the ${label.toLowerCase()} side…`} /></div>}
      <div ref={host} className="lh-canvas h-full" role="img" aria-label={`${label}: the graph, read-only. Drag to pan, scroll to zoom. The changes are listed below.`} />
    </div>
  );
}

const LIST_MARK: Record<GraphNodeMark, string> = {
  added: "border-l-[#3fb950]", removed: "border-l-[#f85149]", modified: "border-l-[#d29922]", rewired: "border-l-[#a371f7]",
  moved: "border-dashed border-l-[#8b949e]", resized: "border-dashed border-l-[#8b949e]",
};

/** A listed side (a state machine): its stored nodes in stored order, marked as the route says; a focus request scrolls to one. */
function NodeList({ label, side, highlights, focus }: { label: string; side: GraphSideView; highlights: SideHighlights; focus: Focus | null }) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!focus) return;
    const item = [...(list.current?.children ?? [])].find(li => (li as HTMLElement).dataset.lhGuid === focus.guid);
    item?.scrollIntoView({ block: "nearest" });
  }, [focus]);
  return (
    <ul ref={list} aria-label={`${label}: the graph's nodes`} className="h-[520px] overflow-auto text-sm">
      {side.nodes.map((n, i) => {
        const mark = n.id !== undefined && !n.ambiguousId ? highlights.nodes.get(n.id) : undefined;
        const focused = focus !== null && n.id === focus.guid;
        return (
          <li
            key={i} data-lh-guid={n.id} data-lh-mark={mark}
            className={`border-b border-l-4 border-b-line/60 px-3 py-1.5 ${mark ? LIST_MARK[mark] : "border-l-transparent"} ${focused ? "bg-chg-soft" : ""}`}
          >
            <span className="break-words">{visibleName(n.title)}</span>
            {mark && <span className="ml-2 text-xs text-muted">({MARK_WORDS[mark]})</span>}
            {n.comment && <span className="block text-xs break-words text-muted">{visibleName(n.comment)}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/** What a mount could not draw (F119): nodes, and changed connections, apart from those on hidden or collapsed pins. */
function DrawnNotice({ info }: { info: DrawnSide | undefined }) {
  if (!info) return null;
  const parts: string[] = [];
  if (info.missingNodes.length > 0) parts.push(`${plural(info.missingNodes.length, "node")} could not be drawn`);
  if (info.missingWires > 0) parts.push(`${plural(info.missingWires, "changed connection")} could not be drawn`);
  const hidden = info.hiddenWires > 0 ? `${plural(info.hiddenWires, "changed connection")} on hidden or collapsed pins not drawn.` : null;
  return (
    <>
      {parts.length > 0 && <span role="status" className="text-chg">{parts.join("; ")}: see the change list.</span>}
      {hidden && <span className="text-muted">{hidden}</span>}
    </>
  );
}

const LEGEND: [string, string][] = [
  ["border-[#3fb950]", MARK_WORDS.added], ["border-[#f85149]", MARK_WORDS.removed], ["border-[#d29922]", MARK_WORDS.modified],
  ["border-[#a371f7]", MARK_WORDS.rewired], ["border-dashed border-[#8b949e]", "layout only"],
];
function Legend() {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1" aria-hidden="true">
        {LEGEND.map(([cls, word]) => <span key={word} className="flex items-center gap-1"><span className={`inline-block h-3 w-3 rounded-sm border-2 ${cls}`} />{word}</span>)}
      </p>
      <a href="/third-party-notices.txt" className="text-link hover:underline">Graph renderer: ueblueprint (MIT) · notices</a>
    </div>
  );
}

/** The graph's events from the route (with where each is), and the nodes with only a layout change, apart. */
function ChangeList({ view, go, note, setNote }: { view: GraphViewAnswer; go: (t: Partial<Record<Side, string>>) => void; note: string | null; setNote: (n: string | null) => void }) {
  const notice = eventsNotice(view);
  const titleOf = (guid: string) => view.after?.nodes.find(n => n.id === guid)?.title ?? view.before?.nodes.find(n => n.id === guid)?.title ?? guid;
  const posOf = (s: Side, guid: string) => view[s]?.nodes.find(n => n.id === guid)?.pos;
  const layoutRows = [
    ...view.graph.layout.moved.map(guid => ({ guid, word: "Moved" })),
    ...view.graph.layout.resized.map(guid => ({ guid, word: "Resized" })),
  ];
  return (
    <section aria-labelledby="graph-changes" className="rounded-md border border-line text-[13px]">
      <h2 id="graph-changes" className="border-b border-line bg-subtle px-3 py-2 text-sm font-semibold">
        Changes in this graph <span className="font-normal text-muted">· {view.eventsInGraph}</span>
      </h2>
      {note && <p role="status" className="border-b border-line px-3 py-1.5 text-chg">{note}</p>}
      {view.events.length === 0 && view.eventsInGraph === 0 && <p className="px-3 py-2 text-muted">No semantic changes in this graph.</p>}
      <ul>{view.events.map(e => <EventRow key={e.index} event={e} go={go} setNote={setNote} />)}</ul>
      {notice && <p className="border-t border-line px-3 py-2 text-chg">{notice}</p>}
      {layoutRows.length > 0 && (
        <>
          <h3 className="border-y border-line bg-hunk/70 px-3 py-1 font-mono text-xs text-muted">Layout only (not counted as changes) · {layoutRows.length}</h3>
          <ul>
            {layoutRows.map(r => {
              const a = posOf("before", r.guid), b = posOf("after", r.guid);
              const targets = { ...(a && { before: r.guid }), ...(b && { after: r.guid }) };
              return (
                <li key={`${r.word}:${r.guid}`}>
                  <button type="button" onClick={() => go(targets)} className="flex w-full px-3 py-1 text-left font-mono hover:bg-hover">
                    <span className="break-words">
                      {r.word}: {visibleName(titleOf(r.guid))}
                      {r.word === "Moved" && a && b && <span className="text-muted"> [{a.join(", ")}] → [{b.join(", ")}]</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

function EventRow({ event, go, setNote }: { event: GraphEvent; go: (t: Partial<Record<Side, string>>) => void; setNote: (n: string | null) => void }) {
  const { marker, word } = opMarker(event.op);
  const targets = rowTargets(event);
  const where = LOCATED_TEXT[event.located];
  const navigable = Object.keys(targets).length > 0;
  const body = (
    <>
      <span aria-hidden="true" className="w-8 shrink-0 text-center text-muted">{marker}</span>
      <span className="sr-only">{visibleName(word)}: </span>
      <span className="min-w-0 break-words">
        {visibleName(event.text)}
        {where && <span className="ml-2 font-sans text-xs text-muted" title={where.why}>({where.text})</span>}
      </span>
    </>
  );
  return (
    <li className="border-b border-line/40 last:border-b-0">
      {navigable ? (
        <button type="button" onClick={() => go(targets)} className="flex w-full py-1 pr-3 text-left font-mono hover:bg-hover">{body}</button>
      ) : (
        <button
          type="button" className="flex w-full py-1 pr-3 text-left font-mono text-muted hover:bg-hover"
          onClick={() => setNote((where ?? LOCATED_TEXT.not_stored)!.why)}
        >
          {body}
        </button>
      )}
    </li>
  );
}
