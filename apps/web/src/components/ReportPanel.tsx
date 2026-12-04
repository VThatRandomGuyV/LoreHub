/**
 * The semantic report panel of the revision page (design
 * docs/design/semantic-diff-integration.md, section 9.1). It says what state the report is in.
 * The changed paths below it never wait for it.
 */
import { useState, type ReactNode } from "react";
import type { ChangedPath, RevisionDetail } from "@lorehub/api-types";
import { formatTime, shortHash } from "../lib/format.ts";
import { coverageIncomplete, coverageParts, generateCommand, INVALID_WORDING, limitsText, plural, reconcile, REPLACEABLE, type Reconciled } from "../lib/report.ts";
import { visibleMessage, visibleName } from "../lib/text.ts";
import type { useReport } from "../queries.ts";
import { Section } from "./Layout.tsx";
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

  const reload = async () => {
    if (report.isFetching) return;
    setReloaded(null);
    const result = await report.refetch();
    if (result.isError || !result.data) return; // the error is shown instead
    // Another repository: the conflict page replaces this panel, so there is nothing to say.
    if (result.data.repositoryId !== detail.repositoryId) return;
    const now = usableGeneration(reconcile(detail, result.data));
    if (now === null) setReloaded({ kind: before === null ? "nothing" : "gone" });
    else if (before === null) setReloaded({ kind: "appeared" });
    else setReloaded(now === before ? { kind: "same" } : { kind: "replaced", from: before, to: now });
  };
  // aria-disabled, not disabled: the button keeps the keyboard focus while it loads.
  const reloadButton = (label: string) => (
    <button
      type="button" onClick={() => void reload()} aria-disabled={report.isFetching}
      className="shrink-0 rounded border border-neutral-300 bg-white px-2 py-1 hover:bg-neutral-100 aria-disabled:cursor-default aria-disabled:text-neutral-400"
    >
      {report.isFetching ? "Loading…" : label}
    </button>
  );

  if (!reconciled) {
    return (
      <Section title="Semantic report">
        {report.isError ? <ErrorView error={report.error} onRetry={() => void reload()} /> : <Loading label="Looking for a semantic report…" />}
      </Section>
    );
  }
  return (
    <Section title="Semantic report">
      <div className="rounded-md border border-neutral-200 p-4 text-sm">
        {report.isError && (
          // A reload failed. What was loaded before may be out of date.
          <div className="mb-3">
            <ErrorView error={report.error} onRetry={() => void reload()}>
              <p className="mt-1">What you see below was loaded earlier and may be out of date.</p>
            </ErrorView>
          </div>
        )}
        {reconciled.state === "available" && <AvailableReport reconciled={reconciled} detail={detail} action={reloadButton("Reload report")} />}
        {reconciled.state === "missing" && <MissingReport server={server} repo={repo} detail={detail} others={reconciled.otherProcessorVersions} action={reloadButton("Check again")} />}
        {reconciled.state === "invalid" && (
          <div role="note" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-amber-950">
            <p className="font-medium">The semantic report can't be used</p>
            <p className="mt-1">{INVALID_WORDING[reconciled.reason]}</p>
            <p className="mt-1">
              The changed paths below are shown without summaries.
              {REPLACEABLE.has(reconciled.reason) && <> Generating the report again with <code className="font-mono">--replace</code> may help.</>}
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
    </Section>
  );
}

function AvailableReport({ reconciled, detail, action }: { reconciled: Available; detail: RevisionDetail; action: ReactNode }) {
  const { report, unmatched, disagreeing, absent } = reconciled;
  const { processor } = report;
  const mismatched = unmatched.length + disagreeing.length + absent.length > 0;
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p>
            <span className="font-medium">Semantic report</span>
            {" · "}processor v{visibleName(processor.version)}
            {" · "}generated {formatTime(processor.generatedAt)}
            {" · "}<span className="font-mono" title={`Generation ${report.generation}`}>{shortGeneration(report.generation)}</span>
            {report.status === "partial" && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-950">Partial</span>}
          </p>
          <p className="mt-1 text-neutral-700">
            {plural(report.files.length, "file")}
            {report.files.length > 0 && <>: {coverageParts(report.coverage).join(" · ")}</>}
          </p>
        </div>
        {action}
      </div>
      {(coverageIncomplete(report) || detail.incomplete || mismatched) && (
        <p className="mt-2 text-amber-950">Not everything could be compared. A short list is not proof that nothing changed.</p>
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

function MissingReport({ server, repo, detail, others, action }: { server: string; repo: string; detail: RevisionDetail; others: string[]; action: ReactNode }) {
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
      <details className="mt-2">
        <summary className="cursor-pointer text-blue-700">How to generate one</summary>
        <p className="mt-2">
          Run this in the LoreHub folder, on the machine that runs LoreHub. Replace the parts in {"<…>"}: the address of Lore server “{visibleName(server)}”, and the folder the API reads reports from.
          {nameLeftOut && <> Also fill in the repository's name, “{visibleName(repo)}”, quoted for your shell.</>}
        </p>
        <pre tabIndex={0} aria-label="Command that generates the report" className="mt-2 rounded-md border border-neutral-200 bg-neutral-50 p-3 font-mono text-xs break-all whitespace-pre-wrap">{command}</pre>
        <p className="mt-2 text-neutral-600">Nothing on this page starts it. The report will be for revision {shortHash(detail.revision)} only. When it is done, choose “Check again”.</p>
      </details>
    </>
  );
}
