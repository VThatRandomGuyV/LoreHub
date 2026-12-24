/**
 * `/new?server=`: create a repository through LoreHub (self-service S2;
 * docs/repository-provisioning.md), for people the administrator allowed to create on a server.
 *
 * The person is made its owner when it is created (private in LoreHub until shared). When the server is
 * slow, the API answers that the repository is still being created; the page then asks every
 * 3 s, one request at a time, until the request ends (LoreHub finishes it in the background
 * also when the page is closed). The name is checked here only to catch typos; the API decides.
 */
import { useEffect, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router";
import { Banner, Button, FormControl, Select, Textarea, TextInput } from "@primer/react";
import type { AutomaticReports, ProvisioningSummary } from "@lorehub/api-types";
import { Box, linkText, useTitle } from "../components/Layout.tsx";
import { Empty, ErrorView, Loading } from "../components/States.tsx";
import { PRIVACY_NOTICE } from "../lib/access.ts";
import { MAX_DESCRIPTION_LENGTH, MAX_NAME_LENGTH, automaticReportsMessage, nameProblem, provisioningMessage } from "../lib/provisioning.ts";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useApi, useServers } from "../queries.ts";

const POLL_MS = 3000;

type Outcome = { kind: "created"; server: string; name: string; automaticReports: AutomaticReports } | { kind: "request"; request: ProvisioningSummary };

export function NewRepositoryPage() {
  useTitle("New repository");
  const servers = useServers();
  const [params] = useSearchParams();
  if (servers.isPending) return <Loading label="Loading servers…" />;
  if (servers.isError) return <ErrorView error={servers.error} onRetry={() => servers.refetch()} />;
  const creatable = servers.data.filter(s => s.canCreate);
  if (creatable.length === 0) {
    return <Empty>You can't create repositories through LoreHub. Ask your LoreHub administrator if you need to.</Empty>;
  }
  const wanted = params.get("server");
  const initial = creatable.some(s => s.id === wanted) ? wanted! : creatable[0]!.id;
  return <CreateForm servers={creatable.map(s => ({ id: s.id, label: s.label }))} initial={initial} />;
}

function CreateForm({ servers, initial }: { servers: Array<{ id: string; label: string }>; initial: string }) {
  const api = useApi();
  const [server, setServer] = useState(initial);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = name.trim();
    const p = nameProblem(value);
    setProblem(p);
    setError(null);
    if (p) return;
    setBusy(true);
    try {
      const answer = await api.createRepository(server, value, description.trim());
      setOutcome(answer.kind === "created"
        ? { kind: "created", server, name: answer.repository.name, automaticReports: answer.automaticReports }
        : { kind: "request", request: answer.provisioning });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (outcome) return <Result outcome={outcome} onAgain={() => { setOutcome(null); setName(""); setDescription(""); }} />;

  return (
    <>
      <h1 className="mb-2 text-2xl font-semibold">New repository</h1>
      <p className="mb-4 text-sm text-muted">You will be its owner. {PRIVACY_NOTICE}</p>
      <Box title="Repository">
        <form className="flex flex-col gap-4 p-4" onSubmit={e => void submit(e)}>
          {servers.length > 1 && (
            <FormControl>
              <FormControl.Label>Server</FormControl.Label>
              <Select value={server} onChange={e => setServer(e.target.value)} disabled={busy}>
                {servers.map(s => <Select.Option key={s.id} value={s.id}>{`${visibleName(s.label)} (${visibleName(s.id)})`}</Select.Option>)}
              </Select>
            </FormControl>
          )}
          {servers.length === 1 && <p className="text-sm">Server: <strong>{visibleName(servers[0]!.label)}</strong> <span className="text-muted">({visibleName(servers[0]!.id)})</span></p>}
          <FormControl required>
            <FormControl.Label>Name</FormControl.Label>
            <TextInput value={name} maxLength={MAX_NAME_LENGTH} onChange={e => { setName(e.target.value); setProblem(null); }} disabled={busy} />
            {problem
              ? <FormControl.Validation variant="error">{problem}</FormControl.Validation>
              : <FormControl.Caption>Letters, digits, '.', '_' and '-'. The name is shared by everyone on this server.</FormControl.Caption>}
          </FormControl>
          <FormControl>
            <FormControl.Label>Description (optional)</FormControl.Label>
            <Textarea value={description} maxLength={MAX_DESCRIPTION_LENGTH} onChange={e => setDescription(e.target.value)} disabled={busy} block />
          </FormControl>
          <div><Button type="submit" variant="primary" disabled={busy || name.trim() === ""}>{busy ? "Creating…" : "Create repository"}</Button></div>
        </form>
      </Box>
      <div aria-live="polite">{error !== null && <ErrorView error={error} />}</div>
    </>
  );
}

function Result({ outcome, onAgain }: { outcome: Outcome; onAgain: () => void }) {
  const api = useApi();
  const [request, setRequest] = useState(outcome.kind === "request" ? outcome.request : null);
  const [pollError, setPollError] = useState<unknown>(null);

  // Asks again while the request is pending, one request at a time; stops when the page goes.
  useEffect(() => {
    if (request?.state !== "pending") return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.provisioning(request.id, controller.signal).then(next => { setPollError(null); setRequest(next); }, e => {
        if (controller.signal.aborted) return;
        setPollError(e);
        setRequest({ ...request }); // a new object: ask again after the next interval
      });
    }, POLL_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, request]);

  const server = outcome.kind === "created" ? outcome.server : request!.server;
  const created = outcome.kind === "created" ? outcome.name : request!.state === "complete" ? request!.name : null;
  const message = outcome.kind === "created"
    ? provisioningMessage({ name: outcome.name, state: "complete" })
    : provisioningMessage(request!);
  const variant = created ? "success" : request?.state === "pending" ? "info" : "critical";
  // S3: whether its pushes get reports automatically (only once created).
  const reports = outcome.kind === "created" ? outcome.automaticReports : request?.automaticReports;
  const reportsNote = created && reports ? automaticReportsMessage(reports) : null;

  return (
    <>
      <h1 className="mb-4 text-2xl font-semibold">New repository</h1>
      <Banner variant={variant} title={created ? "Created" : request?.state === "pending" ? "Still being created" : "Not created"} hideTitle description={visibleName(message)} className="mb-4" />
      {reportsNote && (
        <Banner variant={reportsNote.tone === "success" ? "info" : "warning"} title="Automatic reports" hideTitle description={reportsNote.text} className="mb-4" />
      )}
      {pollError !== null && <ErrorView error={pollError} />}
      <p className="flex gap-4 text-sm">
        {created && <Link className={linkText} to={routes.collaborators(server, created)}>Manage access</Link>}
        <Link className={linkText} to={routes.home()}>Back to the repository list</Link>
        {request?.state !== "pending" && <button type="button" className={linkText} onClick={onAgain}>Create another</button>}
      </p>
    </>
  );
}
