/**
 * The semantic report panel of the revision page (design
 * docs/design/semantic-diff-integration.md, section 9.1). It says what state the report is in.
 * The changed paths below it never wait for it.
 *
 * Stage 5 (docs/design/report-processing-pipeline.md, section 16): when the API processes
 * reports, it also says what the report's job is doing, and asks again while the job is active.
 * The report and the job are separate: a report being replaced stays the current one, usable,
 * until the new one is published, and after a replacement that failed or was cancelled.
 */
import { useState, type ReactNode } from "react";
import type { ChangedPath, ReportProcessing, RevisionDetail } from "@lorehub/api-types";
import { formatTime, shortHash } from "../lib/format.ts";
import { generateCommand, INVALID_WORDING, plural, reconcile, REPLACEABLE, reportWarnings, type Reconciled } from "../lib/report.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";
import { endedText, isActiveState, progressText, stateText } from "../lib/processing.ts";
import { useProcessingStatus, type ProcessingView, type useReport } from "../queries.ts";
import { Button } from "@primer/react";
import { Explained } from "./Explained.tsx";
import { Box } from "./Layout.tsx";
import { CappedList } from "./SemanticDetails.tsx";
import { ErrorView, Loading } from "./States.tsx";

/** Reports are told apart by the start of their generation id. */
export const shortGeneration = (generation: string) => generation.slice(0, 8);

/** What the last reload in this visit found. */
type Reloaded = { kind: "replaced"; from: string; to: string } | { kind: "same" | "appeared" | "gone" | "nothing" };

const RELOADED = {
  same: "Reloaded: this is still the current report.",
  appeared: "A report is now available.",
  gone: "The report shown before can no longer be used.",
  nothing: "Checked again: there is still no usable report.",
} as const;

type Available = Extract<Reconciled, { state: "available" }>;

/**
 * The generation of the report the page can use, or null. It comes from the lookup as checked
 * against the revision's details, never from the raw lookup: a report with another baseline is
 * not usable, even though the API sent it as available (review finding F032).
 */
const usableGeneration = (r: Reconciled | undefined) => (r?.state === "available" ? r.report.generation : null);

/** Messages of the lookup the page makes by itself after a job ended: only news. */
const AUTOMATIC: ReadonlySet<Reloaded["kind"]> = new Set(["replaced", "appeared", "gone"]);

export interface ReportPanelProps {
  server: string;
  repo: string;
  detail: RevisionDetail;
  report: ReturnType<typeof useReport>;
  /** The lookup held against `detail`; undefined until one has arrived. */
  reconciled: Reconciled | undefined;
}

/**
 * The report's state in two parts (owner walkthrough, December 20: the page is the report; its
 * diagnostics are not). `panel`: a box only when something needs the reader (the report is being
 * made, missing, unusable or at odds with the details; real warnings; a reload that failed),
 * otherwise null. Files left out by the report's limits, or a response cut short, are part of the
 * page's one line about what may be missing (Revision.tsx). `control`: a small "Reload report" button, whose title says which
 * report this is, with what the last reload found beside it.
 */
export function useReportPanel({ server, repo, detail, report, reconciled }: ReportPanelProps): { panel: ReactNode; control: ReactNode } {
  const [reloaded, setReloaded] = useState<Reloaded | null>(null);
  const before = usableGeneration(reconciled);

  const reload = async (automatic = false) => {
    if (report.isFetching) return;
    if (!automatic) setReloaded(null);
    const result = await report.refetch();
    if (result.isError || !result.data) return; // the error is shown instead
    // Another repository: the conflict page replaces this panel, so there is nothing to say.
    if (result.data.repositoryId !== detail.repositoryId) return;
    const now = usableGeneration(reconcile(detail, result.data));
    let found: Reloaded;
    if (now === null) found = { kind: before === null ? "nothing" : "gone" };
    else if (before === null) found = { kind: "appeared" };
    else found = now === before ? { kind: "same" } : { kind: "replaced", from: before, to: now };
    if (!automatic || AUTOMATIC.has(found.kind)) setReloaded(found);
  };
  // The report's job, while the lookup agrees with the details (otherwise the conflict page shows).
  const lookup = report.data?.repositoryId === detail.repositoryId ? report.data : undefined;
  const processing = useProcessingStatus(server, repo, detail.revision, lookup, report.dataUpdatedAt, () => void reload(true));
  const job = processing.status;
  const active = job !== null && isActiveState(job.state);
  // aria-disabled, not disabled: the button keeps the keyboard focus while it loads.
  const reloadButton = (label: string, title?: string) => (
    <Button size="small" onClick={() => void reload()} aria-disabled={report.isFetching} className="shrink-0" {...(title !== undefined && { title })}>
      {report.isFetching ? "Loading…" : label}
    </Button>
  );
  const status = (
    <span role="status" aria-live="polite" className="text-xs text-muted">
      {reloaded && (reloaded.kind === "replaced"
        ? `This report was replaced: generation ${shortGeneration(reloaded.from)} to ${shortGeneration(reloaded.to)}.`
        : RELOADED[reloaded.kind])}
    </span>
  );
  const available = reconciled?.state === "available" ? reconciled : null;
  const which = available
    ? `Semantic report: processor v${visibleName(available.report.processor.version)}, generated ${formatTime(available.report.processor.generatedAt)}, generation ${visibleName(available.report.generation)}`
    : undefined;
  // The missing and invalid boxes carry their own "Check again".
  const control = reconciled && reconciled.state !== "available" ? status : <>{status}{reloadButton("Reload report", which)}</>;

  if (!reconciled) {
    const panel = report.isError ? <Box title="Semantic report"><div className="py-4 px-4"><ErrorView error={report.error} onRetry={() => void reload()} /></div></Box> : null;
    return { panel, control: report.isError ? null : <span className="text-xs text-muted">Looking for a semantic report…</span> };
  }
  // Called, not mounted: it has no state, and null means there is nothing to say.
  const jobNote = (job || processing.unconfirmed)
    ? JobNote({ job, view: processing, report: reconciled.state, loading: report.isFetching, lookupFailed: report.isError, action: reloadButton("Check again") })
    : null;
  const failed = report.isError && (
    // A reload failed. What was loaded before may be out of date.
    <div className="mb-3">
      <ErrorView error={report.error} onRetry={() => void reload()}>
        <p className="mt-1">What you see below was loaded earlier and may be out of date.</p>
      </ErrorView>
    </div>
  );
  let body: ReactNode = null;
  // Called, not mounted, like JobNote: null when there is nothing the reader needs.
  if (available) body = AvailableReport({ reconciled: available, detail });
  else if (reconciled.state === "missing") {
    body = <MissingReport server={server} repo={repo} detail={detail} others={reconciled.otherProcessorVersions} generating={active} action={reloadButton("Check again")} />;
  } else if (reconciled.state === "invalid") {
    body = (
      <div role="note" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">
        <p className="font-medium">The semantic report can't be used</p>
        <Explained
          className="mt-1" about="the report"
          details={<>{INVALID_WORDING[reconciled.reason]}{!active && REPLACEABLE.has(reconciled.reason) && <> Generating the report again with <code className="font-mono">--replace</code> may help.</>}</>}
        >
          The files below are listed without their semantic changes.
        </Explained>
        <div className="mt-2">{reloadButton("Check again")}</div>
      </div>
    );
  }
  const panel = !failed && body === null && jobNote === null ? null : (
    <Box title="Semantic report">
      <div className="p-4 text-sm empty:hidden">
        {failed}
        {jobNote}
        {body}
      </div>
    </Box>
  );
  return { panel, control };
}

/** The panel and its control together, for a page with no toolbar of its own. */
export function ReportPanel(props: ReportPanelProps) {
  const { panel, control } = useReportPanel(props);
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center justify-end gap-2">{control}</div>
      {panel}
    </>
  );
}

/**
 * What the report's job is doing or how it ended (design 16.2), beside the report it may
 * replace. Nothing when there is nothing to add: a job that succeeded (the report shows it), or a
 * first generation that failed after a report appeared some other way.
 */
function JobNote({ job, view, report, loading, lookupFailed, action }: {
  /** Null only when polling found no job any more (`view.unconfirmed`). */
  job: ReportProcessing | null;
  view: ProcessingView;
  /** The state of the lookup the page shows, which may be older than `job`. */
  report: Reconciled["state"];
  /** The lookup after the job ended is on its way, or it failed. */
  loading: boolean;
  lookupFailed: boolean;
  action: ReactNode;
}) {
  // Polling saw the job end, or no job, after the lookup shown (F065). Only a lookup confirms
  // what there is now: while it is on its way or after it failed, say what the status says and
  // no more. Never "no longer there", which only a lookup can tell.
  if (view.unconfirmed && (job === null || job.state === "succeeded")) {
    const earlier = report === "available";
    if (loading) {
      const text = job === null ? "The report's job is no longer listed. Looking for the report…" : `${earlier ? "A new report was" : "A report was"} generated. Loading it…`;
      return <p role="status" className="mb-3 text-neutral-700">{text}</p>;
    }
    if (!lookupFailed) return null;
    return (
      <div role="note" className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">
        <p className="font-medium">{job === null ? "The report's job is no longer listed" : `${earlier ? "A new report was" : "A report was"} generated`}</p>
        <p className="mt-1">
          {job === null ? "Whether there is a report now could not be checked." : "It could not be loaded."}
          {earlier ? " The report below is the one loaded earlier." : " What is shown below was loaded earlier."}
        </p>
      </div>
    );
  }
  if (job === null) return null;
  const progress = progressText(job);
  if (isActiveState(job.state)) {
    const counts = job.progress?.phase === "comparing" && job.progress.filesTotal > 0 ? job.progress : null;
    return (
      <div role="note" className="mb-3 rounded-md border border-blue-200 bg-blue-50 px-4 py-3 text-blue-950">
        <p className="font-medium">{report === "missing" ? "A report is being made" : "A new report is being made"}</p>
        <p className="mt-1" aria-live="polite">{stateText(job)}</p>
        {progress && <p className="mt-1">{progress}</p>}
        {counts && <progress className="mt-1 h-2 w-full max-w-xs" max={counts.filesTotal} value={counts.filesDone} aria-label="Changed files processed" />}
        {report === "available" && <p className="mt-1">The report below stays the current one until the new one is published.</p>}
        {view.failing && <p className="mt-1 text-blue-900">The status could not be checked just now. Trying again…</p>}
        {view.stopped && (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <p className="text-amber-950">
              {view.stopped === "timeout" ? "Still not finished after 30 minutes, so this page has stopped checking." : "The status can't be checked at the moment, so this page has stopped checking."}
            </p>
            {action}
          </div>
        )}
      </div>
    );
  }
  const ended = endedText(job);
  if (report === "available") {
    // A replacement that ended without a new report: the one below is still the earlier one.
    if (!job.replacing || ended === null) return null;
    return (
      <div role="note" className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">
        <Explained details={ended} about="the replacement">
          <span className="font-medium">{job.state === "cancelled" ? "Replacement cancelled" : "Replacement failed"}</span>. This is the earlier report.
        </Explained>
      </div>
    );
  }
  if (job.state === "succeeded") {
    // The lookup itself says so: the job succeeded and the report is missing (removed since).
    if (report !== "missing") return null;
    return <p className="mb-3 text-neutral-700">A report was generated, but it is no longer there.</p>;
  }
  return (
    <div role="note" className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">
      <Explained details={ended} about="the report's generation">
        <span className="font-medium">{job.state === "cancelled" ? "Generating a report was cancelled" : "Generating a report failed"}</span>
      </Explained>
    </div>
  );
}

/**
 * What the reader needs to know about a usable report, and nothing else: the report's own warnings
 * (other than those the revision's details give too), and any mismatch with the details, each a short
 * line with the rest on request. Null when there is none: the processor and the generation are in the
 * reload button's title, each file's box says how it was compared, and what the report's limits
 * left out is in the page's line about what may be missing.
 */
function AvailableReport({ reconciled, detail }: { reconciled: Available; detail: RevisionDetail }): ReactNode {
  const { report, unmatched, disagreeing, absent } = reconciled;
  const mismatched = unmatched.length + disagreeing.length + absent.length > 0;
  const warnings = reportWarnings(report, detail);
  if (warnings.length === 0 && !mismatched) return null;
  return (
    <>
      {warnings.length > 0 && (
        <Explained about="the report's warnings" details={<CappedList items={warnings} noun="warning" className="list-disc pl-5 break-words" render={visibleMessage} initial={20} />}>
          The report has {plural(warnings.length, "warning")}.
        </Explained>
      )}
      {mismatched && (
        <div role="note" className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-950 first:mt-0">
          <Explained
            about="the files that don't match"
            details={(
              <>
                <p>The changed paths below come from the revision's details.</p>
                <Paths title={`${plural(unmatched.length, "report entry", "report entries")} not among the changed paths (not used)`} entries={unmatched} />
                <Paths title={`${plural(disagreeing.length, "changed path")} the report contradicts (no summary shown)`} entries={disagreeing} />
                <Paths title={`${plural(absent.length, "changed path")} not in the report`} entries={absent} />
              </>
            )}
          >
            The report doesn't fully match this revision, so some files are listed without their changes.
          </Explained>
        </div>
      )}
    </>
  );
}

/** Paths that don't fit together, closed at first: a large commit can have many. */
function Paths({ title, entries }: { title: string; entries: Array<Pick<ChangedPath, "kind" | "path" | "previousPath">> }) {
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  return (
    <details className="mt-1" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer">{title}</summary>
      {open && (
        <CappedList
          items={entries} noun="path" className="mt-1 list-disc pl-5 font-mono break-all"
          render={c => `${c.kind}: ${c.previousPath !== undefined ? `${visibleName(c.previousPath)} → ` : ""}${visibleName(c.path)}`}
        />
      )}
    </details>
  );
}

function MissingReport({ server, repo, detail, others, generating, action }: {
  server: string; repo: string; detail: RevisionDetail; others: string[];
  /** A job is making it: no instructions to make another. */
  generating: boolean;
  action: ReactNode;
}) {
  const { command, nameLeftOut } = generateCommand(repo, detail.repositoryId, detail.revision);
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-medium">No semantic report for this revision</p>
          {others.length > 0 && (
            <Explained className="mt-1" about="the other reports" details={`Made by processor ${others.length === 1 ? "version" : "versions"} ${others.map(visibleName).join(", ")}.`}>
              Another version of LoreHub made a report, which can't be shown here.
            </Explained>
          )}
        </div>
        {action}
      </div>
      {!generating && <details className="mt-2">
        <summary className="cursor-pointer text-link">How to generate one</summary>
        <p className="mt-2">
          Run this in the LoreHub folder, on the machine that runs LoreHub. Replace the parts in {"<…>"}: the address of Lore server “{visibleName(server)}”, and the folder the API reads reports from.
          {nameLeftOut && <> Also fill in the repository's name, “{visibleName(repo)}”, quoted for your shell.</>}
        </p>
        <pre tabIndex={0} aria-label="Command that generates the report" className="mt-2 rounded-md border border-line bg-subtle p-3 font-mono text-xs break-all whitespace-pre-wrap">{command}</pre>
        <p className="mt-2 text-muted">Nothing on this page starts it. The report will be for revision {shortHash(detail.revision)} only. When it is done, choose “Check again”.</p>
      </details>}
    </>
  );
}
