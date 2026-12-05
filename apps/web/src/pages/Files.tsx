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
import { Breadcrumbs, PinNotice, RepoHeader, Section } from "../components/Layout.tsx";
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
      <button type="button" onClick={() => resolved.refetch()} disabled={resolved.isFetching} className="mt-2 text-xs text-blue-700 hover:underline disabled:text-neutral-400">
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
      {description && <p className="mb-3 text-sm text-neutral-700 break-words">{visibleName(description)}</p>}
      <div className="mb-2 flex flex-wrap items-center gap-3">
        {branches && <BranchSelect server={server} repo={repo} branches={branches} current={branch} currentExists={currentExists} />}
        {branchesError != null && (
          <span role="alert" className="text-xs text-red-800">
            Branches could not be listed{branchesError instanceof ApiFailure ? ` (${branchesError.message})` : ""}.{" "}
            {onRetryBranches && <button type="button" onClick={onRetryBranches} className="underline">Try again</button>}
          </span>
        )}
        {onRefresh && (
          <button type="button" onClick={onRefresh} disabled={refreshing} className="text-xs text-blue-700 hover:underline disabled:text-neutral-400">
            {refreshing ? "Checking…" : "Check for newer revisions"}
          </button>
        )}
        <Link to={routes.history(server, repo, rev, null, branch)} className="text-xs text-blue-700 hover:underline">History from this revision</Link>
      </div>
      <PinNotice server={server} repo={repo} rev={rev} branch={branch} latest={latest} />
      <Breadcrumbs server={server} repo={repo} rev={rev} path={path} branch={branch} />

      {tree.isPending ? (
        <Loading label="Listing the folder…" />
      ) : tree.isError ? (
        <ErrorView error={tree.error} onRetry={() => tree.refetch()}>
          {tree.error instanceof ApiFailure && tree.error.code === "not_a_directory" && (
            <p className="mt-1"><Link to={routes.blob(server, repo, rev, path, branch)} className="underline">Open it as a file</Link></p>
          )}
        </ErrorView>
      ) : tree.data.entries.length === 0 ? (
        <Empty>This folder is empty.</Empty>
      ) : (
        <EntryTable server={server} repo={repo} rev={rev} branch={branch} entries={tree.data.entries} />
      )}

      {readme && <Readme server={server} repo={repo} rev={rev} branch={branch} entry={readme} />}
    </>
  );
}

function BranchSelect({ server, repo, branches, current, currentExists }: {
  server: string; repo: string; branches: BranchSummary[]; current: string | null; currentExists?: boolean;
}) {
  const navigate = useNavigate();
  const listed = current !== null && branches.some(b => b.name === current);
  const known = listed || (current !== null && currentExists === true);
  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="text-neutral-600">Branch</span>
      <select
        value={known ? current! : ""}
        onChange={e => navigate(routes.files(server, repo, e.target.value))}
        className="max-w-64 rounded border border-neutral-300 bg-white px-2 py-1"
      >
        {!known && <option value="" disabled>Choose a branch</option>}
        {branches.map(b => <option key={b.id} value={b.name}>{visibleName(b.name)}{b.isDefault ? " (default)" : ""}</option>)}
        {known && !listed && <option value={current!}>{visibleName(current!)}</option>}
      </select>
    </label>
  );
}

function EntryTable({ server, repo, rev, branch, entries }: { server: string; repo: string; rev: string; branch: string | null; entries: TreeEntry[] }) {
  return (
    <table className="w-full table-fixed overflow-hidden rounded-md border border-neutral-200 text-sm">
      <thead className="bg-neutral-50 text-left text-xs text-neutral-500">
        <tr>
          <th className="px-3 py-2 font-medium">Name</th>
          <th className="w-28 px-3 py-2 text-right font-medium">Size</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-neutral-200">
        {entries.map(e => (
          <tr key={e.path}>
            <td className="px-3 py-1.5 break-all">
              <span className="mr-2 inline-block w-4 text-center text-neutral-400" aria-hidden="true">{e.kind === "directory" ? "▸" : e.kind === "link" ? "↪" : "·"}</span>
              {e.kind === "directory" ? (
                <Link to={routes.tree(server, repo, rev, e.path, branch)} className="font-medium text-blue-700 hover:underline">{visibleName(e.name)}/</Link>
              ) : e.kind === "file" ? (
                <Link to={routes.blob(server, repo, rev, e.path, branch)} className="text-blue-700 hover:underline">{visibleName(e.name)}</Link>
              ) : (
                <span title="A Lore link entry; LoreHub does not follow links">{visibleName(e.name)} <span className="text-xs text-neutral-500">(link)</span></span>
              )}
            </td>
            <td className="px-3 py-1.5 text-right text-neutral-500 tabular-nums">{e.kind === "file" ? formatSize(e.size) : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Readme({ server, repo, rev, branch, entry }: { server: string; repo: string; rev: string; branch: string | null; entry: TreeEntry }) {
  const inline = entry.size <= README_INLINE_MAX;
  const blob = useBlob(server, repo, rev, entry.path, inline);
  const link = <Link to={routes.blob(server, repo, rev, entry.path, branch)} className="text-xs text-blue-700 hover:underline">Open file</Link>;
  let body;
  if (!inline) body = <Empty>{visibleName(entry.name)} is {formatSize(entry.size)}, too large to show here.</Empty>;
  else if (blob.isPending) body = <Loading label={`Reading ${visibleName(entry.name)}…`} />;
  else if (blob.isError) body = <ErrorView error={blob.error} onRetry={() => blob.refetch()} />;
  else {
    const decoded = decodeText(blob.data.bytes);
    body = decoded.kind === "text" ? (
      // Plain text: repository content is never interpreted as HTML or Markdown here.
      <>
        <BidiWarning text={decoded.text} />
        <pre className="overflow-x-auto rounded-md border border-neutral-200 bg-neutral-50 p-4 text-sm whitespace-pre-wrap break-words">{decoded.text}</pre>
      </>
    ) : (
      <Empty>{visibleName(entry.name)} is not UTF-8 text.</Empty>
    );
  }
  return <div className="mt-6"><Section title={visibleName(entry.name)} actions={link}>{body}</Section></div>;
}
