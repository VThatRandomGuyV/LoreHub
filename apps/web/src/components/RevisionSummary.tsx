/**
 * The revision summary (UI improvement 1): what changed, first, above the report's diagnostics
 * and the changed files. What goes in it is decided by lib/summary.ts; this file only draws it.
 *
 * Every entry is a link to its file box (`#change-i`); following it opens the box (and the
 * generated group when needed), scrolls to it and moves the focus there. Repository text is drawn
 * as text nodes with invisible characters made visible.
 */
import type { MouseEvent, ReactNode } from "react";
import { Label } from "@primer/react";
import { GAP_WORDING, type FileRef, type Highlight, type Listed, type RevisionSummary } from "../lib/summary.ts";
import { opMarker, plural } from "../lib/report.ts";
import { showSpaces, visibleMessage, visibleName } from "../lib/text.ts";
import { swatchFill, type ShownValue } from "../lib/valueformat.ts";
import { ROWS } from "./SemanticDetails.tsx";

export type SummaryReportState = "loading" | "available" | "missing" | "invalid" | "error";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || path;

function FileLink({ file, onOpen, full = false, children }: { file: FileRef; onOpen: (index: number) => void; full?: boolean; children?: ReactNode }) {
  // A path is drawn in the code font; any other link text in the page's font.
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen(file.index);
  };
  return (
    <a href={`#${file.id}`} onClick={click} title={visibleName(file.path)} className={`${children === undefined ? "font-mono break-all" : ""} text-link hover:underline`}>
      {children ?? visibleName(full ? file.path : baseName(file.path))}
    </a>
  );
}

/** A list of file names; a name that two entries share is shown with its whole path. */
function Names({ list, onOpen, label, moves = false }: { list: Listed; onOpen: (index: number) => void; label: string; moves?: boolean }) {
  if (list.total === 0) return null;
  const count = new Map<string, number>();
  for (const f of list.items) count.set(baseName(f.path), (count.get(baseName(f.path)) ?? 0) + 1);
  return (
    <div className="flex flex-wrap gap-x-2 gap-y-0.5">
      <dt className="shrink-0 text-muted">{label} <span className="text-muted/80">({list.total.toLocaleString("en-US")})</span></dt>
      <dd className="min-w-0">
        <ul className="inline">
          {list.items.map((f, i) => (
            <li key={f.id} className="inline">
              {moves && f.previousPath !== undefined
                ? <FileLink file={f} onOpen={onOpen}><span className="font-mono break-all">{visibleName(f.previousPath)} → {visibleName(f.path)}</span></FileLink>
                : <FileLink file={f} onOpen={onOpen} full={count.get(baseName(f.path))! > 1} />}
              {i < list.items.length - 1 ? ", " : ""}
            </li>
          ))}
        </ul>
        {list.total > list.items.length && <span className="text-muted"> and {(list.total - list.items.length).toLocaleString("en-US")} more</span>}
      </dd>
    </div>
  );
}

function Swatch({ value }: { value: ShownValue }) {
  if (!value.rgba) return null;
  return (
    <svg aria-hidden="true" width="10" height="10" viewBox="0 0 12 12" className="mr-1 inline-block align-[-1px]">
      <rect x="0.5" y="0.5" width="11" height="11" rx="2" fill={swatchFill(value.rgba)} stroke="currentColor" strokeOpacity="0.3" />
    </svg>
  );
}

const ValueText = ({ value }: { value: ShownValue }) => (
  <span className="rounded bg-subtle px-1 font-mono" title={visibleName(value.exact)}>
    <Swatch value={value} />{showSpaces(visibleName(value.text))}{value.cut && <span className="ml-1 font-sans text-xs text-muted">(shortened)</span>}
  </span>
);

function HighlightLine({ h }: { h: Highlight }) {
  const { marker, word } = opMarker(h.op);
  const tone = ROWS[marker] ?? { gutter: "bg-subtle text-muted" };
  return (
    <li className="flex items-start gap-2 py-0.5">
      <span className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-xs select-none ${tone.gutter}`}>
        <span aria-hidden="true">{marker}</span><span className="sr-only">{visibleName(word)}</span>
      </span>
      <span className="min-w-0 break-words">
        {h.where.length > 0 && <span className="mr-1.5 font-mono text-muted">{h.where.map(visibleName).join(" › ")}{h.whereCut && " (name shortened)"} ›</span>}
        {h.original
          ? <span className="font-mono">{showSpaces(visibleMessage(h.title))}{h.cut && <span className="ml-1 font-sans text-xs text-muted">(text shortened)</span>}</span>
          : <span className="font-mono">{visibleName(h.title)}</span>}
        {h.objects !== undefined && <span className="text-muted"> on {plural(h.objects, "object")}</span>}
        {(h.before || h.after) && <span className="ml-2 whitespace-normal">
          {h.before && <ValueText value={h.before} />}
          {h.before && h.after && <span className="mx-1 text-muted" aria-label="changed to">→</span>}
          {h.after && <ValueText value={h.after} />}
        </span>}
      </span>
    </li>
  );
}

export function RevisionSummaryBox({ summary: s, report, reasons, onOpen, onOpenGenerated }: {
  summary: RevisionSummary;
  report: SummaryReportState;
  /** Why the account is incomplete (report.ts incompleteReasons); [] when nothing is known to be missing. */
  reasons: string[];
  onOpen: (index: number) => void;
  onOpenGenerated: () => void;
}) {
  const available = report === "available";
  const incomplete = reasons.length > 0;
  const headline = !available
    ? `${plural(s.source.files, "source file")} changed`
    : s.source.changes > 0
      ? `${plural(s.source.changes, "change")} found in ${plural(s.source.withChanges, "source file")}`
      : "No semantic changes listed for source files";
  const noReport: Record<Exclude<SummaryReportState, "available">, string> = {
    loading: "Looking for the semantic report…",
    missing: "There is no semantic report for this revision, so changes inside files are not summarized. Only file names and kinds are listed.",
    invalid: "The semantic report can't be used, so changes inside files are not summarized. Only file names and kinds are listed.",
    error: "The semantic report could not be loaded, so changes inside files are not summarized. Only file names and kinds are listed.",
  };
  const g = s.generated;
  return (
    <section aria-labelledby="revision-summary" className="mb-6 rounded-md border border-line">
      <div className="rounded-t-md border-b border-line bg-subtle px-4 py-2.5">
        <h2 id="revision-summary" className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          What changed
        </h2>
      </div>
      <div className="p-4 text-sm">
        <p className="flex flex-wrap items-center gap-2 text-base">
          <span className="font-medium">{headline}</span>
          {incomplete && <Label variant="attention">Incomplete</Label>}
        </p>
        {available && s.source.notStored > 0 && (
          <p className="mt-0.5 text-muted">{plural(s.source.notStored, "of them is", "of them are")} not stored in the report (the reader's limit per file), so not every change can be listed.</p>
        )}
        {g.files > 0 && (
          <p className="mt-0.5 text-muted">
            {plural(g.files, "generated or local file")} also changed{available && g.changes > 0 ? ` (${plural(g.changes, "change")})` : ""}
            {g.gaps > 0 && <>, {plural(g.gaps, "of them is", "of them are")} not fully compared</>}
            : editor caches and per-machine files, recognised by their folder.{" "}
            {g.first && <a href={`#${g.first.id}`} onClick={e => { e.preventDefault(); onOpenGenerated(); }} className="text-link hover:underline">Show them</a>}
          </p>
        )}
        {!available && <p className="mt-2 text-muted">{noReport[report]}</p>}

        {s.changed.items.length > 0 && (
          <ul aria-label="Files with semantic changes" className="mt-3 space-y-2">
            {s.changed.items.map(f => (
              <li key={f.id}>
                <p className="flex flex-wrap items-center gap-x-2">
                  <FileLink file={f} onOpen={onOpen} full />
                  <span className="text-muted">{plural(f.found, "change")}{f.notStored > 0 && ` (${f.notStored.toLocaleString("en-US")} not stored)`}</span>
                  {f.incomplete && <Label variant="attention" size="small">Incomplete</Label>}
                </p>
                <ul className="mt-0.5 pl-1">
                  {f.highlights.map((h, i) => <HighlightLine key={i} h={h} />)}
                </ul>
                {f.more > 0 && <p className="pl-7 text-xs text-muted"><FileLink file={f} onOpen={onOpen}>{plural(f.more, "more change")} in this file</FileLink></p>}
              </li>
            ))}
          </ul>
        )}
        <dl className="mt-3 space-y-1">
          <Names label="More files with semantic changes" list={s.changedRest} onOpen={onOpen} />
          <Names label="Added" list={s.added} onOpen={onOpen} />
          <Names label="Removed" list={s.removed} onOpen={onOpen} />
          <Names label="Moved or copied, content unchanged" list={s.moved} onOpen={onOpen} />
          <Names label="Moved from source into a generated or local folder" list={s.movedOut} onOpen={onOpen} moves />
          <Names label="Modified" list={s.modified} onOpen={onOpen} />
          <Names label="Text changes, no semantic comparison" list={s.text} onOpen={onOpen} />
          <Names label="Other changed files, no semantic comparison" list={s.other} onOpen={onOpen} />
          <Names label="Compared, no semantic changes found" list={s.noChanges} onOpen={onOpen} />
        </dl>
        {s.sidecars > 0 && <p className="mt-1 text-xs text-muted">{plural(s.sidecars, "sidecar file")} (.meta, .import, .uid) changed with {s.sidecars === 1 ? "its asset" : "their assets"} and {s.sidecars === 1 ? "is" : "are"} shown inside {s.sidecars === 1 ? "its" : "their"} box.</p>}

        {incomplete && (
          <div className="mt-3 flex items-start gap-2 text-amber-950">
            <span aria-hidden="true" className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full bg-amber-400" />
            <div className="min-w-0">
              <p>
                Incomplete: {reasons.join("; ")}
                {g.gaps > 0 && <> ({s.gaps.total === 0 ? (g.gaps === 1 ? "the file not fully compared is" : "all files not fully compared are") : `${plural(g.gaps, "file")} not fully compared ${g.gaps === 1 ? "is" : "are"}`} generated or local)</>}
                . Some changes may be missing from this summary and from the files below.
              </p>
              {s.gaps.total > 0 && (
                <ul aria-label="Source files not fully compared" className="mt-1">
                  {s.gaps.items.map(f => (
                    <li key={f.id}><FileLink file={f} onOpen={onOpen} full /> <span className="text-amber-900">— {GAP_WORDING[f.why]}</span></li>
                  ))}
                  {s.gaps.total > s.gaps.items.length && <li className="text-amber-900">and {(s.gaps.total - s.gaps.items.length).toLocaleString("en-US")} more</li>}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
