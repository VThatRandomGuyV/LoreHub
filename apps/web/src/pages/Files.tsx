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
 *   `branch` is context only.
 *
 * The README at the repository root is shown below the root listing as plain text
 * (decision B-4: no Markdown rendering in this first cut), and only when the listing has one.
 */
import { useNavigate, useParams, useSearchParams, Link } from "react-router";
import type { BranchSummary, TreeEntry } from "@lorehub/api-types";
import { BidiWarning } from "../components/FileText.tsx";
import { BranchIcon, ClockIcon, FileIcon, FolderIcon, LinkIcon } from "../components/Icons.tsx";
import { ActionList, ActionMenu, Button, Label, LinkButton } from "@primer/react";
import { Box, Breadcrumbs, PinNotice, RepoHeader } from "../components/Layout.tsx";
import { Empty, ErrorView, invalidAddress, Loading } from "../components/States.tsx";
import { ApiFailure, isRevisionHash } from "../lib/api.ts";
import { IdentityMismatchError } from "../lib/identity.ts";
import { formatSize } from "../lib/format.ts";
import { isValidPath, routes } from "../lib/routes.ts";
import { decodeText, visibleName } from "../lib/text.ts";
import { useBlob, useBranches, useRepository, useResolvedBranch, useTree, useVisit } from "../queries.ts";

/** A README larger than this is linked rather than shown inline. */
const README_INLINE_MAX = 512 * 1024;
const README = /^readme(\.md|\.markdown|\.txt)?$/i;

type RouteParams = { server: string; repo: string; rev?: string };

export function FilesAtBranch() {
  const { server, repo } = useParams() as RouteParams;
  const [search] = useSearchParams();
  const branchParam = search.get("branch");
  const path = search.get("path") ?? "";
  const visit = useVisit();
  const detail = useRepository(server, repo, visit);
  const name = branchParam ?? detail.data?.defaultBranch;
  // The head: one lookup of this branch, per visit. Never one lookup per listed branch.
  const resolved = useResolvedBranch(server, repo, name ?? "", visit, name !== undefined);
  // Only for the branch selector (F051).
  const branches = useBranches(server, repo, visit);

  const header = <RepoHeader server={server} repo={repo} active="files" branch={branchParam} repositoryId={detail.data?.id} />;
  if (!isValidPath(path, true)) return <>{header}<ErrorView error={invalidAddress(`"${visibleName(path)}" is not a valid folder path.`)} /></>;
  if (detail.isError && name === undefined) return <>{header}<ErrorView error={detail.error} onRetry={() => detail.refetch()} /></>;
  // As in FilesAtRevision: a changed identity seen by the auxiliary list replaces the view too.
  if (branches.error instanceof IdentityMismatchError) return <>{header}<ErrorView error={branches.error} /></>;
  if (resolved.isError) {
    const code = resolved.error instanceof ApiFailure ? resolved.error.code : null;
    const shown = visibleName(name!);
    // A branch can be created or receive its first revision at any moment: let the user ask again.
    const again = (
      <button type="button" onClick={() => resolved.refetch()} disabled={resolved.isFetching} className="mt-2 text-xs text-link hover:underline disabled:text-muted">
        {resolved.isFetching ? "Checking…" : "Check again"}
      </button>
    );
    if (code === "branch_empty") return <>{header}<Empty>The branch "{shown}" has no revisions yet. {again}</Empty></>;
    if (code === "branch_not_found") {
      // Only the lookup decides that the branch is missing. The branch list is not consulted:
      // it may be a stale shared read (an empty one included), so it can't prove that the
      // repository has no branches, and it never hides the recovery actions (F052).
      return (
        <>
          {header}
          <ErrorView error={new ApiFailure("branch_not_found", `The server has no branch named "${shown}".`, null)}>
            {branchParam !== null && <p className="mt-1"><Link to={routes.files(server, repo)} className="underline">Open the default branch</Link></p>}
            {again}
          </ErrorView>
        </>
      );
    }
    return <>{header}<ErrorView error={resolved.error} onRetry={() => resolved.refetch()} /></>;
  }
  if (detail.isError) return <>{header}<ErrorView error={detail.error} onRetry={() => detail.refetch()} /></>;
  if (detail.isPending || resolved.isPending) return <>{header}<Loading label="Resolving the branch…" /></>;

  return (
    <FilesView
      server={server} repo={repo} rev={resolved.data.revision} path={path} branch={resolved.data.branch}
      branches={branches.data?.branches ?? []} currentExists
      branchesError={branches.error} onRetryBranches={() => branches.refetch()}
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
        <ErrorView error={invalidAddress(!isRevisionHash(rev) ? "A revision must be a full 64-character lower-case hash." : `"${visibleName(path)}" is not a valid folder path.`)} />
      </>
    );
  }
  // The branch list is auxiliary here, but its errors are not ignored (F012): a changed
  // repository identity replaces the whole view (RepoGuard also does so for every page);
  // any other failure is shown next to the selector.
  if (branches.error instanceof IdentityMismatchError) {
    return <><RepoHeader server={server} repo={repo} active="files" branch={branch} /><ErrorView error={branches.error} /></>;
  }
  return (
    <FilesView
      server={server} repo={repo} rev={rev} path={path} branch={branch} branches={branches.data?.branches}
      branchesError={branches.error} onRetryBranches={() => branches.refetch()}
    />
  );
}

function FilesView({ server, repo, rev, path, branch, branches, currentExists, branchesError, onRetryBranches, latest, refreshing, onRefresh, description }: {
  server: string; repo: string; rev: string; path: string; branch: string | null; branches?: BranchSummary[];
  /** `branch` was resolved on the server: offer it even if the (possibly stale) list lacks it. */
  currentExists?: boolean;
  branchesError?: unknown; onRetryBranches?: () => void;
  latest?: boolean; refreshing?: boolean; onRefresh?: () => void; description?: string;
}) {
  const tree = useTree(server, repo, rev, path);
  const readme = path === "" ? tree.data?.entries.find(e => e.kind === "file" && README.test(e.name)) : undefined;

  return (
    <>
      <RepoHeader server={server} repo={repo} active="files" rev={rev} branch={branch} repositoryId={tree.data?.repositoryId} />
      {description && <p className="mb-4 text-base text-fg break-words">{visibleName(description)}</p>}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {branches && <BranchSelect server={server} repo={repo} branches={branches} current={branch} currentExists={currentExists} />}
        {branchesError != null && (
          <span role="alert" className="text-xs text-del">
            Branches could not be listed{branchesError instanceof ApiFailure ? ` (${branchesError.message})` : ""}.{" "}
            {onRetryBranches && <button type="button" onClick={onRetryBranches} className="underline">Try again</button>}
          </span>
        )}
        <div className="grow"><Breadcrumbs server={server} repo={repo} rev={rev} path={path} branch={branch} /></div>
        {onRefresh && (
          <Button onClick={onRefresh} disabled={refreshing}>
            {refreshing ? "Checking…" : "Check for newer revisions"}
          </Button>
        )}
      </div>

      <Box
        header={<PinNotice server={server} repo={repo} rev={rev} branch={branch} latest={latest} />}
        actions={<Link to={routes.history(server, repo, rev, null, branch)} className="flex items-center gap-1.5 text-sm font-semibold text-fg hover:text-link"><ClockIcon className="text-muted" />History</Link>}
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

/** GitHub's branch picker: a menu of the listed branches; choosing one opens its current head. */
function BranchSelect({ server, repo, branches, current, currentExists }: {
  server: string; repo: string; branches: BranchSummary[]; current: string | null; currentExists?: boolean;
}) {
  const navigate = useNavigate();
  const listed = current !== null && branches.some(b => b.name === current);
  const known = listed || (current !== null && currentExists === true);
  const names = known && !listed ? [...branches.map(b => b.name), current!] : branches.map(b => b.name);
  const isDefault = new Set(branches.filter(b => b.isDefault).map(b => b.name));
  return (
    <ActionMenu>
      <ActionMenu.Button leadingVisual={BranchIcon} aria-label={known ? `Branch: ${visibleName(current!)}` : "Choose a branch"} className="max-w-64">
        <span className="font-semibold">{known ? visibleName(current!) : "Choose a branch"}</span>
      </ActionMenu.Button>
      <ActionMenu.Overlay width="medium">
        <ActionList selectionVariant="single" aria-label="Branches">
          <ActionList.GroupHeading>Switch branches</ActionList.GroupHeading>
          {names.map(name => (
            <ActionList.Item key={name} selected={known && name === current} onSelect={() => navigate(routes.files(server, repo, name))}>
              {visibleName(name)}
              {isDefault.has(name) && <ActionList.TrailingVisual><Label variant="secondary">default</Label></ActionList.TrailingVisual>}
            </ActionList.Item>
          ))}
        </ActionList>
      </ActionMenu.Overlay>
    </ActionMenu>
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
