/**
 * `/:server/:repo/builds?before=`: a repository's game builds (docs/builds.md, "Builds in the
 * browser"). First what can be handed in or played now: each target's last successful build, set
 * apart from its newest one, which may have failed or still run. Either may be from before the
 * target was set up differently, and then says what it was built for. Below it, every build.
 *
 * An owner whom the operator allowed to adds targets here and changes them (components/TargetForm.tsx).
 *
 * The page asks again while something is being built, and less often for new automatic builds. The
 * names of the revisions come from one page of history and may be missing; their ids never are.
 */
import { useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { Button } from "@primer/react";
import { PlusIcon } from "@primer/octicons-react";
import type { BuildSetup, GameBuild, RepositoryBuilds, RevisionSummary } from "@lorehub/api-types";
import { Ago, buildNow, BuildStatus, LogLink, OwnerAction, PackageAction, RevisionLink, type BuildsOf } from "../components/Builds.tsx";
import { Box, RepoHeader } from "../components/Layout.tsx";
import { RevisionTitle } from "../components/RevisionTitle.tsx";
import { TargetForm } from "../components/TargetForm.tsx";
import { Empty, ErrorView, invalidAddress, Loading } from "../components/States.tsx";
import { canRepeat, DOWNLOADS_OFF, earlierNote, formatDuration, isActiveBuild, keptText, lastChange, madeFor, madeWith, repeatLabel, targetDetail, targetName, triggerText } from "../lib/builds.ts";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useBuilds, useHistory, useRepository, useVisit } from "../queries.ts";

type Titles = ReadonlyMap<string, RevisionSummary>;

export function BuildsPage() {
  const { server, repo } = useParams() as { server: string; repo: string };
  const before = useSearchParams()[0].get("before");
  const repository = useRepository(server, repo, useVisit());
  const id = repository.data?.id;
  const builds = useBuilds(server, repo, id, before);
  const newest = builds.data?.builds[0]?.revision;
  const history = useHistory(server, repo, newest ?? "", null, newest !== undefined);
  const titles: Titles = new Map(history.data?.revisions.map(r => [r.revision, r]));
  const header = <RepoHeader server={server} repo={repo} active="builds" branchRoute repositoryId={id} title={["Builds"]} />;

  if (before !== null && !/^[1-9]\d{0,15}$/.test(before)) return <>{header}<ErrorView error={invalidAddress("The page of older builds starts at a build's number.")} /></>;
  const failed = repository.isError ? repository : builds.isError && !builds.data ? builds : null;
  if (failed) return <>{header}<ErrorView error={failed.error} onRetry={() => void failed.refetch()} /></>;
  if (!builds.data || id === undefined) return <>{header}<Loading label="Loading builds…" /></>;

  const data = builds.data, of = { server, repo, repositoryId: id }, setup = before === null ? data.setup : null;
  if (data.targets.length === 0 && data.builds.length === 0) {
    return (
      <>
        {header}
        <Empty>{before !== null ? "There are no older builds." : setup ? "Nothing is set up to be built yet. Add a target for each platform you want your game for." : "This repository isn't built by LoreHub. An administrator can set up builds for it."}</Empty>
        {setup && <AddTarget key="add" of={of} setup={setup} />}
      </>
    );
  }
  return (
    <>
      {header}
      {builds.isError && <div className="mb-4"><ErrorView error={builds.error} onRetry={() => void builds.refetch()}><p className="mt-1">What you see below was loaded earlier and may be out of date.</p></ErrorView></div>}
      {before === null && data.targets.length > 0 && (
        <section className="mb-6">
          <h2 className="mb-2 text-base font-semibold">Latest successful builds</h2>
          {!data.downloads && <p className="mb-3 text-sm text-muted">{DOWNLOADS_OFF}</p>}
          <div className="grid gap-4 md:grid-cols-2">
            {data.targets.map(t => <TargetCard key={t.target.id} of={of} shown={t} data={data} titles={titles} />)}
          </div>
        </section>
      )}
      {setup && <AddTarget key="add" of={of} setup={setup} />}
      <Box title={before === null ? "All builds" : "Older builds"} className="text-sm">
        {data.builds.length === 0 ? <p className="px-4 py-6 text-center text-muted">Nothing has been built yet.</p> : (
          <ul className="divide-y divide-line">{data.builds.map(b => <BuildRow key={b.id} of={of} build={b} data={data} titles={titles} />)}</ul>
        )}
      </Box>
      {(before !== null || data.next !== null) && (
        <nav className="mb-4 flex justify-center gap-2" aria-label="Pages of builds">
          {before !== null && <Button as={Link} to={routes.builds(server, repo)}>Newest builds</Button>}
          {data.next !== null && <Button as={Link} to={routes.builds(server, repo, data.next)}>Older builds</Button>}
        </nav>
      )}
      <p className="text-xs text-muted">{keptText(data.kept)}</p>
    </>
  );
}

/** For an owner: a button for a new target, while there is a platform left to add, and its form. Keyed, so that an open form stays when the first target appears above it. */
function AddTarget({ of, setup }: { of: BuildsOf; setup: BuildSetup }) {
  const [form, setForm] = useState<"never" | "open" | "closed">("never");
  const [note, setNote] = useState<string | null>(null);
  if (form === "open") return <div className="my-6 max-w-xl"><TargetForm of={of} setup={setup} target={null} onClose={saved => { setForm("closed"); setNote(saved); }} /></div>;
  if (setup.addable.length === 0 && note === null) return null;
  return (
    <div className="my-6 flex flex-wrap items-center gap-3">
      {setup.addable.length > 0 && <Button leadingVisual={PlusIcon} autoFocus={form === "closed"} onClick={() => { setNote(null); setForm("open"); }}>Add a build target</Button>}
      {note !== null && <span role="status" className="text-sm text-muted">{note}</span>}
    </div>
  );
}

/** A revision by its title, when it is known, and always by its id. */
function Revision({ of, revision, titles, className = "" }: { of: BuildsOf; revision: string; titles: Titles; className?: string }) {
  const known = titles.get(revision);
  return (
    <span className={`min-w-0 [overflow-wrap:anywhere] ${className}`}>
      {known && <><Link to={routes.revision(of.server, of.repo, revision)} className="font-medium text-fg hover:text-link hover:underline"><RevisionTitle revision={known} /></Link>{" "}</>}
      <span className="text-xs"><RevisionLink of={of} revision={revision} /></span>
    </span>
  );
}

const Checksum = ({ sha256 }: { sha256: string }) => <p className="mt-2 text-xs text-muted">SHA-256 <code className="font-mono break-all">{sha256}</code></p>;

function TargetCard({ of, shown: { target, lastSuccessful: last, newest }, data, titles }: { of: BuildsOf; shown: RepositoryBuilds["targets"][number]; data: RepositoryBuilds; titles: Titles }) {
  const [form, setForm] = useState<"never" | "open" | "closed">("never");
  const [note, setNote] = useState<string | null>(null);
  const { setup } = data, editable = setup?.editable.some(e => e.target === target.id) ?? false;
  if (form === "open" && setup) return <TargetForm of={of} setup={setup} target={target} onClose={saved => { setForm("closed"); setNote(saved); }} />;
  return (
    <section className="flex flex-col rounded-md border border-line p-4 text-sm" aria-label={`Builds for ${targetName(target)}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="text-base font-semibold break-words">{targetName(target)}</h3>
        <span className="text-xs text-muted">{targetDetail(target)}</span>
      </div>
      {last ? (
        <>
          <p className="mt-2"><Revision of={of} revision={last.revision} titles={titles} /></p>
          <p className="mt-1 text-muted">Built successfully <Ago at={lastChange(last)} />{newest?.id === last.id ? ". This is the newest build." : "."}</p>
          {last.earlierSettings && <p className="mt-1"><span className="font-medium">{madeWith(last)}.</span> {earlierNote(last, target)}</p>}
          <div className="mt-3"><PackageAction of={of} build={last} downloads={data.downloads} primary /></div>
          <Checksum sha256={last.package!.sha256} />
        </>
      ) : <p className="mt-2 text-muted">No successful build with a package yet.</p>}
      {newest && newest.id !== last?.id && (
        <div className={`mt-3 rounded-md border px-3 py-2 ${newest.state === "failed" ? "border-red-200 bg-red-50" : "border-line bg-subtle"}`}>
          <p className="flex flex-wrap items-center gap-x-2"><span>Newest build:</span> <BuildStatus build={newest} /> <span className="text-xs text-muted"><Ago at={lastChange(newest)} />{newest.earlierSettings && <> · {madeWith(newest)}, earlier settings</>}</span></p>
          <p className="mt-1"><Revision of={of} revision={newest.revision} titles={titles} /></p>
          {newest.message && <p className="mt-1">{newest.message}</p>}
          {newest.state === "failed" && <p className="mt-1"><Link to={routes.revision(of.server, of.repo, newest.revision)} className="text-link hover:underline">See why, and what changed since it worked</Link></p>}
        </div>
      )}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-3 text-xs text-muted">
        <span>{target.automatic ? "Builds every new head of" : "Builds on request, from"} <span className="font-medium text-fg">{visibleName(target.branch)}</span></span>
        {data.canManage && (
          <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {editable && <Button size="small" autoFocus={form === "closed"} onClick={() => { setNote(null); setForm("open"); }}>Change settings</Button>}
            <OwnerAction of={of} label="Build newest revision" work={buildNow(of, target.id)} />
          </span>
        )}
      </div>
      {setup && !editable && <p className="mt-2 text-xs text-muted">Only an administrator can change what this target builds.</p>}
      {note !== null && <p role="status" className="mt-2 text-xs text-muted">{note}</p>}
    </section>
  );
}

function BuildRow({ of, build, data, titles }: { of: BuildsOf; build: GameBuild; data: RepositoryBuilds; titles: Titles }) {
  const made = madeFor(build);
  const facts: ReactNode[] = [
    `${targetName(made)} · ${targetDetail(made)}`, build.earlierSettings ? "earlier settings" : null, triggerText(build), build.durationMs === null ? null : formatDuration(build.durationMs), <Ago key="when" at={lastChange(build)} />,
  ].filter(f => f !== null);
  const inUse = data.targets.some(t => t.target.id === build.targetId);
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-72">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5"><BuildStatus build={build} /> <Revision of={of} revision={build.revision} titles={titles} className="basis-full sm:basis-auto" /></p>
        <p className="mt-1 text-xs text-muted">{facts.map((f, i) => <span key={i}>{i > 0 && " · "}{f}</span>)}</p>
        {build.message && <p className="mt-1 text-xs">{build.message}</p>}
        {build.package && (
          <details className="mt-1 text-xs text-muted">
            <summary className="cursor-pointer">Checksum</summary>
            <Checksum sha256={build.package.sha256} />
          </details>
        )}
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        <PackageAction of={of} build={build} downloads={data.downloads} />
        <LogLink of={of} build={build} />
        {data.canManage && (isActiveBuild(build)
          ? !build.cancelRequested && <OwnerAction of={of} label="Cancel" work={async api => { await api.cancelBuild(of.server, of.repositoryId, build.id); return null; }} />
          : inUse && canRepeat(build) && <OwnerAction of={of} label={repeatLabel(build)} work={build.earlierSettings ? buildNow(of, build.targetId, build.revision) : async api => { await api.retryBuild(of.server, of.repositoryId, build.id); return null; }} />)}
      </div>
    </li>
  );
}
