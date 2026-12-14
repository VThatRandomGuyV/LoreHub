/**
 * The change view of one engine-format file (G1.5 PR 3; docs/design/replay-findings-bulk-plan.md,
 * section 7.3), in GitHub's file-diff layout: sections as hunk-like header rows, one row per
 * change with its before and after values, then what could not be placed, in its original order.
 * Where each row goes is decided by lib/changeview.ts; this file only draws it.
 *
 * Every string comes from the repository: text nodes only, with invisible characters made visible.
 * Colour swatches are SVG fill attributes (no inline style, so the page's CSP holds).
 */
import { useId, useMemo, useState } from "react";
import type { ReportFile } from "@lorehub/api-types";
import { buildFileView, FLAT_WORDING, wording, type EngineHandler, type FileView, type Fold, type Group, type Row } from "../lib/changeview.ts";
import { eventCountsNotice, graphsNotSent, groupEventList, opMarker, plural } from "../lib/report.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";
import { swatchFill, type ShownValue } from "../lib/valueformat.ts";
import { EventRow, FileChanges, Notes, ROWS } from "./SemanticDetails.tsx";

/** Change rows drawn before "Show all". */
export const INITIAL_CHANGE_ROWS = 25;

const linkButton = "rounded text-link hover:underline";
const gutterOf = (op: string) => ROWS[opMarker(op).marker] ?? { row: "bg-canvas", gutter: "bg-subtle text-muted" };

/** The change view of a file, or the existing Blueprint list when that is all the file has. */
export function ChangeView({ file, label }: { file: ReportFile; label: string }) {
  const view = useMemo(() => buildFileView(file), [file]);
  if (view.mode === "blueprint") {
    return (
      <>
        {view.reason && <FlatNote text={FLAT_WORDING[view.reason]} />}
        <FileChanges file={file} label={label} />
      </>
    );
  }
  return <Sectioned file={file} view={view} label={label} />;
}

function FlatNote({ text }: { text: string }) {
  return <p className="border-b border-line bg-subtle px-4 py-1.5 text-xs text-muted">{text}</p>;
}

/** A display line of the table: built in order, then cut after the first rows. */
type Line =
  | { t: "heading"; key: string; text: string; count: number; depth: number; strong: boolean; title?: string }
  /** `label`: a section holding only this row, drawn inline instead of as a heading. */
  | { t: "row"; key: string; row: Row; depth: number; label?: string }
  | { t: "fold"; key: string; fold: Fold; depth: number }
  | { t: "event"; key: string; row: Row };

function linesOf(view: FileView, file: ReportFile): Line[] {
  const out: Line[] = [];
  if (view.folds.length > 0) {
    out.push({ t: "heading", key: "folds", text: "Repeated changes", count: view.folds.reduce((n, f) => n + f.rows.length, 0), depth: 0, strong: true });
    for (const f of view.folds) out.push({ t: "fold", key: `fold:${f.key}`, fold: f, depth: 0 });
  }
  const walk = (g: Group) => {
    if (g.rows.length === 1 && g.folds.length === 0 && g.children.length === 0) {
      out.push({ t: "row", key: `r:${g.rows[0]!.index}`, row: g.rows[0]!, depth: g.depth, label: g.label });
      return;
    }
    out.push({ t: "heading", key: `g:${g.key}`, text: g.label, count: g.total, depth: g.depth, strong: false, ...(g.labelCut && { title: "Name shortened" }) });
    for (const r of g.rows) out.push({ t: "row", key: `r:${r.index}`, row: r, depth: g.depth + 1 });
    for (const f of g.folds) out.push({ t: "fold", key: `fold:${f.key}`, fold: f, depth: g.depth + 1 });
    g.children.forEach(walk);
  };
  for (const c of view.categories) {
    if (c.title !== null && (view.categories.length > 1 || view.handler !== "unity-diff")) out.push({ t: "heading", key: `c:${c.key}`, text: c.title, count: c.total, depth: 0, strong: true });
    for (const f of c.folds) out.push({ t: "fold", key: `fold:${f.key}`, fold: f, depth: 0 });
    c.groups.forEach(walk);
  }
  if (view.blueprint.length > 0) {
    const byEvent = new Map(view.blueprint.map(r => [r.event!, r]));
    for (const g of groupEventList(file.semantic!, view.blueprint.map(r => r.event!))) {
      out.push({ t: "heading", key: `bp:${g.key}`, text: g.title, count: g.events.length, depth: 0, strong: true, ...(g.graphId !== null && { title: `Graph id ${g.graphId}` }) });
      for (const e of g.events) out.push({ t: "event", key: `e:${byEvent.get(e)!.index}`, row: byEvent.get(e)! });
    }
  }
  if (view.other.length > 0) {
    // In a flat file every row is here, and the note above the table says why; no heading needed then.
    if (view.mode === "sectioned" || view.blueprint.length > 0) out.push({ t: "heading", key: "other", text: "Other changes", count: view.other.length, depth: 0, strong: true });
    for (const r of view.other) out.push({ t: "row", key: `r:${r.index}`, row: r, depth: 0 });
  }
  return out;
}

const isChange = (l: Line) => l.t !== "heading";

function Sectioned({ file, view, label }: { file: ReportFile; view: FileView; label: string }) {
  const s = file.semantic!;
  const handler = view.handler;
  const [all, setAll] = useState(false);
  const panel = useId();
  const lines = useMemo(() => linesOf(view, file), [view, file]);
  const changes = lines.filter(isChange).length;
  // Cut after the first rows; a heading is drawn only with a row after it.
  let shown = lines;
  if (!all && changes > INITIAL_CHANGE_ROWS) {
    let n = 0;
    const end = lines.findIndex(l => isChange(l) && ++n > INITIAL_CHANGE_ROWS);
    shown = lines.slice(0, end);
    while (shown.length > 0 && shown[shown.length - 1]!.t === "heading") shown = shown.slice(0, -1);
  }
  const notice = eventCountsNotice(s);
  const graphsLeftOut = handler === "uasset-diff" ? graphsNotSent(s) : 0;
  return (
    <div id={panel} className="text-[13px]">
      {view.reason && <FlatNote text={FLAT_WORDING[view.reason]} />}
      {view.mode === "sectioned" && view.withoutRecord > 0 && (
        <FlatNote text={`${plural(view.withoutRecord, "change was", "changes were")} sent without its record and ${view.withoutRecord === 1 ? "is" : "are"} listed under Other changes as recorded.`} />
      )}
      {shown.length > 0 && (
        <table className="w-full border-collapse">
          <thead className="sr-only"><tr><th>Change</th><th>What</th><th>Before</th><th>After</th></tr></thead>
          <tbody>{shown.map(l => <LineRow key={l.key} line={l} handler={handler} />)}</tbody>
        </table>
      )}
      {changes > INITIAL_CHANGE_ROWS && (
        <button
          type="button" aria-expanded={all} aria-controls={panel} onClick={() => setAll(!all)}
          className="block w-full border-t border-line bg-subtle py-1.5 text-center text-xs font-medium text-link hover:bg-hunk"
        >
          {all ? "Show fewer changes" : `Show all ${plural(changes, "change")}`}<span className="sr-only"> of {label}</span>
        </button>
      )}
      {notice !== null && (
        <p className="border-t border-line px-4 py-2 text-chg">
          {notice}
          {graphsLeftOut > 0 && <> {plural(graphsLeftOut, "more graph has", "more graphs have")} changes that are not shown here.</>}
        </p>
      )}
      {view.editorOnly.length > 0 && <EditorOnly rows={view.editorOnly} handler={handler} />}
      <Notes file={file} extra={view.extraLines} />
    </div>
  );
}

function LineRow({ line, handler }: { line: Line; handler: EngineHandler }) {
  switch (line.t) {
    case "heading":
      return (
        <tr className={line.strong ? "bg-subtle" : "bg-hunk/70"}>
          <td colSpan={4} className={`border-y border-line/60 py-1 pr-4 font-mono text-xs ${line.strong ? "font-semibold text-fg" : "text-muted"}`}>
            <span className={INDENT[Math.min(line.depth, INDENT.length - 1)]} title={line.title}>{visibleName(line.text)}</span>
            <span className="text-muted/70"> · {line.count}</span>
          </td>
        </tr>
      );
    case "row": return <ChangeRow row={line.row} handler={handler} depth={line.depth} label={line.label} />;
    case "event": return <tr><td colSpan={4} className="p-0"><ul><EventRow event={line.row.event!} /></ul></td></tr>;
    case "fold": return <FoldRow fold={line.fold} handler={handler} depth={line.depth} />;
  }
}

/** Indentation per section depth (fixed classes: Tailwind sees them whole). */
const INDENT = ["pl-4", "pl-8", "pl-12", "pl-16", "pl-20", "pl-24", "pl-28", "pl-32", "pl-36"];

function Marker({ op }: { op: string }) {
  const { marker, word } = opMarker(op);
  return (
    <td className={`w-10 py-1 text-center align-top font-mono select-none ${gutterOf(op).gutter}`}>
      <span aria-hidden="true">{marker}</span><span className="sr-only">{visibleName(word)}</span>
    </td>
  );
}

function Value({ value, side }: { value: ShownValue | undefined; side: "before" | "after" }) {
  if (!value) return <td className="w-44 px-3 py-1 align-top text-muted"><span aria-hidden="true">—</span><span className="sr-only">{side === "before" ? "not set before" : "not set after"}</span></td>;
  return (
    <td className="w-44 px-3 py-1 align-top font-mono wrap-anywhere" title={visibleName(value.exact)}>
      {value.rgba && (
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" className="mr-1.5 inline-block align-[-1px]">
          <rect x="0.5" y="0.5" width="11" height="11" rx="2" fill={swatchFill(value.rgba)} stroke="currentColor" strokeOpacity="0.3" />
        </svg>
      )}
      {visibleName(value.text)}
      {value.cut && <span className="ml-1 font-sans text-xs text-muted">(shortened)</span>}
    </td>
  );
}

/** "Show original text" under a reworded row. */
function Original({ text, cut }: { text: string; cut: boolean }) {
  return (
    <div className="mt-0.5 font-mono text-xs break-words text-muted">
      {visibleMessage(text)}{cut && <span className="ml-1 font-sans">(text shortened)</span>}
    </div>
  );
}

function ChangeRow({ row, handler, depth, label }: { row: Row; handler: EngineHandler; depth: number; label?: string }) {
  const [original, setOriginal] = useState(false);
  const r = row.record;
  const words = wording(handler, r);
  const op = r?.op ?? row.event?.op ?? "";
  const cut = r?.rowCut === true || r?.textCut === true;
  const indent = INDENT[Math.min(depth, INDENT.length - 1)];
  const where = label !== undefined && <span className="mr-2 font-mono text-muted">{visibleName(label)} ›</span>;
  if (!words) {
    return (
      <tr className={gutterOf(op).row}>
        <Marker op={op} />
        <td colSpan={3} className={`py-1 pr-3 font-mono break-words ${indent}`}>
          {/* The original text names its object already. */}
          {visibleMessage(row.text)}
          {cut && <span className="ml-1 font-sans text-xs text-muted">(text shortened)</span>}
        </td>
      </tr>
    );
  }
  return (
    <tr className={gutterOf(op).row}>
      <Marker op={op} />
      <td className={`py-1 pr-3 align-top break-words ${indent}`}>
        {where}<span className="font-mono">{visibleName(words.title)}</span>
        <button type="button" aria-expanded={original} onClick={() => setOriginal(!original)} className={`ml-2 text-xs ${linkButton}`}>
          {original ? "Hide original" : "Original"}
        </button>
        {original && <Original text={row.text} cut={cut} />}
      </td>
      <Value value={words.before} side="before" />
      <Value value={words.after} side="after" />
    </tr>
  );
}

const kindWord = (kind: string) => kind.replace(/_/g, " ");

/** One row standing for alike rows on several objects; it opens to every original row. */
function FoldRow({ fold, handler, depth }: { fold: Fold; handler: EngineHandler; depth: number }) {
  const [open, setOpen] = useState(false);
  const sample = fold.rows[0]!.record!;
  const words = wording(handler, sample);
  const title = words?.title ?? `${kindWord(sample.kind)} ${opMarker(sample.op).word}`;
  return (
    <>
      <tr className={gutterOf(sample.op).row}>
        <Marker op={sample.op} />
        <td className={`py-1 pr-3 align-top ${INDENT[Math.min(depth, INDENT.length - 1)]}`}>
          <span className="font-mono">{visibleName(title)}</span>{" "}
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`text-xs ${linkButton}`}>
            {open ? "Hide" : "on"} {plural(fold.rows.length, "object")}
          </button>
        </td>
        {words ? <><Value value={words.before} side="before" /><Value value={words.after} side="after" /></> : <td colSpan={2} />}
      </tr>
      {open && fold.rows.map((r, i) => (
        <tr key={r.index} className="bg-canvas">
          <td />
          <td colSpan={3} className={`py-0.5 pr-3 font-mono text-xs break-words ${INDENT[Math.min(depth + 1, INDENT.length - 1)]}`}>
            <span className="text-muted">{fold.where[i]!.map(visibleName).join(" › ")}: </span>{visibleMessage(r.text)}
          </td>
        </tr>
      ))}
    </>
  );
}

/** Editor-only changes: collapsed, counted, never hidden. */
function EditorOnly({ rows, handler }: { rows: Row[]; handler: EngineHandler }) {
  return (
    <details className="border-t border-line px-4 py-1.5 text-xs text-muted">
      <summary className="cursor-pointer select-none">{plural(rows.length, "editor-only change")} (editor state, not game data)</summary>
      <table className="mt-1 w-full border-collapse text-[13px]">
        <tbody>{rows.map(r => <ChangeRow key={r.index} row={r} handler={handler} depth={0} />)}</tbody>
      </table>
    </details>
  );
}

