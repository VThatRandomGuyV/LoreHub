/**
 * What a semantic report says about one file (design
 * docs/design/semantic-diff-integration.md, sections 9.2 and 9.3). Every string comes from the
 * repository: text nodes only, with invisible characters made visible.
 */
import { useId, useMemo, useState, type ReactNode } from "react";
import type { ReportFile, SemanticEvent } from "@lorehub/api-types";
import {
  eventCountsNotice, fileSignals, graphsNotSent, groupEvents, groupWarnings, incompleteText, INITIAL_EVENTS, listedText, notStoredLines, opMarker, outcome, plural, PREVIEW_EVENTS,
  sentence, type Outcome, type Tone,
} from "../lib/report.ts";
import { SUPPORT, supportOf } from "../lib/support.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";
import { Explained } from "./Explained.tsx";

const linkButton = "rounded text-link hover:underline";

/** A list that shows its first items, and the rest on request. */
export function CappedList<T>({ items, noun, render, className, initial = INITIAL_EVENTS }: {
  items: T[]; noun: string; render: (item: T) => ReactNode; className?: string; initial?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, initial);
  return (
    <>
      <ul className={className}>{shown.map((item, i) => <li key={i}>{render(item)}</li>)}</ul>
      {shown.length < items.length && (
        <p className="mt-1">
          Showing {shown.length} of {plural(items.length, noun)}.{" "}
          <button type="button" onClick={() => setAll(true)} className={linkButton}>Show all</button>
        </p>
      )}
    </>
  );
}

/** Badge styles per outcome tone; the text always says it too. */
const TONES: Record<Tone, string> = {
  changes: "border-link/30 bg-canvas text-link",
  none: "border-line bg-canvas text-muted",
  partial: "border-chg/30 bg-chg-soft text-chg",
  "not-compared": "border-line bg-canvas text-muted",
  failed: "border-del/30 bg-del-bg text-del",
  neutral: "border-line bg-canvas text-muted",
};

export function OutcomeLabel({ value }: { value: Outcome }) {
  return <span data-tone={value.tone} className={`inline-block rounded-xl border px-2 py-px font-sans text-xs font-medium break-words ${TONES[value.tone]}`}>{visibleName(value.text)}</span>;
}

/**
 * Row and gutter colours per marker, like GitHub's diff: added green, removed red, anything else
 * neutral (PR #62: no yellow per row). The marker and a screen-reader word carry the meaning.
 */
export const ROWS: Record<string, { row: string; gutter: string }> = {
  "+": { row: "bg-add-soft", gutter: "bg-add-num text-fg" },
  "−": { row: "bg-del-soft", gutter: "bg-del-num text-fg" },
};

export function EventRow({ event }: { event: SemanticEvent }) {
  const { marker, word } = opMarker(event.op);
  const tone = ROWS[marker] ?? { row: "bg-canvas", gutter: "bg-subtle text-muted" };
  return (
    <li className={`flex ${tone.row}`}>
      <span aria-hidden="true" className={`w-10 shrink-0 py-1 text-center font-mono select-none ${tone.gutter}`}>{marker}</span>
      <span className="sr-only">{visibleName(word)}: </span>
      <span className="min-w-0 px-3 py-1 font-mono break-words">{visibleName(event.text)}</span>
    </li>
  );
}

/** Whether the report has anything to show for this file beyond its outcome. */
export const hasDetails = (file: ReportFile): boolean => {
  const s = file.semantic;
  // A failed file's result holds one fixed message, and the outcome already says it.
  // An unsupported file's result only repeats its outcome.
  return s !== null && file.processing !== "error" && file.processing !== "unsupported"
    && (s.eventCount > 0 || s.warnings.length > 0 || s.summary.length > 0 || fileSignals(file).completeness?.state === "incomplete");
};

/**
 * The changes of one matched entry, like a diff: a header row per group, one row per change
 * (the first few, the rest on request), then, quietly, that some are not supported, with the
 * reasons on request.
 */
export function FileChanges({ file, label }: { file: ReportFile; label: string }) {
  const s = file.semantic!;
  const [all, setAll] = useState(false);
  const panel = useId();
  const shown = all ? s.events.length : Math.min(PREVIEW_EVENTS, s.events.length);
  const groups = useMemo(() => groupEvents(s, shown), [s, shown]);
  const graphsLeftOut = useMemo(() => graphsNotSent(s), [s]);
  return (
    <div id={panel} className="text-[13px]">
      {s.events.length === 0 && s.summary.length > 0 && (
        <div className="px-4 py-2">
          <CappedList items={s.summary} noun="line" className="break-words" render={visibleMessage} />
        </div>
      )}
      {groups.map(g => (
        <section key={g.key} aria-label={visibleName(g.title)}>
          <h4 className="border-b border-line/60 bg-hunk/70 px-4 py-1 font-mono text-xs text-muted" title={g.graphId === null ? undefined : `Graph id ${visibleName(g.graphId)}`}>
            {visibleName(g.title)} <span className="text-muted/70">· {g.events.length}</span>
          </h4>
          <ul>{g.events.map((e, i) => <EventRow key={i} event={e} />)}</ul>
        </section>
      ))}
      {s.events.length > PREVIEW_EVENTS && (
        <button
          type="button" aria-expanded={all} aria-controls={panel} onClick={() => setAll(!all)}
          className="block w-full border-t border-line bg-subtle py-1.5 text-center text-xs font-medium text-link hover:bg-hunk"
        >
          {all ? "Show fewer changes" : `Show all ${plural(s.events.length, "change")}`}<span className="sr-only"> of {label}</span>
        </button>
      )}
      <ListedNotice file={file} label={label} graphsLeftOut={graphsLeftOut} />
      <Notes file={file} label={label} />
    </div>
  );
}

/** That the change list is not the whole of it: how many are listed, and on request which are not. Nothing when it is complete. */
export function ListedNotice({ file, label, graphsLeftOut }: { file: ReportFile; label: string; graphsLeftOut: number }) {
  const s = file.semantic!;
  const listed = listedText(s);
  if (listed === null) return null;
  const notStored = notStoredLines(s);
  return (
    <Explained
      about={label} className="border-t border-line px-4 py-2"
      details={(
        <div className="text-xs text-muted">
          <p>
            {eventCountsNotice(s)}
            {graphsLeftOut > 0 && <> {plural(graphsLeftOut, "more graph has", "more graphs have")} changes that are not shown here.</>}
          </p>
          {notStored.length > 0 && <ul className="mt-1 list-disc pl-5">{notStored.map(line => <li key={line} className="break-words">{visibleName(line)}</li>)}</ul>}
        </div>
      )}
    >
      <span className="text-chg">{listed}</span>
    </Explained>
  );
}

/**
 * The end of a file's changes: one plain line when some are not supported and, only on request, why:
 * the typed reasons, the reader's notes grouped by message, then every note as written, and which
 * reader read the file. Nothing when there is nothing to tell; Raw (`raw`) always names the reader.
 * `extra`: the reader's summary lines after its change lines, kept with the notes.
 */
export function Notes({ file, label, extra = [], raw = false }: { file: ReportFile; label: string; extra?: string[]; raw?: boolean }) {
  const s = file.semantic!;
  const grouped = useMemo(() => groupWarnings(s.warnings), [s.warnings]);
  const reader = [s.assetClass, file.handler === null ? null : `read by ${file.handler}`].filter(x => x !== null).map(visibleName).join(" · ");
  const signals = fileSignals(file);
  const detail = outcome(file).detail;
  // Its own "No changes" only repeats the outcome, which also says that the bytes differ.
  const lines = s.eventCount === 0 && s.identical === false && detail !== undefined ? extra.filter(x => !/^No (semantic )?changes\b/.test(x)) : extra;
  const reasons = [
    ...(signals.completeness?.state === "incomplete" ? [sentence(incompleteText(signals.completeness))] : []),
    ...(signals.generic ? ["LoreHub's comparison of this type of asset is not verified yet. Nothing is known to be missing."] : []),
    ...(detail !== undefined ? [detail] : []),
  ];
  if (reasons.length + lines.length + s.warnings.length === 0) return raw && reader !== "" ? <p className="border-t border-line px-4 py-1.5 text-xs text-muted">{reader}</p> : null;
  const support = supportOf(file);
  // A list that is cut has its own notice above, with the numbers.
  const line = support === null || (support === "cut" && listedText(s) !== null) ? null : SUPPORT[support].line;
  return (
    <Explained
      about={label} className="border-t border-line px-4 py-1.5 text-xs text-muted"
      details={(
        <>
          <ul className="space-y-0.5 pl-4 text-fg">
            {reasons.map(line => <li key={line} className="break-words">{line}</li>)}
            {lines.map((line, i) => <li key={`x${i}`} className="break-words">{visibleMessage(line)}</li>)}
            {grouped.map((g, i) => (
              <li key={`w${i}`} className="break-words">
                {visibleMessage(g.message)}
                {g.sides.length > 0 && <span className="text-muted"> · {plural(g.objects, "object")}, {g.sides.join(" and ")}</span>}
              </li>
            ))}
          </ul>
          {grouped.some(g => g.sides.length > 0) && (
            <details className="mt-2 pl-4">
              <summary className="cursor-pointer">Every note as written</summary>
              <CappedList items={s.warnings} noun="note" className="mt-1 list-disc pl-5 font-mono text-[11px] break-words text-fg" render={visibleMessage} />
            </details>
          )}
          {reader !== "" && <p className="mt-2 pl-4">{reader}</p>}
        </>
      )}
    >
      {line !== null && <><span aria-hidden="true" className="mr-1.5 inline-block h-2 w-2 rounded-full bg-chg/60" />{line}</>}
    </Explained>
  );
}
