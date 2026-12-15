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
import { commitIncomplete, commitSignals, coverageParts, generateCommand, INVALID_WORDING, limitsText, plural, reconcile, REPLACEABLE, usedChanges, type Reconciled } from "../lib/report.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";
import { endedText, isActiveState, progressText, stateText } from "../lib/processing.ts";
import { useProcessingStatus, type ProcessingView, type useReport } from "../queries.ts";
import { Button, Label } from "@primer/react";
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

export function ReportPanel({ server, repo, detail, report, reconciled }: {
  server: string;
  repo: string;
  detail: RevisionDetail;
  report: ReturnType<typeof useReport>;
  /** The lookup held against `detail`; undefined until one has arrived. */
  reconciled: Reconciled | undefined;
}) {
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
  const reloadButton = (label: string) => (
    <Button size="small" onClick={() => void reload()} aria-disabled={report.isFetching} className="shrink-0">
      {report.isFetching ? "Loading…" : label}
    </Button>
  );

  if (!reconciled) {
    return (
      <Box title="Semantic report">
        <div className="px-4">{report.isError ? <div className="py-4"><ErrorView error={report.error} onRetry={() => void reload()} /></div> : <Loading label="Looking for a semantic report…" />}</div>
      </Box>
    );
  }
  return (
    <Box title="Semantic report">
      <div className="p-4 text-sm">
        {report.isError && (
          // A reload failed. What was loaded before may be out of date.
          <div className="mb-3">
            <ErrorView error={report.error} onRetry={() => void reload()}>
              <p className="mt-1">What you see below was loaded earlier and may be out of date.</p>
            </ErrorView>
          </div>
        )}
        {(job || processing.unconfirmed) && (
          <JobNote job={job} view={processing} report={reconciled.state} loading={report.isFetching} lookupFailed={report.isError} action={reloadButton("Check again")} />
        )}
        {reconciled.state === "available" && <AvailableReport reconciled={reconciled} detail={detail} action={reloadButton("Reload report")} />}
        {reconciled.state === "missing" && (
          <MissingReport server={server} repo={repo} detail={detail} others={reconciled.otherProcessorVersions} generating={active} action={reloadButton("Check again")} />
        )}
        {reconciled.state === "invalid" && (
          <div role="note" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">
            <p className="font-medium">The semantic report can't be used</p>
            <p className="mt-1">{INVALID_WORDING[reconciled.reason]}</p>
            <p className="mt-1">
              The changed paths below are shown without summaries.
              {!active && REPLACEABLE.has(reconciled.reason) && <> Generating the report again with <code className="font-mono">--replace</code> may help.</>}
            </p>
            <div className="mt-2">{reloadButton("Check again")}</div>
          </div>
        )}
        <p role="status" aria-live="polite" className={reloaded ? "mt-3 font-medium text-neutral-700" : ""}>
          {reloaded && (reloaded.kind === "replaced"
            ? `This report was replaced: generation ${shortGeneration(reloaded.from)} → ${shortGeneration(reloaded.to)}.`
            : RELOADED[reloaded.kind])}
        </p>
      </div>
    </Box>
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
        <p className="font-medium">{job.state === "cancelled" ? "Replacement cancelled" : "Replacement failed"}</p>
        <p className="mt-1">{ended} This is the earlier report.</p>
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
      <p className="font-medium">{job.state === "cancelled" ? "Generating a report was cancelled" : "Generating a report failed"}</p>
      <p className="mt-1">{ended}</p>
    </div>
  );
}

function AvailableReport({ reconciled, detail, action }: { reconciled: Available; detail: RevisionDetail; action: ReactNode }) {
  const { report, unmatched, disagreeing, absent } = reconciled;
  const { processor } = report;
  const mismatched = unmatched.length + disagreeing.length + absent.length > 0;
  const changes = usedChanges(reconciled, detail.changes);
  // Outcome, completeness and confidence apart (design section 6): only typed evidence makes the
  // commit incomplete; generic comparisons and files without a semantic diff get their own lines.
  const signals = commitSignals(reconciled, detail.changes);
  const incomplete = commitIncomplete(signals) || detail.incomplete || mismatched;
  const why = [
    signals.incomplete > 0 ? `${plural(signals.incomplete, "file was", "files were")} compared incompletely` : null,
    signals.failed > 0 ? `${plural(signals.failed, "file")} could not be read` : null,
    signals.unsupported > 0 ? `${plural(signals.unsupported, "file has", "files have")} an asset type the reader does not support` : null,
    signals.notCompared > 0 ? `${plural(signals.notCompared, "file was", "files were")} not compared (limits or unreadable content)` : null,
    detail.incomplete ? "some changed entries could not be classified" : null,
    mismatched ? "the report and this revision's details don't fully match" : null,
  ].filter((x): x is string => x !== null);
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-base">
            <span className="font-medium">{changes.events > 0 ? `${plural(changes.events, "change")} in ${plural(changes.files, "file")}` : "No semantic changes listed"}</span>
            {incomplete && <Label variant="attention">Incomplete</Label>}
            {signals.generic > 0 && <Label variant="secondary">{plural(signals.generic, "file")} compared generically</Label>}
          </p>
          {report.files.length > 0 && <p className="mt-0.5 text-muted">{coverageParts(report.coverage).join(" · ")}</p>}
          <p className="mt-1 text-xs text-muted">
            processor v{visibleName(processor.version)}
            {" · "}generated {formatTime(processor.generatedAt)}
            {" · "}<span className="font-mono" title={`Generation ${report.generation}`}>{shortGeneration(report.generation)}</span>
          </p>
        </div>
        {action}
      </div>
      {incomplete && (
        <p className="mt-3 flex items-start gap-2 text-amber-950">
          <span aria-hidden="true" className="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full bg-amber-400" />
          <span>Incomplete: {why.join("; ")}. Some changes may be missing, so a short list is not proof that nothing changed.</span>
        </p>
      )}
      {signals.generic > 0 && (
        <p className="mt-1 text-muted">
          {plural(signals.generic, "file was", "files were")} compared generically: {signals.generic === 1 ? "its class is" : "their classes are"} not yet on the verified list. Nothing is known to be missing.
        </p>
      )}
      {signals.noHandler > 0 && (
        <p className="mt-1 text-muted">{plural(signals.noHandler, "file has", "files have")} no semantic comparison (code, text or other formats); {signals.noHandler === 1 ? "its" : "their"} text diff is shown where there is one.</p>
      )}
      {report.coverage.limited > 0 && <p className="mt-1 text-amber-950">{limitsText(report)}.</p>}
      {report.limited && <p className="mt-1 text-amber-950">The report was too long to send whole. Some details are left out or shortened. Every file is still listed.</p>}
      {report.warnings.length > 0 && (
        <div className="mt-2">
          <p className="font-medium">Report warnings</p>
          <CappedList items={report.warnings} noun="warning" className="list-disc pl-5 break-words" render={visibleMessage} initial={20} />
        </div>
      )}
      {mismatched && (
        <div role="note" className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-950">
          <p className="font-medium">The report and this revision's details don't fully match. The changed paths below come from the details.</p>
          <Paths title={`${plural(unmatched.length, "report entry", "report entries")} not among the changed paths (not used)`} entries={unmatched} />
          <Paths title={`${plural(disagreeing.length, "changed path")} the report contradicts (no summary shown)`} entries={disagreeing} />
          <Paths title={`${plural(absent.length, "changed path")} not in the report`} entries={absent} />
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
          {others.length === 1 && <p className="mt-1">A report from processor version {visibleName(others[0]!)} exists, but this version of LoreHub doesn't show it.</p>}
          {others.length > 1 && <p className="mt-1">Reports from processor versions {others.map(visibleName).join(", ")} exist, but this version of LoreHub doesn't show them.</p>}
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
