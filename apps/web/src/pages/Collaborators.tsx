/**
 * `/:server/:repo/collaborators`: who can view a repository in LoreHub, for its owners
 * (self-service S1; docs/access-control.md).
 *
 * The repository's id comes from the server's repository list, which also says whether the
 * person owns it; every request after that is addressed by the id. Owners add read
 * collaborators by the email those people signed in with, and remove them. Owners themselves are
 * changed only by the administrator, so they have no remove button here. The list shows explicit
 * grants only; community access, when on, is separate and stays after a grant is removed (F098).
 * The page says plainly that this is LoreHub's own permission, not Lore CLI access (SS-2).
 */
import { useState, type FormEvent } from "react";
import { useParams } from "react-router";
import { Banner, Button, FormControl, Label, TextInput } from "@primer/react";
import type { Collaborator } from "@lorehub/api-types";
import { Box, RepoHeader } from "../components/Layout.tsx";
import { Empty, ErrorView, Loading } from "../components/States.tsx";
import { PRIVACY_NOTICE, plausibleEmail, removalMessage } from "../lib/access.ts";
import { automaticReportsMessage } from "../lib/provisioning.ts";
import { visibleName } from "../lib/text.ts";
import { useApi, useCollaborators, useRepositories } from "../queries.ts";

export function CollaboratorsPage() {
  const { server, repo } = useParams() as { server: string; repo: string };
  const repos = useRepositories(server);
  const entry = repos.data?.find(r => r.name === repo);
  const owner = entry?.access === "owner";
  const collaborators = useCollaborators(server, owner ? entry.id : undefined);
  const header = <RepoHeader server={server} repo={repo} active="access" repositoryId={entry?.id} title={["Access"]} />;

  if (repos.isPending) return <>{header}<Loading label="Loading…" /></>;
  if (repos.isError) return <>{header}<ErrorView error={repos.error} onRetry={() => repos.refetch()} /></>;
  if (!entry || !owner) {
    return (
      <>
        {header}
        <Empty>Only the repository's owners manage who can view it in LoreHub. Ask an owner, or a LoreHub administrator.</Empty>
      </>
    );
  }
  return (
    <>
      {header}
      <h2 className="mb-2 text-xl font-semibold">Who can view this repository</h2>
      <p className="mb-4 text-sm text-muted">{PRIVACY_NOTICE}</p>
      {collaborators.isPending ? (
        <Loading label="Loading collaborators…" />
      ) : collaborators.isError ? (
        <ErrorView error={collaborators.error} onRetry={() => collaborators.refetch()} />
      ) : (
        <>
          {automaticReportsMessage(collaborators.data.automaticReports).tone === "attention" && (
            <Banner variant="warning" className="mb-4" title="Automatic reports" hideTitle description={automaticReportsMessage(collaborators.data.automaticReports).text} />
          )}
          {collaborators.data.community && (
            <Banner variant="info" className="mb-4" title="Community repository" hideTitle
              description="This is a community repository: every signed-in person can view it, whatever you change here. Ask the administrator to change that." />
          )}
          <Manage server={server} repositoryId={entry.id} list={collaborators.data.collaborators} community={collaborators.data.community} onChanged={() => collaborators.refetch()} />
        </>
      )}
    </>
  );
}

function Manage({ server, repositoryId, list, community, onChanged }: { server: string; repositoryId: string; list: Collaborator[]; community: boolean; onChanged: () => unknown }) {
  const api = useApi();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      setDone(await work());
      await onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    const value = email.trim();
    if (!plausibleEmail(value)) {
      setError(null);
      setDone("Enter the email address the person signs in to LoreHub with.");
      return;
    }
    void run(async () => {
      const change = await api.addCollaborator(server, repositoryId, value);
      setEmail("");
      return `${display(change.collaborator)} can view this repository in LoreHub.`;
    });
  };
  const remove = (c: Collaborator) => run(async () => {
    await api.removeCollaborator(server, repositoryId, c);
    return removalMessage(display(c), community);
  });

  return (
    <>
      <Box title="People with explicit access">
        {community && (
          <p className="border-b border-line px-4 py-2 text-xs text-muted">
            Owners and people added here. As a community repository, it can also be viewed by every signed-in person, who are not listed.
          </p>
        )}
        {list.length === 0 ? (
          <div className="p-4"><Empty>Nobody has explicit access.</Empty></div>
        ) : (
          <ul className="divide-y divide-line">
            {list.map(c => (
              <li key={`${c.issuer} ${c.subject}`} className="flex items-center justify-between gap-4 px-4 py-3">
                <span className="min-w-0 break-all text-sm">
                  {display(c)}
                  {c.email === null && <span className="ml-2 text-xs text-muted">(no email recorded)</span>}
                </span>
                {c.role === "owner" ? (
                  <Label variant="primary" title="Owners are changed by the administrator">Owner</Label>
                ) : (
                  <span className="flex items-center gap-3">
                    <Label variant="secondary" title="An explicit read grant">Read grant</Label>
                    <Button size="small" variant="danger" disabled={busy} onClick={() => void remove(c)}>Remove</Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Box>
      <Box title="Add a person">
        <form className="flex flex-wrap items-end gap-2 p-4" onSubmit={add}>
          <FormControl>
            <FormControl.Label>Email they sign in with</FormControl.Label>
            <TextInput type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="name@example.com" disabled={busy} />
            <FormControl.Caption>They must have opened LoreHub once. They can view the repository in LoreHub; they can't change it.</FormControl.Caption>
          </FormControl>
          <Button type="submit" variant="primary" disabled={busy || email.trim() === ""}>{busy ? "Saving…" : "Add"}</Button>
        </form>
      </Box>
      <div aria-live="polite">
        {done && <p className="mb-4 text-sm">{done}</p>}
        {error !== null && <ErrorView error={error} />}
      </div>
    </>
  );
}

function display(c: Collaborator): string {
  return visibleName(c.email ?? c.subject);
}
