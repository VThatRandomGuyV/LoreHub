/**
 * `/:server/:repo/file-history/:rev?path=&from=&at=&branch=`: the revisions that changed one file
 * (W6), or anything in one folder (#83), newest first, up to `rev`. Each entry opens its revision,
 * a file's at the file's change.
 *
 * The list is Lore's own history of the path. What it can't show is said where it happens: a
 * separate earlier file at the same path, a merge listed as one change, and why the list ends
 * (lib/filehistory.ts). An older page is addressed by the revision and path it starts at (`from`,
 * `at`: the file may have had another path by then); `rev` and `path` stay what the reader opened.
 */
import { Link, useParams, useSearchParams } from "react-router";
import { Button, ButtonGroup, LinkButton } from "@primer/react";
import { FileDirectoryIcon, FileIcon } from "@primer/octicons-react";
import type { FileHistoryEntry } from "@lorehub/api-types";
import { FileTypeIcon, StatusMark, typeTitle } from "../components/FileType.tsx";
import { FolderIcon } from "../components/Icons.tsx";
import { RepoHeader } from "../components/Layout.tsx";
import { RefBar, usePageRef } from "../components/RefBar.tsx";
import { RevisionList } from "../components/RevisionList.tsx";
import { ErrorView, invalidAddress, Loading, REVISION_FORM } from "../components/States.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { aboutMerges, EARLIER_ONE, endOfHistory, fileAt, kindAt, mergeGap, nounOf, startsOverAt } from "../lib/filehistory.ts";
import { classifyFile } from "../lib/filetypes.ts";
import { shortHash } from "../lib/format.ts";
import { baseName, isValidPath, routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useFileHistory } from "../queries.ts";

export function FileHistoryPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const path = search.get("path") ?? "";
  const branch = search.get("branch");
  const from = search.get("from"), at = search.get("at");
  const older = from !== null || at !== null;
  if (!isRevisionHash(rev) || !isValidPath(path, false) || (older && !(from !== null && at !== null && isRevisionHash(from) && isValidPath(at, false)))) {
    return (
      <>
        <RepoHeader server={server} repo={repo} active="history" branch={branch} />
        <ErrorView error={invalidAddress(!isRevisionHash(rev) ? REVISION_FORM : "This address names no valid path.")} />
      </>
    );
  }
  return <FileHistoryView server={server} repo={repo} rev={rev} path={path} branch={branch} older={older ? { revision: from!, path: at! } : null} />;
}

function FileHistoryView({ server, repo, rev, path, branch, older }: {
  server: string; repo: string; rev: string; path: string; branch: string | null; older: { revision: string; path: string } | null;
}) {
  const start = older ?? { revision: rev, path };
  const history = useFileHistory(server, repo, start.revision, start.path);
  const { state } = usePageRef(server, repo, rev, branch, false);
  const type = classifyFile(path);
  const page = history.data;
  // What `path` is, and whether it is there at `rev`, is the first page's to say: the same read on
  // that page, and on an older one its cached answer, or one more read when the address was opened directly.
  const first = useFileHistory(server, repo, rev, path).data;
  const file = fileAt(first?.entries[0], path);
  const kind = (page ?? first)?.pathKind;
  const noun = nounOf(kind);
  const folder = noun === "folder";
  // The oldest entry shown, and the opened path, may each have been the other kind.
  const oldest = page ? nounOf(kindAt(page, page.entries.length - 1)) : noun;
  const opened = nounOf(first?.pathKind);
  const end = page ? endOfHistory(page, oldest) : null;

  const row = (e: FileHistoryEntry, i: number) => {
    // An earlier one at the path may have been the other kind: no link then that only one of them has.
    const one = nounOf(page && kindAt(page, i));
    const gap = mergeGap(e, one);
    const relocated = e.previousPath !== undefined;
    const at = e.revision.revision;
    return {
      revision: e.revision,
      // A folder is no entry of the revision's list of changes, so there is none to open there.
      to: routes.revision(server, repo, at, branch, one === "file" ? e.path : null),
      open: e.kind === "removed" || one === "file or folder" ? null
        : one === "folder" ? { to: routes.tree(server, repo, at, e.path, branch), icon: FileDirectoryIcon, label: "Browse the folder at this revision" }
        : { to: routes.blob(server, repo, at, e.path, branch), icon: FileIcon, label: "View the file at this revision" },
      detail: (
        <div className="mt-1 text-xs text-muted">
          <p className="flex flex-wrap items-center gap-x-2">
            {e.kind !== "modified" ? <StatusMark kind={e.kind} /> : one !== "folder" && <span>Modified</span>}
            {(relocated || e.path !== path) && (
              <span className="min-w-0 font-mono break-all">{relocated && <>{visibleName(e.previousPath!)} → </>}{visibleName(e.path)}</span>
            )}
          </p>
          {gap && (
            <p className="mt-1">
              {gap.text}
              {gap.branch && <>{" "}<Link to={routes.fileHistory(server, repo, gap.branch, e.path, branch)} className="text-link hover:underline">History on the merged branch</Link></>}
            </p>
          )}
        </div>
      ),
      after: page && startsOverAt(page, i) ? EARLIER_ONE : null,
    };
  };

  return (
    <>
      <RepoHeader server={server} repo={repo} active="history" rev={rev} branch={branch} repositoryId={page?.repositoryId} title={[`History of ${visibleName(baseName(path))}`]} />
      <RefBar server={server} repo={repo} rev={rev} branch={branch} area="commits" latestTo={head => routes.fileHistory(server, repo, head, path, branch)}>
        <h1 className="flex min-w-0 grow items-start gap-2 text-base">
          {folder ? <span className="inline-flex pt-1"><FolderIcon /></span> : <span title={typeTitle(type)} className="inline-flex pt-1"><FileTypeIcon type={type} /></span>}
          <span className="min-w-0 break-all">History of <span className="font-mono text-sm font-semibold">{visibleName(path)}</span></span>
        </h1>
        {file?.state === "present" && (first?.pathKind === "directory"
          ? <LinkButton as={Link} to={routes.tree(server, repo, rev, path, branch)} size="small">View folder</LinkButton>
          : <LinkButton as={Link} to={routes.blob(server, repo, rev, path, branch)} size="small">View file</LinkButton>)}
      </RefBar>
      <p className="mb-4 text-sm text-muted">
        Revisions that changed {folder ? "anything in this folder" : kind ? "this file" : "this path"}, up to{" "}
        <Link to={routes.revision(server, repo, rev, branch)} className="font-mono text-fg hover:text-link hover:underline" title={rev}>{shortHash(rev)}</Link>
        {state.kind === "pinned" && state.atHead ? <>, the latest on {visibleName(state.branch!)}.</> : ". Later changes aren't listed."}
        {file?.state === "removed" && <> The {opened} was removed{opened !== "file" && " or moved away"} in #{file.number}.</>}
        {file?.state === "moved" && (
          <> The {opened} was moved in #{file.number}; later changes are in the <Link to={routes.fileHistory(server, repo, rev, file.to, branch)} className="text-link hover:underline">history of <span className="font-mono break-all">{visibleName(file.to)}</span></Link>.</>
        )}
        {older && <> Older changes, from <span className="font-mono" title={older.revision}>{shortHash(older.revision)}</span>.</>}
      </p>
      {history.isPending ? <Loading label="Loading the history…" />
        : history.isError ? <ErrorView error={history.error} onRetry={() => history.refetch()} />
        : <RevisionList title="Changes" rows={history.data.entries.map(row)} />}
      {end && (
        <p role="note" className={`mb-4 text-sm ${end.gap ? "rounded-md border border-chg/40 bg-chg-soft px-4 py-3 text-fg" : "text-muted"}`}>{end.text}</p>
      )}
      {page && aboutMerges(page.entries, oldest).map(t => <p key={t} className="mb-2 text-xs text-muted">{t}</p>)}
      {page?.next && <p className="mb-2 text-center text-sm text-muted">This {nounOf(kindAt(page, page.entries.length))} has older changes.</p>}
      <nav className="mt-2 flex justify-center" aria-label="History pages">
        <ButtonGroup>
          {older && <Button as={Link} to={routes.fileHistory(server, repo, rev, path, branch)}>Newest</Button>}
          {page?.next && <Button as={Link} to={routes.fileHistory(server, repo, rev, path, branch, page.next)}>Older</Button>}
        </ButtonGroup>
      </nav>
    </>
  );
}
