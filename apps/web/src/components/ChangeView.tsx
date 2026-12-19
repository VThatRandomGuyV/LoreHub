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
import {
  buildFileView, editorOnlyLines, FLAT_WORDING, planOf, PREVIEW_LINES, previewOf, withoutRecordNotice,
  type EngineHandler, type PlanLine, type Worded,
} from "../lib/changeview.ts";
import { eventCountsNotice, graphsNotSent, opMarker, plural } from "../lib/report.ts";
import { showSpaces, visibleMessage, visibleName } from "../lib/text.ts";
import { swatchFill, type ShownValue } from "../lib/valueformat.ts";
import { Notes, ROWS } from "./SemanticDetails.tsx";

/** Change lines drawn before "Show all". */
export const INITIAL_CHANGE_ROWS = PREVIEW_LINES;

const linkButton = "rounded text-link hover:underline";
const gutterOf = (op: string) => ROWS[opMarker(op).marker] ?? { row: "bg-canvas", gutter: "bg-subtle text-muted" };

/**
 * The change view of a file. Everything, Blueprint and Blackboard groups included, is drawn from
 * one plan (lib/changeview.ts planOf), so every row keeps its cut marker and editor-only rows stay
 * collapsed (F175).
 */
export function ChangeView({ file, label }: { file: ReportFile; label: string }) {
  const s = file.semantic!;
  const view = useMemo(() => buildFileView(file), [file]);
  const lines = useMemo(() => planOf(view, s), [view, s]);
  const [all, setAll] = useState(false);
  const panel = useId();
  const preview = previewOf(lines);
  const shown = all ? lines : preview.lines;
  const notice = eventCountsNotice(s);
  const graphsLeftOut = view.handler === "uasset-diff" ? graphsNotSent(s) : 0;
  const withoutRecord = view.mode === "flat" ? null : withoutRecordNotice(view);
  return (
    <div id={panel} className="text-[13px]">
      {view.reason && <FlatNote text={FLAT_WORDING[view.reason]} />}
      {withoutRecord && <FlatNote text={withoutRecord} />}
      {shown.length > 0 && (
        <table className="w-full border-collapse">
          <thead className="sr-only"><tr><th>Change</th><th>What</th><th>Before</th><th>After</th></tr></thead>
          <tbody>{shown.map(l => <LineRow key={l.key} line={l} />)}</tbody>
        </table>
      )}
      {preview.hidden > 0 && (
        <button
          type="button" aria-expanded={all} aria-controls={panel} onClick={() => setAll(!all)}
          className="block w-full border-t border-line bg-subtle py-1.5 text-center text-xs font-medium text-link hover:bg-hunk"
        >
          {all ? "Show fewer changes" : `Show all ${plural(preview.total, "change")} (${preview.hidden.toLocaleString("en-US")} not shown yet)`}
          <span className="sr-only"> of {label}</span>
        </button>
      )}
      {notice !== null && (
        <p className="border-t border-line px-4 py-2 text-chg">
          {notice}
          {graphsLeftOut > 0 && <> {plural(graphsLeftOut, "more graph has", "more graphs have")} changes that are not shown here.</>}
        </p>
      )}
      {view.editorOnly.length > 0 && <EditorOnly lines={editorOnlyLines(view)} />}
      <Notes file={file} extra={view.extraLines} />
    </div>
  );
}

function FlatNote({ text }: { text: string }) {
  return <p className="border-b border-line bg-subtle px-4 py-1.5 text-xs text-muted">{text}</p>;
}

const Shortened = ({ cut }: { cut: boolean }) => (cut ? <span className="ml-1 font-sans text-xs text-muted">(text shortened)</span> : null);

function LineRow({ line }: { line: PlanLine }) {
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
    case "row": return <ChangeRow line={line} />;
    case "event": return <EventLine line={line} />;
    case "fold": return <FoldRow line={line} />;
  }
}

/** A Blueprint or Blackboard event, as the existing list draws it, with its cut marker. */
function EventLine({ line }: { line: Extract<PlanLine, { t: "event" }> }) {
  const op = line.row.event!.op;
  return (
    <tr className={gutterOf(op).row}>
      <Marker op={op} />
      <td colSpan={3} className="py-1 pr-3 pl-3 font-mono break-words">{visibleName(line.row.text)}<Shortened cut={line.cut} /></td>
    </tr>
  );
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
      {showSpaces(visibleName(value.text))}
      {value.cut && <span className="ml-1 font-sans text-xs text-muted">(shortened)</span>}
    </td>
  );
}

/** "Show original text" under a reworded row. */
function Original({ text, cut }: { text: string; cut: boolean }) {
  return (
    <div className="mt-0.5 font-mono text-xs break-words text-muted">
      {showSpaces(visibleMessage(text))}{cut && <span className="ml-1 font-sans">(text shortened)</span>}
    </div>
  );
}

function ChangeRow({ line }: { line: Extract<PlanLine, { t: "row" }> }) {
  const [original, setOriginal] = useState(false);
  const { row, words, cut, depth, label } = line;
  const op = row.record?.op ?? row.event?.op ?? "";
  const indent = INDENT[Math.min(depth, INDENT.length - 1)];
  const where = label !== undefined && <span className="mr-2 font-mono text-muted">{visibleName(label)} ›</span>;
  if (!words) {
    return (
      <tr className={gutterOf(op).row}>
        <Marker op={op} />
        <td colSpan={3} className={`py-1 pr-3 font-mono break-words ${indent}`}>
          {/* The original text names its object already. */}
          {showSpaces(visibleMessage(row.text))}<Shortened cut={cut} />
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
      <Values words={words} />
    </tr>
  );
}

const Values = ({ words }: { words: Worded }) => <><Value value={words.before} side="before" /><Value value={words.after} side="after" /></>;

const kindWord = (kind: string) => kind.replace(/_/g, " ");

/** One row standing for alike rows on several objects; it opens to every original row. */
function FoldRow({ line }: { line: Extract<PlanLine, { t: "fold" }> }) {
  const [open, setOpen] = useState(false);
  const { fold, words, depth, members } = line;
  const sample = fold.rows[0]!.record!;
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
        {words ? <Values words={words} /> : <td colSpan={2} />}
      </tr>
      {open && members.map(m => (
        <tr key={m.row.index} className="bg-canvas">
          <td />
          <td colSpan={3} className={`py-0.5 pr-3 font-mono text-xs break-words ${INDENT[Math.min(depth + 1, INDENT.length - 1)]}`}>
            <span className="text-muted">{m.where.map(visibleName).join(" › ")}: </span>{showSpaces(visibleMessage(m.row.text))}<Shortened cut={m.cut} />
          </td>
        </tr>
      ))}
    </>
  );
}

/** Editor-only changes (flagged by the handler only): collapsed, counted, never hidden. */
function EditorOnly({ lines }: { lines: PlanLine[] }) {
  return (
    <details className="border-t border-line px-4 py-1.5 text-xs text-muted">
      <summary className="cursor-pointer select-none">{plural(lines.length, "editor-only change")} (marked by the reader as editor state, not game data)</summary>
      <table className="mt-1 w-full border-collapse text-[13px]">
        <tbody>{lines.map(l => <LineRow key={l.key} line={l} />)}</tbody>
      </table>
    </details>
  );
}
