/**
 * What a semantic report says about one file (design
 * docs/design/semantic-diff-integration.md, sections 9.2 and 9.3). Every string comes from the
 * repository: text nodes only, with invisible characters made visible.
 */
import { useId, useMemo, useState, type ReactNode } from "react";
import type { ReportFile, SemanticEvent } from "@lorehub/api-types";
import { graphsNotSent, groupEvents, groupWarnings, INITIAL_EVENTS, opMarker, outcome, plural, PREVIEW_EVENTS, type Outcome, type Tone } from "../lib/report.ts";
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

/** Marker colours; the marker itself and a screen-reader word carry the meaning. */
const MARKER_TONES: Record<string, string> = {
  "+": "bg-green-100 text-green-800",
  "−": "bg-red-100 text-red-800",
  "~": "bg-amber-100 text-amber-900",
  "→": "bg-purple-100 text-purple-800",
};

function EventLine({ event }: { event: SemanticEvent }) {
  const { marker, word } = opMarker(event.op);
  return (
    <span className="flex items-start gap-2">
      <span aria-hidden="true" className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[11px] leading-none ${MARKER_TONES[marker] ?? "bg-neutral-100 text-neutral-600"}`}>{marker}</span>
      <span className="sr-only">{visibleName(word)}: </span>
      <span className="min-w-0 break-words text-neutral-900">{visibleName(event.text)}</span>
    </span>
  );
}

const Events = ({ events }: { events: SemanticEvent[] }) => <ul className="space-y-1">{events.map((e, i) => <li key={i}><EventLine event={e} /></li>)}</ul>;

const Heading = ({ children, title }: { children: ReactNode; title?: string }) => (
  <h4 className="mb-1 text-xs font-semibold text-neutral-600" title={title}>{children}</h4>
);

/**
 * What the report says about one matched entry: its outcome, then its changes in groups (the
 * first few, the rest on request), then, quietly, what could not be read. Warnings stay on the
 * page without opening anything, but below the changes and grouped by message.
 */
export function FileSummary({ file, label }: { file: ReportFile; label: string }) {
  const s = file.semantic;
  // A failed file's result holds one fixed message, and the outcome already says it.
  const detailed = s !== null && file.processing !== "error" && (s.eventCount > 0 || s.warnings.length > 0 || s.summary.length > 0);
  return (
    <div className="mt-1.5 font-sans text-sm">
      <OutcomeLabel value={outcome(file)} />
      {detailed && <SemanticDetails file={file} label={label} />}
    </div>
  );
}

/** The changes of one file in groups, and its warnings. */
function SemanticDetails({ file, label }: { file: ReportFile; label: string }) {
  const s = file.semantic!;
  const [all, setAll] = useState(false);
  const panel = useId();
  const shown = all ? s.events.length : Math.min(PREVIEW_EVENTS, s.events.length);
  const groups = useMemo(() => groupEvents(s, shown), [s, shown]);
  const graphsLeftOut = useMemo(() => graphsNotSent(s), [s]);
  return (
    <div id={panel} className="mt-2 space-y-3 rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2.5">
      {s.events.length === 0 && s.summary.length > 0 && (
        <div>
          <Heading>Summary</Heading>
          <CappedList items={s.summary} noun="line" className="break-words" render={visibleMessage} />
        </div>
      )}
      {groups.map(g => (
        <section key={g.key} aria-label={visibleName(g.title)}>
          <Heading title={g.graphId === null ? undefined : `Graph id ${visibleName(g.graphId)}`}>
            {visibleName(g.title)} <span className="font-normal text-neutral-400">{g.events.length}</span>
          </Heading>
          <Events events={g.events} />
        </section>
      ))}
      {s.events.length > PREVIEW_EVENTS && (
        <button type="button" aria-expanded={all} aria-controls={panel} onClick={() => setAll(!all)} className={`${linkButton} text-xs`}>
          {all ? "Show fewer changes" : `Show all ${plural(s.events.length, "change")}`}<span className="sr-only"> of {label}</span>
        </button>
      )}
      {s.eventsShown < s.eventCount && (
        <p className="text-amber-950">
          The page received {s.eventsShown} of {s.eventCount} events; the stored report has {s.eventCount}.
          {graphsLeftOut > 0 && <> {plural(graphsLeftOut, "more graph has", "more graphs have")} changes that are not shown here.</>}
        </p>
      )}
      <Notes file={file} />
    </div>
  );
}

/** What could not be read, and which reader read the file: one quiet line, details on request. */
function Notes({ file }: { file: ReportFile }) {
  const s = file.semantic!;
  const grouped = useMemo(() => groupWarnings(s.warnings), [s.warnings]);
  const reader = <>{s.assetClass !== null && <>{visibleName(s.assetClass)}</>}{s.assetClass !== null && file.handler !== null && " · "}{file.handler !== null && <>read by {visibleName(file.handler)}</>}</>;
  if (s.warnings.length === 0) return <p className="text-xs text-neutral-500">{reader}</p>;
  return (
    <details className="text-xs text-neutral-600">
      <summary className="cursor-pointer select-none">
        <span aria-hidden="true" className="mr-1.5 inline-block h-2 w-2 rounded-full bg-amber-400" />
        {file.semantic!.status === "partial" ? "Parts of this asset could not be read, so changes there may be missing" : "The reader left notes about this file"}
        {" "}<span className="text-neutral-400">({plural(s.warnings.length, "note")} · {reader})</span>
      </summary>
      <ul className="mt-2 space-y-0.5 pl-4">
        {grouped.map((g, i) => (
          <li key={i} className="break-words text-amber-950">
            {visibleMessage(g.message)}
            {g.sides.length > 0 && <span className="text-neutral-500"> · {plural(g.objects, "object")}, {g.sides.join(" and ")}</span>}
          </li>
        ))}
      </ul>
      <details className="mt-2 pl-4">
        <summary className="cursor-pointer text-neutral-500">Every note</summary>
        <CappedList items={s.warnings} noun="note" className="mt-1 list-disc pl-5 font-mono text-[11px] break-words text-neutral-700" render={visibleMessage} />
      </details>
    </details>
  );
}
