/**
 * `/:server/:repo/blob/:rev?path=&branch=`: one file at a revision. Text (UTF-8, no NUL
 * bytes) is shown with line numbers; anything else shows its size and a download link.
 * The API refuses files over its size limit before reading them (too_large). Up to a second,
 * higher limit it still sends them to disk (`/download`, #83), and says when that is so.
 */
import { Link, useParams, useSearchParams } from "react-router";
import { Box, Breadcrumbs, PinNotice, RepoHeader } from "../components/Layout.tsx";
import { BidiWarning, DownloadBytes, LineNumberedText } from "../components/FileText.tsx";
import { RefBar } from "../components/RefBar.tsx";
import { ErrorView, invalidAddress, Loading, REVISION_FORM } from "../components/States.tsx";
import { ApiFailure, apiPaths, isRevisionHash } from "../lib/api.ts";
import { formatSize, shortHash } from "../lib/format.ts";
import { baseName, isValidPath, parentPath, routes } from "../lib/routes.ts";
import { decodeText, splitLines, visibleName } from "../lib/text.ts";
import { atTitle } from "../lib/title.ts";
import { useBlob } from "../queries.ts";
import { LinkButton } from "@primer/react";
import { DownloadIcon } from "@primer/octicons-react";

export function BlobPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const path = search.get("path") ?? "";
  const branch = search.get("branch");
  const valid = isRevisionHash(rev) && isValidPath(path, false);
  const blob = useBlob(server, repo, rev, path, valid);

  if (!valid) {
    return (
      <>
        <RepoHeader server={server} repo={repo} active="file" branch={branch} />
        <ErrorView error={invalidAddress(!isRevisionHash(rev) ? REVISION_FORM : "This address names no valid file path.")} />
      </>
    );
  }

  const name = baseName(path);
  let body;
  if (blob.isPending) body = <Loading label={`Reading ${visibleName(name)}…`} />;
  else if (blob.error instanceof ApiFailure && blob.error.reason === "downloadable") {
    body = (
      <Box
        header={<span className="text-sm text-muted">Too large to show</span>}
        // A plain link: the browser writes the bytes to disk as they arrive. The full revision id pins them.
        actions={<LinkButton href={apiPaths.download(server, repo, rev, path)} download={name} size="small" leadingVisual={DownloadIcon}>Download</LinkButton>}
      >
        <p className="px-4 py-8 text-center text-muted">{blob.error.message} Download it to view it.</p>
      </Box>
    );
  } else if (blob.isError) {
    body = (
      <ErrorView error={blob.error} onRetry={() => blob.refetch()}>
        {blob.error instanceof ApiFailure && blob.error.code === "not_a_file" && (
          <p className="mt-1"><Link to={routes.tree(server, repo, rev, path, branch)} className="underline">Open it as a folder</Link></p>
        )}
        {blob.error instanceof ApiFailure && blob.error.code === "path_not_found" && (
          <p className="mt-1"><Link to={routes.tree(server, repo, rev, parentPath(path), branch)} className="underline">Open the containing folder</Link></p>
        )}
      </ErrorView>
    );
  } else {
    const { bytes } = blob.data;
    const decoded = decodeText(bytes);
    const lines = decoded.kind === "text" && decoded.text !== "" ? splitLines(decoded.text).length : 0;
    body = (
      <Box
        header={<span className="text-sm text-muted">{decoded.kind === "text" ? `${lines} lines · ` : "Binary · "}{formatSize(bytes.byteLength)}</span>}
        // Keyed by file: a new file gets a new component, never the previous file's link.
        actions={<DownloadBytes key={JSON.stringify([rev, path])} bytes={bytes} fileName={name} />}
      >
        {decoded.kind === "text" ? (
          <>
            <div className="px-4 pt-3 empty:hidden"><BidiWarning text={decoded.text} /></div>
            {decoded.text === "" ? <p className="px-4 py-6 text-center text-muted">This file is empty.</p> : <LineNumberedText text={decoded.text} />}
          </>
        ) : (
          <p className="px-4 py-8 text-center text-muted">
            Binary file ({decoded.reason === "nul" ? "it contains NUL bytes" : "it is not valid UTF-8"}), {formatSize(bytes.byteLength)}. Download it to view it.
          </p>
        )}
      </Box>
    );
  }

  return (
    <>
      <RepoHeader server={server} repo={repo} active="file" rev={rev} branch={branch} repositoryId={blob.data?.repositoryId} title={[atTitle(visibleName(name), shortHash(rev))]} />
      <RefBar server={server} repo={repo} rev={rev} branch={branch} area="code">
        <div className="grow"><Breadcrumbs server={server} repo={repo} rev={rev} path={path} branch={branch} /></div>
        <LinkButton as={Link} to={routes.fileHistory(server, repo, rev, path, branch)} size="small" aria-label={`History of ${visibleName(name)}`}>History</LinkButton>
      </RefBar>
      <div className="mb-3"><PinNotice server={server} repo={repo} rev={rev} branch={branch} /></div>
      {body}
    </>
  );
}
