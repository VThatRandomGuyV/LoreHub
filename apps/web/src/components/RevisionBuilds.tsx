/**
 * How a revision was built, on its page: one line for each target, more only for a failed one. A
 * build that was made before its target was set up differently is shown as what it is, and the
 * revision can still be built as the target is now.
 * Nothing at all for a repository that isn't built. The changed files never wait for it, and it has
 * nothing to do with the report (docs/builds.md, "Builds in the browser").
 */
import { Link } from "react-router";
import type { BuildTarget, GameBuild, RevisionDetail } from "@lorehub/api-types";
import { canRepeat, earlierNote, formatDuration, isActiveBuild, lastChange, madeFor, repeatLabel, targetDetail, targetName, waitingNote } from "../lib/builds.ts";
import { routes } from "../lib/routes.ts";
import { useRevisionBuilds } from "../queries.ts";
import { Ago, buildNow, BuildStatus, Failure, LogLink, OwnerAction, PackageAction, SinceItWorked, type BuildsOf } from "./Builds.tsx";
import { ErrorView } from "./States.tsx";

export function RevisionBuilds({ server, repo, branch, detail }: { server: string; repo: string; branch: string | null; detail: RevisionDetail }) {
  const builds = useRevisionBuilds(server, repo, detail.revision, detail.repositoryId);
  // A failed poll keeps what it had: the next one may succeed.
  if (!builds.data) {
    return builds.isError ? <div className="mb-6"><ErrorView error={builds.error} onRetry={() => void builds.refetch()}><p className="mt-1">This revision's builds could not be loaded.</p></ErrorView></div> : null;
  }
  const { targets, downloads, canManage } = builds.data;
  if (targets.length === 0) return null;
  const of = { server, repo, repositoryId: detail.repositoryId };
  return (
    <section className="mb-6 rounded-md border border-line text-sm" aria-label="Builds of this revision">
      <div className="flex items-center justify-between gap-2 rounded-t-md border-b border-line bg-subtle px-4 py-2">
        <h2 className="text-sm font-semibold">Builds</h2>
        <Link to={routes.builds(server, repo)} className="text-xs text-link hover:underline">All builds</Link>
      </div>
      <ul className="divide-y divide-line">
        {targets.map(({ target, build }) => <Target key={target.id} of={of} revision={detail.revision} branch={branch} target={target} build={build} downloads={downloads} canManage={canManage} />)}
      </ul>
    </section>
  );
}

function Target({ of, revision, branch, target, build, downloads, canManage }: {
  of: BuildsOf; revision: string; branch: string | null; target: BuildTarget; build: GameBuild | null; downloads: boolean; canManage: boolean;
}) {
  const shown = build ? madeFor(build, target.name) : target;
  return (
    <li className="px-4 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="min-w-0 break-words"><span className="font-medium">{targetName(shown)}</span> <span className="text-xs text-muted">{targetDetail(shown)}</span></span>
        {build === null ? <span className="text-muted">Not built</span> : (
          <span className="flex flex-wrap items-center gap-x-2">
            <BuildStatus build={build} />
            <span className="text-xs text-muted">
              {build.durationMs !== null && <>{formatDuration(build.durationMs)} · </>}<Ago at={lastChange(build)} />
            </span>
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {build && <PackageAction of={of} build={build} downloads={downloads} />}
          {build && <LogLink of={of} build={build} />}
          {canManage && build && isActiveBuild(build) && !build.cancelRequested && <OwnerAction of={of} label="Cancel" work={async api => { await api.cancelBuild(of.server, of.repositoryId, build.id); return null; }} />}
          {canManage && (build === null || build.earlierSettings || canRepeat(build)) && <OwnerAction of={of} label={build ? repeatLabel(build) : "Build"} work={buildNow(of, target.id, revision)} />}
        </span>
      </div>
      {build?.earlierSettings && <p className="mt-1 text-muted">{earlierNote(build, target)}</p>}
      {build && waitingNote(build) && <p className="mt-1 text-xs text-muted">{waitingNote(build)}</p>}
      {build && <Failure build={build} />}
      {build?.state === "failed" && <SinceItWorked key={build.id} of={of} build={build} downloads={downloads} branch={branch} />}
    </li>
  );
}
