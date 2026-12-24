/**
 * The parts that the revision page and the builds page show game builds with (docs/builds.md,
 * "Builds in the browser"): a build's state, its package and log, what an owner may do with it, and
 * what changed since a target last worked. The words are in lib/builds.ts.
 */
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Button, LinkButton, Spinner } from "@primer/react";
import { CheckCircleFillIcon, CircleSlashIcon, ClockIcon, DownloadIcon, XCircleFillIcon } from "@primer/octicons-react";
import type { GameBuild } from "@lorehub/api-types";
import { apiPaths, type Api } from "../lib/api.ts";
import { buildStatus, changesLead, formatAge, hasPackage, isActiveBuild, madeWith, PACKAGE_HINTS, packageNote, platformName, SETTINGS_CHANGED, type Tone } from "../lib/builds.ts";
import { formatSize, formatTime, shortHash } from "../lib/format.ts";
import { routes } from "../lib/routes.ts";
import { visibleMessage } from "../lib/text.ts";
import { useApi, useBuildChanges, useBuildsChanged, useVisit } from "../queries.ts";
import { RevisionLine } from "./MergeOrigin.tsx";
import { ErrorView } from "./States.tsx";

/** A repository as the build requests name it. */
export interface BuildsOf { server: string; repo: string; repositoryId: string }

const ICONS: Record<Tone, ReactNode> = {
  success: <CheckCircleFillIcon className="text-add" />, danger: <XCircleFillIcon className="text-del" />, running: <Spinner size="small" srText={null} />,
  waiting: <ClockIcon className="text-warn-dot" />, ended: <CircleSlashIcon className="text-muted" />,
};

export function BuildStatus({ build, children }: { build: GameBuild; children?: ReactNode }) {
  const { tone, text } = buildStatus(build);
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-flex w-4 shrink-0 justify-center">{ICONS[tone]}</span>
      <span className={tone === "danger" ? "font-medium text-del" : "font-medium text-fg"}>{text}</span>
      {children}
    </span>
  );
}

/** How long ago, with the exact time in its title. */
export const Ago = ({ at }: { at: number }) => <time dateTime={new Date(at).toISOString()} title={formatTime(at)}>{formatAge(at, Date.now())}</time>;

export const RevisionLink = ({ of, revision }: { of: BuildsOf; revision: string }) => (
  <Link to={routes.revision(of.server, of.repo, revision)} className="font-mono text-link hover:underline" title={revision}>{shortHash(revision)}</Link>
);

/** The package's download button, or why there is none. Nothing for a build that has no package. `named`: the button says which platform it is for. */
export function PackageAction({ of, build, downloads, primary = false, named = build.earlierSettings }: { of: BuildsOf; build: GameBuild; downloads: boolean; primary?: boolean; named?: boolean }) {
  const p = build.package;
  if (!p) return null;
  if (hasPackage(build) && downloads) {
    return (
      <LinkButton href={apiPaths.buildPackage(of.server, of.repo, of.repositoryId, build.id)} download="" size={primary ? "medium" : "small"} variant={primary ? "primary" : "default"} leadingVisual={DownloadIcon}>
        Download{named && ` for ${platformName(build.platform)}`} <span className="font-normal">({formatSize(p.bytes)})</span>
      </LinkButton>
    );
  }
  return <span className="text-xs text-muted" title={p.state === "available" ? undefined : PACKAGE_HINTS[p.state]}>{packageNote(build, downloads)} ({formatSize(p.bytes)})</span>;
}

export const LogLink = ({ of, build }: { of: BuildsOf; build: GameBuild }) => build.hasLog
  ? <LinkButton href={apiPaths.buildLog(of.server, of.repo, of.repositoryId, build.id)} target="_blank" rel="noreferrer" size="small" variant="invisible">Log</LinkButton>
  : null;

/** One thing an owner can do. The page shows the result by asking for the builds again; `work` returns what else there is to say. */
export function OwnerAction({ of, label, work }: { of: BuildsOf; label: string; work: (api: Api) => Promise<string | null> }) {
  const api = useApi(), changed = useBuildsChanged(of.server, of.repo);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      setNote(await work(api));
    } catch (e) {
      setError(e);
    } finally {
      await changed(); // also after a refusal: it often means that the page was out of date
      setBusy(false);
    }
  };
  // aria-disabled, not disabled: the button keeps the keyboard focus while it works.
  return (
    <>
      <Button size="small" onClick={() => void run()} aria-disabled={busy}>{busy ? "Working…" : label}</Button>
      {note !== null && <span role="status" className="w-full text-right text-xs text-muted">{note}</span>}
      {error !== null && <div className="w-full"><ErrorView error={error} /></div>}
    </>
  );
}

/** For OwnerAction: builds a revision, or the trusted branch's newest one, as the target is set up now. */
export const buildNow = (of: BuildsOf, targetId: string, revision?: string) => async (api: Api): Promise<string | null> => {
  const { created, build } = await api.startBuild(of.server, of.repositoryId, targetId, revision);
  return created ? null : isActiveBuild(build) ? "It is being built already." : "It is built already, and its package is still there.";
};

/** Why a build failed, in place: the sentence, and the engine's own lines. */
export const Failure = ({ build }: { build: GameBuild }) => (
  <>
    {build.message && <p className="mt-1 text-fg">{build.message}</p>}
    {build.state === "failed" && build.summary && (
      <pre className="mt-2 max-h-48 overflow-auto rounded-md bg-subtle px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{visibleMessage(build.summary)}</pre>
    )}
  </>
);

/** For a failed build: the last good one before it, its package, and the revisions since. Says so when that can't be shown. */
export function SinceItWorked({ of, build, downloads, branch }: { of: BuildsOf; build: GameBuild; downloads: boolean; branch: string | null }) {
  const changes = useBuildChanges(of.server, of.repo, of.repositoryId, build.id, useVisit());
  if (changes.isPending) return <p className="mt-2 text-muted">Looking for the last successful build…</p>;
  if (changes.isError) return <div className="mt-2"><ErrorView error={changes.error} onRetry={() => void changes.refetch()}><p className="mt-1">The last successful build could not be looked up.</p></ErrorView></div>;
  const c = changes.data, p = c.previous;
  return (
    <div className="mt-2 text-muted">
      <p>{changesLead(c)}</p>
      {p && (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Last successful build: <RevisionLink of={of} revision={p.revision} />, <Ago at={p.finishedAt ?? p.queuedAt} />{c.settingsChanged && <>, {madeWith(p)}</>}</span>
          <PackageAction of={of} build={p} downloads={downloads} named={c.settingsChanged || p.earlierSettings} />
        </div>
      )}
      {c.settingsChanged && <p className="mt-1">{SETTINGS_CHANGED}</p>}
      {c.revisions.length > 0 && (
        <details className="mt-1" open={c.count <= 5}>
          <summary className="cursor-pointer text-link">Revisions since then ({c.count})</summary>
          <ol className="mt-1">{c.revisions.map(r => <RevisionLine key={r.revision} r={r} to={routes.revision(of.server, of.repo, r.revision, branch)} />)}</ol>
          {c.revisions.length < c.count && <p className="mt-1 text-xs italic">Only the newest {c.revisions.length} are listed.</p>}
        </details>
      )}
    </div>
  );
}
