/**
 * What a semantic report says about one file (design
 * docs/design/semantic-diff-integration.md, sections 9.2 and 9.3). Every string comes from the
 * repository: text nodes only, with invisible characters made visible.
 */
import { useId, useMemo, useState, type ReactNode } from "react";
import type { ReportFile, SemanticEvent } from "@lorehub/api-types";
import { graphsNotSent, groupEvents, INITIAL_EVENTS, opMarker, outcome, plural, PREVIEW_EVENTS, type Outcome, type Tone } from "../lib/report.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";

const linkButton = "rounded text-blue-700 hover:underline";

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

const TONES: Record<Tone, string> = {
  changes: "bg-blue-100 text-blue-900",
  none: "bg-neutral-100 text-neutral-700",
  partial: "bg-amber-100 text-amber-950",
  "not-compared": "bg-amber-50 text-amber-950",
  failed: "bg-red-100 text-red-900",
  neutral: "bg-neutral-100 text-neutral-700",
};

export function OutcomeLabel({ value }: { value: Outcome }) {
  return <span data-tone={value.tone} className={`inline-block rounded px-1.5 py-0.5 font-sans text-xs break-words ${TONES[value.tone]}`}>{visibleName(value.text)}</span>;
}

function EventLine({ event }: { event: SemanticEvent }) {
  const { marker, word } = opMarker(event.op);
  return (
    <span className="flex gap-2">
      <span aria-hidden="true" className="w-3 shrink-0 text-center font-mono text-neutral-500">{marker}</span>
      <span className="sr-only">{visibleName(word)}: </span>
      <span className="min-w-0 break-words">{visibleName(event.text)}</span>
    </span>
  );
}

const Events = ({ events }: { events: SemanticEvent[] }) => <ul className="space-y-0.5">{events.map((e, i) => <li key={i}><EventLine event={e} /></li>)}</ul>;

const Heading = ({ children, title }: { children: ReactNode; title?: string }) => <h4 className="text-xs font-semibold text-neutral-600" title={title}>{children}</h4>;

/**
 * The summary of one matched entry: its outcome, the first few changes and warnings, and a
 * button for the rest. Nothing else is rendered before it is opened.
 */
export function FileSummary({ file, label }: { file: ReportFile; label: string }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const s = file.semantic;
  // A failed file's result holds one fixed message, and the outcome already says it.
  const detailed = s !== null && file.processing !== "error" && (s.eventCount > 0 || s.warnings.length > 0 || s.summary.length > 0);
  return (
    <div className="mt-1 font-sans text-sm">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <OutcomeLabel value={outcome(file)} />
        {detailed && (
          <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)} className={`${linkButton} text-xs`}>
            {open ? "Hide details" : "Show details"}{" "}<span className="sr-only">of {label}</span>
          </button>
        )}
      </div>
      <div id={panel}>{detailed && (open ? <SemanticDetails file={file} /> : <Preview file={file} />)}</div>
    </div>
  );
}

function Preview({ file }: { file: ReportFile }) {
  const s = file.semantic!;
  const warnings = s.warnings.slice(0, PREVIEW_EVENTS);
  const events = s.events.slice(0, PREVIEW_EVENTS);
  return (
    <div className="mt-1">
      {warnings.length > 0 && <ul className="list-disc pl-5 text-xs text-amber-950">{warnings.map((w, i) => <li key={i} className="break-words">{visibleMessage(w)}</li>)}</ul>}
      {warnings.length < s.warnings.length && <p className="pl-5 text-xs text-amber-950">and {plural(s.warnings.length - warnings.length, "more warning")}</p>}
      {events.length > 0 && <Events events={events} />}
      {events.length > 0 && events.length < s.eventCount && <p className="mt-0.5 pl-5 text-xs text-neutral-500">and {plural(s.eventCount - events.length, "more change")}</p>}
    </div>
  );
}

/** The details of one file: its warnings, and its events in groups. */
function SemanticDetails({ file }: { file: ReportFile }) {
  const s = file.semantic!;
  const [all, setAll] = useState(false);
  const shown = all ? s.events.length : Math.min(INITIAL_EVENTS, s.events.length);
  const groups = useMemo(() => groupEvents(s, shown), [s, shown]);
  const graphsLeftOut = useMemo(() => graphsNotSent(s), [s]);
  return (
    <div className="mt-2 border-l-2 border-neutral-200 pl-3">
      <p className="text-xs text-neutral-500">
        {s.assetClass !== null && <>Asset class {visibleName(s.assetClass)}. </>}
        {file.handler !== null && <>Read by {visibleName(file.handler)}.</>}
      </p>
      {s.warnings.length > 0 && (
        <div className="mt-2">
          <Heading>Warnings</Heading>
          <CappedList items={s.warnings} noun="warning" className="list-disc pl-5 break-words text-amber-950" render={visibleMessage} />
        </div>
      )}
      {s.events.length === 0 && s.summary.length > 0 && (
        <div className="mt-2">
          <Heading>Summary</Heading>
          <CappedList items={s.summary} noun="line" className="break-words" render={visibleMessage} />
        </div>
      )}
      {groups.map(g => (
        <section key={g.key} aria-label={visibleName(g.title)} className="mt-2">
          <Heading title={g.graphId === null ? undefined : `Graph id ${visibleName(g.graphId)}`}>
            {visibleName(g.title)} <span className="font-normal">({g.events.length})</span>
          </Heading>
          <Events events={g.events} />
        </section>
      ))}
      {shown < s.events.length && (
        <p className="mt-2">
          Showing {shown} of {s.events.length}.{" "}
          <button type="button" onClick={() => setAll(true)} className={linkButton}>Show all</button>
        </p>
      )}
      {s.eventsShown < s.eventCount && (
        <p className="mt-2 text-amber-950">
          The page received {s.eventsShown} of {s.eventCount} events; the stored report has {s.eventCount}.
          {graphsLeftOut > 0 && <> {plural(graphsLeftOut, "more graph has", "more graphs have")} changes that are not shown here.</>}
        </p>
      )}
    </div>
  );
}
