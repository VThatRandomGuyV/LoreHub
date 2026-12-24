/**
 * Folder browsing.
 *
 * - `/:server/:repo?branch=&path=`: a branch (the default branch when none is given) is
 *   resolved to the server's current head through `/resolve`, a single-branch lookup, on
 *   every visit: each navigation into this view (a link, "latest on <branch>", the branch
 *   selector, back or forward) asks the server again (F011). Within the visit the head is
 *   fixed: nothing refetches it except "Check for newer revisions", which resolves it again.
 *   The listing is read by that hash, and every link on the page is pinned to it.
 *   `/branches` only fills the branch selector: a Lore 0.15 server may answer the list from
 *   a read up to about a second old, so its heads are never used for navigation, and a
 *   branch it doesn't list yet still opens (F051).
 * - `/:server/:repo/tree/:rev?path=&branch=`: the same view pinned to a revision hash;
 *   `branch` is context only. The ref bar (components/RefBar.tsx) resolves that branch once per
 *   visit only to say whether the revision is its current head; the listing never changes.
 *
 * The README at the repository root is shown below the root listing as plain text
 * (decision B-4: no Markdown rendering in this first cut), and only when the listing has one.
 */
import { useParams, useSearchParams, Link } from "react-router";
import type { TreeEntry } from "@lorehub/api-types";
import { branchHeadProblem, useBranchHead } from "../components/BranchHead.tsx";
import { BidiWarning } from "../components/FileText.tsx";
import { ClockIcon, FileIcon, FolderIcon, LinkIcon } from "../components/Icons.tsx";
import { Button, LinkButton } from "@primer/react";
import { Box, Breadcrumbs, PinNotice, RepoHeader } from "../components/Layout.tsx";
import { RefBar } from "../components/RefBar.tsx";
import { ErrorView, invalidAddress, Loading, REVISION_FORM } from "../components/States.tsx";
import { ApiFailure, isRevisionHash } from "../lib/api.ts";
import { IdentityMismatchError } from "../lib/identity.ts";
import { formatSize, shortHash } from "../lib/format.ts";
import { baseName, isValidPath, routes } from "../lib/routes.ts";
import { decodeText, visibleName } from "../lib/text.ts";
import { atTitle } from "../lib/title.ts";
import { useBlob, useBranches, useTree, useVisit } from "../queries.ts";

/** A README larger than this is linked rather than shown inline. */
const README_INLINE_MAX = 512 * 1024;
const README = /^readme(\.md|\.markdown|\.txt)?$/i;

type RouteParams = { server: string; repo: string; rev?: string };

export function FilesAtBranch() {
  const { server, repo } = useParams() as RouteParams;
  const [search] = useSearchParams();
  const path = search.get("path") ?? "";
  const head = useBranchHead(server, repo);
  const { branchParam, detail, resolved, visit } = head;
  // Only for the branch selector (F051).
  const branches = useBranches(server, repo, visit);

  const header = <RepoHeader server={server} repo={repo} active="files" branch={branchParam} branchRoute repositoryId={detail.data?.id} />;
  if (!isValidPath(path, true)) return <>{header}<ErrorView error={invalidAddress(`"${visibleName(path)}" is not a valid folder path.`)} /></>;
  // As in FilesAtRevision: a changed identity seen by the auxiliary list replaces the view too.
  if (branches.error instanceof IdentityMismatchError) return <>{header}<ErrorView error={branches.error} /></>;
  const problem = branchHeadProblem(server, repo, "code", head, header);
  if (problem !== null || !resolved.data || !detail.data) return problem;

  return (
    <FilesView
      server={server} repo={repo} rev={resolved.data.revision} path={path} branch={resolved.data.branch}
      latest refreshing={resolved.isFetching}
      onRefresh={() => { void resolved.refetch(); void branches.refetch(); }}
      description={detail.data.description}
    />
  );
}

export function FilesAtRevision() {
  const { server, repo, rev } = useParams() as Required<RouteParams>;
  const [search] = useSearchParams();
  const branch = search.get("branch");
  const path = search.get("path") ?? "";
  // Only for the branch selector: the listing is read by `rev`, whatever the branches say now.
  const branches = useBranches(server, repo, useVisit());

  if (!isRevisionHash(rev) || !isValidPath(path, true)) {
    return (
      <>
        <RepoHeader server={server} repo={repo} active="files" branch={branch} />
        <ErrorView error={invalidAddress(!isRevisionHash(rev) ? REVISION_FORM : `"${visibleName(path)}" is not a valid folder path.`)} />
      </>
    );
  }
  // The branch list is auxiliary here, but its errors are not ignored (F012): a changed
  // repository identity replaces the whole view (RepoGuard also does so for every page);
  // any other failure is shown next to the selector.
  if (branches.error instanceof IdentityMismatchError) {
    return <><RepoHeader server={server} repo={repo} active="files" branch={branch} /><ErrorView error={branches.error} /></>;
  }
  return <FilesView server={server} repo={repo} rev={rev} path={path} branch={branch} />;
}

function FilesView({ server, repo, rev, path, branch, latest, refreshing, onRefresh, description }: {
  server: string; repo: string; rev: string; path: string; branch: string | null;
  /** A branch route: `rev` is the head of `branch`, resolved on this visit. */
  latest?: boolean; refreshing?: boolean; onRefresh?: () => void; description?: string;
}) {
  const tree = useTree(server, repo, rev, path);
  const readme = path === "" ? tree.data?.entries.find(e => e.kind === "file" && README.test(e.name)) : undefined;

  return (
    <>
      <RepoHeader server={server} repo={repo} active="files" rev={rev} branch={branch} repositoryId={tree.data?.repositoryId}
        title={[atTitle(visibleName(baseName(path)), latest && branch !== null ? visibleName(branch) : shortHash(rev))]} />
      {description && <p className="mb-4 text-base text-fg break-words">{visibleName(description)}</p>}
      <RefBar server={server} repo={repo} rev={rev} branch={branch} following={latest} area="code">
        <div className="grow"><Breadcrumbs server={server} repo={repo} rev={rev} path={path} branch={branch} /></div>
        {onRefresh && (
          <Button onClick={onRefresh} disabled={refreshing}>
            {refreshing ? "Checking…" : "Check for newer revisions"}
          </Button>
        )}
      </RefBar>

      <Box
        header={<PinNotice server={server} repo={repo} rev={rev} branch={branch} latest={latest} />}
        actions={(
          <Link
            to={path === "" ? routes.history(server, repo, rev, null, branch) : routes.fileHistory(server, repo, rev, path, branch)}
            aria-label={path === "" ? undefined : `History of ${visibleName(baseName(path))}`}
            className="flex items-center gap-1.5 text-sm font-semibold text-fg hover:text-link"
          >
            <ClockIcon className="text-muted" />History
          </Link>
        )}
      >
        {tree.isPending ? (
          <div className="px-4"><Loading label="Listing the folder…" /></div>
        ) : tree.isError ? (
          <div className="p-4">
            <ErrorView error={tree.error} onRetry={() => tree.refetch()}>
              {tree.error instanceof ApiFailure && tree.error.code === "not_a_directory" && (
                <p className="mt-1"><Link to={routes.blob(server, repo, rev, path, branch)} className="underline">Open it as a file</Link></p>
              )}
            </ErrorView>
          </div>
        ) : tree.data.entries.length === 0 ? (
          <p className="px-4 py-6 text-center text-muted">This folder is empty.</p>
        ) : (
          <EntryTable server={server} repo={repo} rev={rev} branch={branch} entries={tree.data.entries} />
        )}
      </Box>

      {readme && <Readme server={server} repo={repo} rev={rev} branch={branch} entry={readme} />}
    </>
  );
}

function EntryTable({ server, repo, rev, branch, entries }: { server: string; repo: string; rev: string; branch: string | null; entries: TreeEntry[] }) {
  return (
    <table className="w-full table-fixed text-sm">
      <thead className="sr-only">
        <tr><th>Name</th><th>Size</th></tr>
      </thead>
      <tbody className="divide-y divide-line">
        {entries.map(e => (
          <tr key={e.path} className="hover:bg-subtle">
            <td className="px-4 py-2 break-all">
              <span className="flex items-center gap-3">
                {e.kind === "directory" ? <FolderIcon /> : e.kind === "link" ? <LinkIcon className="text-muted" /> : <FileIcon className="text-muted" />}
                {e.kind === "directory" ? (
                  <Link to={routes.tree(server, repo, rev, e.path, branch)} className="text-fg hover:text-link hover:underline">{visibleName(e.name)}</Link>
                ) : e.kind === "file" ? (
                  <Link to={routes.blob(server, repo, rev, e.path, branch)} className="text-fg hover:text-link hover:underline">{visibleName(e.name)}</Link>
                ) : (
                  <span title="A Lore link entry; LoreHub does not follow links">{visibleName(e.name)} <span className="text-xs text-muted">(link)</span></span>
                )}
              </span>
            </td>
            <td className="w-28 px-4 py-2 text-right text-muted tabular-nums">{e.kind === "file" ? formatSize(e.size) : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Readme({ server, repo, rev, branch, entry }: { server: string; repo: string; rev: string; branch: string | null; entry: TreeEntry }) {
  const inline = entry.size <= README_INLINE_MAX;
  const blob = useBlob(server, repo, rev, entry.path, inline);
  const link = <LinkButton as={Link} to={routes.blob(server, repo, rev, entry.path, branch)} size="small">Open file</LinkButton>;
  let body;
  if (!inline) body = <p className="p-4 text-muted">{visibleName(entry.name)} is {formatSize(entry.size)}, too large to show here.</p>;
  else if (blob.isPending) body = <div className="px-4"><Loading label={`Reading ${visibleName(entry.name)}…`} /></div>;
  else if (blob.isError) body = <div className="p-4"><ErrorView error={blob.error} onRetry={() => blob.refetch()} /></div>;
  else {
    const decoded = decodeText(blob.data.bytes);
    body = decoded.kind === "text" ? (
      // Plain text: repository content is never interpreted as HTML or Markdown here.
      <div className="p-6">
        <BidiWarning text={decoded.text} />
        <pre className="overflow-x-auto text-sm whitespace-pre-wrap break-words">{decoded.text}</pre>
      </div>
    ) : (
      <p className="p-4 text-muted">{visibleName(entry.name)} is not UTF-8 text.</p>
    );
  }
  return <Box header={<h2 className="flex items-center gap-2 text-sm font-semibold"><FileIcon className="text-muted" />{visibleName(entry.name)}</h2>} actions={link}>{body}</Box>;
}
