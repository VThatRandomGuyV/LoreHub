/**
 * Wraps every page of one repository (F012). While an identity conflict is recorded for the
 * repository, by any request on any page, the page's content (cached or not) is replaced
 * by the conflict and its start-over actions. Nothing of either repository is shown next
 * to the other.
 */
import { Outlet, useParams } from "react-router";
import { RepoHeader } from "./Layout.tsx";
import { IdentityMismatch } from "./States.tsx";
import { useIdentityConflict } from "../queries.ts";

export function RepoGuard() {
  const { server, repo } = useParams() as { server: string; repo: string };
  const conflict = useIdentityConflict(server, repo);
  if (conflict) {
    return (
      <>
        <RepoHeader server={server} repo={repo} active="files" />
        <IdentityMismatch error={conflict} />
      </>
    );
  }
  return <Outlet />;
}
