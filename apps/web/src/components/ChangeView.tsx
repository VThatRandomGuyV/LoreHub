/**
 * The change view of one engine-format file (G1.5 PR 3; docs/design/replay-findings-bulk-plan.md,
 * section 7.3), in two modes (PR #62):
 *
 * - **Readable** (default): a unified diff, as on GitHub. Each object gets one context line with
 *   its path; a property change is its previous value on a removed line above its new value on an
 *   added line; a row whose values can't be shown that way keeps its original text, on one line.
 * - **Raw**: every row as sent: its original text, its section with ids, and its record's stored
 *   values and flags. It is the evidence behind the readable lines, not the source text diff.
 *
 * Where each row goes is decided by lib/changeview.ts and how it is laid out by lib/unified.ts;
 * this file only draws it. Both modes draw the same plan, so "Show all" and the counts agree.
 */
import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import type { ReportFile } from "@lorehub/api-types";
import {
  buildFileView, editorOnlyLines, FLAT_WORDING, NEST_LEVELS, planOf, PREVIEW_LINES, previewOf, textCut, textRemark, withoutRecordNotice, type PlanLine, type Row,
} from "../lib/changeview.ts";
import { graphsNotSent, plural } from "../lib/report.ts";
import { showSpaces, visibleMessage, visibleName } from "../lib/text.ts";
import { foldText, nestText, rawValueLines, readableItems, recordFacts, sectionFacts, undecodedDetail, undecodedSizes, undecodedText, valueLines } from "../lib/unified.ts";
import type { Worded } from "../lib/changeview.ts";
import { Explained } from "./Explained.tsx";
import { ListedNotice, Notes } from "./SemanticDetails.tsx";
import { CategoryRow, ContextRow, DiffRegion, GapRow, NoteRow, PlainRow, TextRow, ValueRow } from "./UnifiedDiff.tsx";

/** Change lines drawn before "Show all". */
export const INITIAL_CHANGE_ROWS = PREVIEW_LINES;

export type ViewMode = "readable" | "raw";

const linkButton = "rounded font-sans text-xs text-link hover:underline";

/**
 * The change view of a file. Everything, Blueprint and Blackboard groups included, is drawn from
 * one plan (lib/changeview.ts planOf), so every row keeps its cut marker and editor-only rows stay
 * collapsed (F175). "Show all" is kept here, so switching modes keeps it.
 */
export function ChangeView({ file, label, mode = "readable" }: { file: ReportFile; label: string; mode?: ViewMode }) {
  const s = file.semantic!;
  // Readable groups its rows (decoded edits first, objects nested, level engine data collapsed); Raw
  // keeps the plain view, every row as sent in the sections' order.
  const view = useMemo(() => buildFileView(file, { groups: mode === "readable" }), [file, mode]);
  const lines = useMemo(() => planOf(view, s), [view, s]);
  const [all, setAll] = useState(false);
  const panel = useId();
  const preview = previewOf(lines);
  const shown = all ? lines : preview.lines;
  const graphsLeftOut = view.handler === "uasset-diff" ? graphsNotSent(s) : 0;
  const withoutRecord = view.mode === "flat" ? null : withoutRecordNotice(view);
  const region = `${mode === "raw" ? "Raw semantic rows" : "Semantic changes"} of ${label}`;
  return (
    <div id={panel} className="text-[13px]">
      {view.reason && <FlatNote text="These changes are listed as recorded, without grouping." why={FLAT_WORDING[view.reason]} label={label} />}
      {withoutRecord && <FlatNote text="Some of these changes could not be grouped." why={withoutRecord} label={label} />}
      {shown.length > 0 && (
        <DiffRegion label={region}>
          {mode === "raw" ? <RawLines lines={shown} /> : <ReadableLines lines={shown} all={lines} />}
        </DiffRegion>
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
      <ListedNotice file={file} label={label} graphsLeftOut={graphsLeftOut} />
      {view.editorOnly.length > 0 && <EditorOnly lines={editorOnlyLines(view)} mode={mode} label={label} />}
      <Notes file={file} label={label} extra={view.extraLines} raw={mode === "raw"} />
    </div>
  );
}

function FlatNote({ text, why, label }: { text: string; why: string; label: string }) {
  return <Explained about={label} className="border-b border-line bg-subtle px-4 py-1.5 text-xs text-muted" details={why}>{text}</Explained>;
}

// ---------------------------------------------------------------- Readable

function ReadableLines({ lines, all = lines }: { lines: PlanLine[]; all?: PlanLine[] }) {
  const items = useMemo(() => readableItems(lines, all), [lines, all]);
  return (
    <>
      {items.map(i => {
        switch (i.t) {
          case "category": return <CategoryRow key={i.key} text={i.text} count={i.count} {...(i.title !== undefined && { title: i.title })} />;
          case "context": return <ContextRow key={i.key} path={i.path} {...(i.id !== undefined && { id: i.id })} />;
          case "gap": return <GapRow key={i.key} />;
          case "line": return <ReadableLine key={i.key} line={i.line} {...(i.memberIds !== undefined && { memberIds: i.memberIds })} />;
        }
      })}
    </>
  );
}

function ReadableLine({ line, memberIds }: { line: Exclude<PlanLine, { t: "heading" }>; memberIds?: Array<string | null> }) {
  switch (line.t) {
    case "row":
    case "event":
      if (!line.words) return <TextRow op={line.row.record?.op ?? line.row.event?.op ?? ""} text={line.row.text} cut={line.cut} remark={textRemark(line.row)} />;
      return <WordedLines words={line.words} />;
    case "fold": return <ReadableFold line={line} />;
    case "nest": return <ReadableNest line={line} {...(memberIds !== undefined && { ids: memberIds })} />;
    case "undecoded": return <ReadableUndecoded line={line} />;
  }
}

/** Indentation per step of a nest's tree (fixed classes: Tailwind sees them whole). */
const TREE = ["pl-2", "pl-6", "pl-10", "pl-14", "pl-18", "pl-22", "pl-26", "pl-30", "pl-34"];

/**
 * A whole object added or removed, in its original wording, with what was added or removed inside
 * it; on request, each of those as a tree, by the part of its original wording that the tree does
 * not already say, with its id when another object of the file reads the same (`ids`, from
 * readableItems).
 */
function ReadableNest({ line, ids }: { line: Extract<PlanLine, { t: "nest" }>; ids?: Array<string | null> }) {
  const [open, setOpen] = useState(false);
  const op = line.row.record!.op;
  const trailing = (
    <span className="ml-2 font-sans text-xs text-muted">
      · {nestText(op, line.members)}{" "}
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={linkButton}>
        {open ? "Hide them" : "Show them"}
      </button>
    </span>
  );
  return (
    <>
      <TextRow op={op} text={line.row.text} cut={line.cut} trailing={trailing} />
      {open && line.members.map((m, i) => {
        const id = ids?.[i] ?? null;
        const trailing = id === null ? undefined : <span className="ml-2 font-sans text-[11px] text-muted" title="Another object in this file has the same name">id {visibleName(id)}</span>;
        return <TextRow key={m.row.index} op={m.row.record!.op} text={m.row.text} cut={m.cut} shown={m.shown} indent={TREE[Math.min(m.depth, NEST_LEVELS)]!} {...(trailing && { trailing })} />;
      })}
    </>
  );
}

/**
 * Changes whose data LoreHub can't read, as one note: a level's engine data by its count, an
 * object's own by what changed. On request, every one with its object or name, and its sizes.
 */
function ReadableUndecoded({ line }: { line: Extract<PlanLine, { t: "undecoded" }> }) {
  const [open, setOpen] = useState(false);
  const n = line.members.length;
  const toggle = (
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`ml-2 ${linkButton}`}>
      {open ? "Hide" : "Show"} {n === 1 ? "it" : "them"}
    </button>
  );
  return (
    <>
      <NoteRow text={line.depth === 0 ? `${plural(n, "change")} not supported` : undecodedText(line.members.map(m => m.words))} trailing={toggle} />
      {open && line.members.map(m => (
        <PlainRow key={m.row.index}>
          <span className="text-muted">{line.depth === 0 ? m.where.map(visibleName).join(" › ") : visibleName(m.words.label)}</span>: changed{undecodedSizes(m.words)}
          {m.cut && <span className="ml-1 font-sans text-xs text-muted">(text shortened)</span>}
        </PlainRow>
      ))}
    </>
  );
}

/** One change whose data LoreHub can't read: what changed, and on request that it can't be read and each side's size. */
function UndecodedLine({ words }: { words: Worded }) {
  const [open, setOpen] = useState(false);
  const toggle = <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`ml-2 ${linkButton}`}>{open ? "Hide details" : "Show details"}</button>;
  return (
    <>
      <NoteRow text={undecodedText([words])} trailing={toggle} />
      {open && <PlainRow><span className="font-sans text-xs text-muted">{undecodedDetail(words)}</span></PlainRow>}
    </>
  );
}

/** A worded change: its previous and new lines, or the note of data that can't be read. */
function WordedLines({ words }: { words: Worded }) {
  if (words.undecoded) return <UndecodedLine words={words} />;
  const values = valueLines(words);
  return <>{values.map(v => <ValueRow key={v.side} line={v} paired={values.length === 2} />)}</>;
}

/** Alike changes on several objects: the change once, then the objects it was made on, on request. */
function ReadableFold({ line }: { line: Extract<PlanLine, { t: "fold" }> }) {
  const [open, setOpen] = useState(false);
  const { fold, words, members } = line;
  const sample = fold.rows[0]!.record!;
  const toggle = (
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={linkButton}>
      {open ? "Hide the objects" : "Show the objects"}
    </button>
  );
  const objects = <span className="font-sans text-xs text-muted">on {plural(fold.rows.length, "object")}</span>;
  return (
    <>
      {words ? <WordedLines words={words} /> : <TextRow op={sample.op} text={foldText(sample)} cut={false} />}
      <PlainRow>{objects} {toggle}</PlainRow>
      {open && members.map(m => (
        <PlainRow key={m.row.index}>
          <span className="text-muted">{m.where.map(visibleName).join(" › ")}</span>
          {/* The same values on every object: only a whole-object row needs its own text. */}
          {!words && <>: {showSpaces(visibleMessage(m.row.text))}</>}
          {m.cut && <span className="ml-1 font-sans text-xs text-muted">(text shortened)</span>}
        </PlainRow>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- Raw

/** Indentation per section depth in the Raw view (fixed classes: Tailwind sees them whole). */
const INDENT = ["pl-2", "pl-5", "pl-8", "pl-11", "pl-14", "pl-17", "pl-20"];

function RawLines({ lines }: { lines: PlanLine[] }) {
  return (
    <>
      {lines.map(l => {
        switch (l.t) {
          case "heading":
            if (l.strong) return <CategoryRow key={l.key} text={l.text} count={l.count} {...(l.title !== undefined && { title: l.title })} />;
            return (
              <div key={l.key} className="border-y border-line-muted bg-hunk" data-line="context" title={l.title === undefined ? undefined : visibleName(l.title)}>
                <div className={`max-w-[100cqw] py-0.5 pr-2 break-words text-muted ${INDENT[Math.min(l.depth, INDENT.length - 1)]}`}>
                  {visibleName(l.text)} <span className="font-sans text-[11px]">· {l.count}</span>
                </div>
              </div>
            );
          case "row": return <RawRow key={l.key} row={l.row} cut={l.cut} />;
          case "event": return <RawRow key={l.key} row={l.row} cut={l.cut} />;
          case "fold": return <RawFold key={l.key} line={l} />;
          // Raw draws the plain view, which has neither; every row as sent all the same.
          case "nest": return <Fragment key={l.key}>{[l.row, ...l.members.map(m => m.row)].map(r => <RawRow key={r.index} row={r} cut={textCut(r)} />)}</Fragment>;
          case "undecoded": return <Fragment key={l.key}>{l.members.map(m => <RawRow key={m.row.index} row={m.row} cut={m.cut} />)}</Fragment>;
        }
      })}
    </>
  );
}

/**
 * A row as stored. With values: a previous and a new line under the exact field path, each value's
 * text as sent (owner walkthrough, December 20: no arrows in Raw either), then the record's facts
 * with the section's ids. Without values: the original text, then the facts.
 */
function RawRow({ row, cut }: { row: Row; cut: boolean }) {
  const r = row.record;
  const facts: ReactNode = (
    <div className="font-sans text-[11px] leading-4 text-muted">
      {r ? <>{r.section.length > 0 && <div className="break-words">{visibleName(sectionFacts(r))}</div>}<div className="break-words">{recordFacts(r).map(visibleName).join(" · ")}</div></> : "No change record was sent for this row."}
      {row.event && row.event.graph !== null && <div className="break-words">graph: {visibleName(row.event.graph.name)} (id {visibleName(row.event.graph.id)})</div>}
    </div>
  );
  const values = r ? rawValueLines(r) : [];
  if (values.length > 0) {
    return (
      <>
        {values.map(v => <ValueRow key={v.side} line={v} paired={values.length === 2} />)}
        <PlainRow>{cut && <div className="font-sans text-[11px] text-muted">The row's text was shortened.</div>}{facts}</PlainRow>
      </>
    );
  }
  return <TextRow op={r?.op ?? row.event?.op ?? ""} text={row.text} cut={cut} remark={textRemark(row)} below={facts} />;
}

/** A fold in the Raw view: every row it stands for, as sent. */
function RawFold({ line }: { line: Extract<PlanLine, { t: "fold" }> }) {
  return (
    <>
      <PlainRow><span className="font-sans text-xs text-muted">{plural(line.fold.rows.length, "alike change")} on different objects, shown together in Readable:</span></PlainRow>
      {line.members.map(m => <RawRow key={m.row.index} row={m.row} cut={m.cut} />)}
    </>
  );
}

// ---------------------------------------------------------------- editor-only rows

/** Editor-only changes (flagged by the handler only): collapsed, counted, never hidden. */
function EditorOnly({ lines, mode, label }: { lines: PlanLine[]; mode: ViewMode; label: string }) {
  return (
    <details className="border-t border-line text-xs text-muted">
      <summary className="cursor-pointer px-4 py-1.5 select-none">{plural(lines.length, "editor-only change")}, not part of the game</summary>
      <DiffRegion label={`Editor-only changes of ${label}`}>
        {mode === "raw" ? <RawLines lines={lines} /> : <ReadableLines lines={lines} />}
      </DiffRegion>
    </details>
  );
}
