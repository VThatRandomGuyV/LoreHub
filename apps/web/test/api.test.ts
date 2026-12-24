// The web app's API client: response checks, repository identity across responses, error
// mapping. A fake fetch stands in for the API; no server, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiFailure, apiPaths, createApi, sameBranchName } from "../src/lib/api.ts";
import { IdentityMismatchError, RepositoryIdentities, SupersededError } from "../src/lib/identity.ts";

const ID = "01a22fa2fca773059f7dec58cbf7d177";
const OTHER = "ffffffffffffffffffffffffffffffff";
const h = (n: number) => n.toString(16).padStart(64, "a");

type Reply = { status?: number; body?: unknown; raw?: string; type?: string; headers?: Record<string, string> };

function fakeApi(routes: Record<string, Reply | (() => Reply)>) {
  const requested: Array<{ url: string; init: RequestInit }> = [];
  const identities = new RepositoryIdentities();
  const fetchImpl = async (url: string, init: RequestInit) => {
    requested.push({ url, init });
    const route = routes[url];
    if (!route) throw new TypeError("Failed to fetch");
    const r = typeof route === "function" ? route() : route;
    const body = r.raw ?? JSON.stringify(r.body);
    return new Response(body, { status: r.status ?? 200, headers: { "content-type": r.type ?? "application/json; charset=utf-8", ...r.headers } });
  };
  return { api: createApi(fetchImpl, identities), identities, requested };
}

const tree = (id: string, rev = h(1), path = "") => ({ body: { repositoryId: id, revision: rev, path, entries: [{ name: "a.txt", path: path ? `${path}/a.txt` : "a.txt", kind: "file", size: 3, contentId: "x" }] } });
const branches = (id: string) => ({ body: { repositoryId: id, branches: [{ name: "main", id: "b", latestRevision: h(1), createdAt: null, isDefault: true }] } });

test("URLs encode server, repository and query values; the root path is left out", () => {
  assert.equal(apiPaths.repository("local", "my game/x"), "/api/repos/local/my%20game%2Fx");
  assert.equal(apiPaths.tree("local", "g", h(1), ""), `/api/repos/local/g/tree/${h(1)}`);
  assert.equal(apiPaths.tree("local", "g", h(1), "Content/A B&c"), `/api/repos/local/g/tree/${h(1)}?path=Content%2FA+B%26c`);
  assert.equal(apiPaths.history("local", "g", h(1), null, 30), `/api/repos/local/g/history/${h(1)}?limit=30`);
  assert.equal(apiPaths.history("local", "g", h(1), h(2), 30), `/api/repos/local/g/history/${h(1)}?cursor=${h(2)}&limit=30`);
});

test("requests are same-origin, uncached and refuse redirects", async () => {
  const { api, requested } = fakeApi({ "/api/servers": { body: [{ id: "local", label: "Local" }] } });
  assert.deepEqual(await api.servers(), [{ id: "local", label: "Local" }]);
  const init = requested[0]!.init;
  assert.deepEqual([init.credentials, init.cache, init.redirect], ["same-origin", "no-store", "error"]);
});

test("the first repository id seen is expected from every later response about that repository", async () => {
  let id = ID;
  const { api, identities } = fakeApi({
    [apiPaths.branches("local", "game")]: () => branches(id),
    [apiPaths.tree("local", "game", h(1), "")]: () => tree(id),
    [apiPaths.blob("local", "game", h(1), "a.txt")]: () => ({ raw: "abc", type: "application/octet-stream", headers: { "x-lorehub-repository-id": id } }),
    [apiPaths.tree("local", "other", h(1), "")]: () => tree(OTHER),
  });
  await api.branches("local", "game");
  await api.tree("local", "game", h(1), "");
  assert.equal(identities.get("local", "game"), ID);

  id = OTHER; // the repository was replaced under the same name
  await assert.rejects(api.tree("local", "game", h(1), ""), (e: unknown) =>
    e instanceof IdentityMismatchError && e.expected === ID && e.actual === OTHER && e.repo === "game" && e.server === "local");
  await assert.rejects(api.blob("local", "game", h(1), "a.txt"), IdentityMismatchError, "the blob header is checked too");
  await assert.rejects(api.branches("local", "game"), IdentityMismatchError);

  await api.tree("local", "other", h(1), ""); // other repositories are independent

  identities.forget("local", "game"); // "start over"
  assert.equal((await api.tree("local", "game", h(1), "")).repositoryId, OTHER);
});

test("the repository list's ids are checked too, and forgetServer resets them", async () => {
  let id = ID;
  const { api, identities } = fakeApi({ "/api/servers/local/repositories": () => ({ body: [{ server: "local", name: "game", id }] }) });
  await api.repositories("local");
  id = OTHER;
  await assert.rejects(api.repositories("local"), IdentityMismatchError);
  identities.forgetServer("local");
  assert.equal((await api.repositories("local"))[0]!.id, OTHER);
});

test("F016: a repository list requested before starting over is refused as superseded, also when it is empty", async () => {
  for (const body of [[], [{ server: "local", name: "game", id: ID }]]) {
    const identities = new RepositoryIdentities();
    let release!: () => void;
    const api = createApi(() => new Promise<Response>(resolve => {
      release = () => resolve(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
    }), identities);
    const pending = api.repositories("local"); // takes its ticket now
    await new Promise(r => setTimeout(r, 0));
    identities.forgetServer("local"); // "Back to the repository list" while the request is in flight
    release();
    await assert.rejects(pending, SupersededError, `${body.length} repositories`);
    assert.equal(identities.get("local", "game"), undefined);
  }
});

test("a response must answer the request: revision, folder, anchor and start of page", async () => {
  const { api } = fakeApi({
    [apiPaths.tree("local", "g", h(1), "")]: tree(ID, h(2)),
    [apiPaths.tree("local", "g", h(1), "Docs")]: tree(ID, h(1), "Other"),
    [apiPaths.history("local", "g", h(1), null, 30)]: { body: { repositoryId: ID, anchor: h(9), revisions: [], nextCursor: null } },
    [apiPaths.history("local", "g", h(1), h(2), 30)]: { body: { repositoryId: ID, anchor: h(1), revisions: [{ revision: h(3), number: 1, parents: [], message: null, timestamp: null, author: null }], nextCursor: null } },
    [apiPaths.repository("local", "g")]: { body: { server: "local", name: "other", id: ID, description: "", defaultBranch: "main", createdAt: null } },
  });
  for (const p of [api.tree("local", "g", h(1), ""), api.tree("local", "g", h(1), "Docs"), api.history("local", "g", h(1), null, 30),
    api.history("local", "g", h(1), h(2), 30), api.repository("local", "g")]) {
    await assert.rejects(p, (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
  }
});

test("a file's history must answer the request and either go on or say why it stops", async () => {
  const revision = { revision: h(1), number: 1, parents: [], message: "m", timestamp: 1, author: null, committer: null, gitDates: null, git: null };
  const page = { repositoryId: ID, revision: h(2), path: "a.txt", pathKind: "file", entries: [{ revision, path: "a.txt", kind: "added" }], next: null, end: "added" };
  const url = apiPaths.fileHistory("local", "g", h(2), "a.txt", 30);
  assert.equal(url, `/api/repos/local/g/file-history/${h(2)}?path=a.txt&limit=30`);
  const ask = (body: object) => fakeApi({ [url]: { body } }).api.fileHistory("local", "g", h(2), "a.txt", 30);
  assert.deepEqual(await ask(page), page);
  assert.deepEqual((await ask({ ...page, end: null, next: { revision: h(1), path: "old.txt" } })).next, { revision: h(1), path: "old.txt" });
  for (const wrong of [{ revision: h(3) }, { path: "b.txt" }, { end: null }, { next: { revision: h(1), path: "a.txt" } }, { end: "complete" }, { pathKind: "submodule" }]) {
    await assert.rejects(ask({ ...page, ...wrong }), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", JSON.stringify(wrong));
  }
});

test("what merges brought in must answer the request; a list longer than its count is refused", async () => {
  const revision = { revision: h(1), number: 1, parents: [], message: "m", timestamp: 1, author: "Ben Example", committer: null, gitDates: null, git: null };
  const merge = { revision: h(5), commits: 2, complete: true, authors: [{ name: "Ben Example", commits: 1 }, { name: null, commits: 1 }], listed: [revision] };
  const page = { repositoryId: ID, revision: h(9), merges: [merge] };
  const url = apiPaths.merges("local", "g", h(9), 30, 3);
  assert.equal(url, `/api/repos/local/g/merges/${h(9)}?limit=30&commits=3`);
  const ask = (body: object) => fakeApi({ [url]: { body } }).api.merges("local", "g", h(9), 30, 3);
  assert.deepEqual(await ask(page), page);
  for (const wrong of [{ revision: h(8) }, { merges: null }, ...[{ commits: 0 }, { commits: -1 }, { complete: "yes" }, { revision: "main" }, { listed: [{}] }, { authors: [{ name: 5, commits: 1 }] }].map(m => ({ merges: [{ ...merge, ...m }] }))]) {
    await assert.rejects(ask({ ...page, ...wrong }), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", JSON.stringify(wrong));
  }
  // Another repository under the name: its merges are never shown with this one's history.
  const { api } = fakeApi({ [apiPaths.branches("local", "g")]: branches(OTHER), [url]: { body: page } });
  await api.branches("local", "g");
  await assert.rejects(api.merges("local", "g", h(9), 30, 3), IdentityMismatchError);
});

test("a merge's files are the first parent's only when the API says exactly that", async () => {
  const detail = { repositoryId: ID, revision: h(3), number: 3, parents: [h(2), h(1)], message: "", timestamp: 1, author: null, base: h(2), changes: [], warnings: [], incomplete: false };
  const ask = async (body: object) => (await fakeApi({ [apiPaths.revision("local", "g", h(3))]: { body: { ...detail, ...body } } }).api.revision("local", "g", h(3))).sameAsBase;
  assert.deepEqual([await ask({ sameAsBase: true }), await ask({}), await ask({ sameAsBase: false }), await ask({ sameAsBase: "true" })], [true, undefined, undefined, undefined]);
});

test("a shortened revision id's answer must start with it; a page of history may know the one before it", async () => {
  const full = "0123456789ab".padEnd(64, "c");
  let answer: object = { repositoryId: ID, revision: full, complete: false };
  const { api } = fakeApi({ [apiPaths.resolveRevision("local", "g", "0123456789ab")]: () => ({ body: answer }) });
  assert.equal(apiPaths.resolveRevision("local", "my g", "0123456789ab"), "/api/repos/local/my%20g/resolve?revision=0123456789ab");
  assert.deepEqual(await api.resolveRevision("local", "g", "0123456789ab"), answer);
  for (const wrong of [{ revision: h(1) }, { revision: "0123456789ab" }, { complete: undefined }]) {
    answer = { repositoryId: ID, revision: full, complete: true, ...wrong };
    await assert.rejects(api.resolveRevision("local", "g", "0123456789ab"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", JSON.stringify(wrong));
  }
  answer = { repositoryId: OTHER, revision: full, complete: true };
  await assert.rejects(api.resolveRevision("local", "g", "0123456789ab"), IdentityMismatchError);

  const revision = { revision: h(2), number: 1, parents: [], message: "m", timestamp: 1, author: null, committer: null, gitDates: null, git: null };
  const page = { repositoryId: ID, anchor: h(1), revisions: [revision], nextCursor: null };
  for (const extra of [{}, { previousCursor: null }, { previousCursor: h(1) }]) {
    const url = apiPaths.history("local", "g", h(1), h(2), 30);
    assert.deepEqual(await fakeApi({ [url]: { body: { ...page, ...extra } } }).api.history("local", "g", h(1), h(2), 30), { ...page, ...extra });
  }
});

test("F051: /resolve is checked: its branch must be the one asked for (regardless of case), its head a revision hash, its id the repository's", async () => {
  assert.equal(apiPaths.resolve("local", "my game", "feature/a b"), "/api/repos/local/my%20game/resolve?branch=feature%2Fa+b");
  let id = ID;
  const resolved = (branch: string, revision = h(2)) => () => ({ body: { repositoryId: id, branch, revision } });
  const { api } = fakeApi({
    [apiPaths.resolve("local", "game", "main")]: resolved("main"),
    [apiPaths.resolve("local", "game", "MAIN")]: resolved("main"),
    [apiPaths.resolve("local", "game", "other")]: resolved("main"),
    [apiPaths.resolve("local", "game", "zero")]: resolved("zero", "abc"),
    [apiPaths.resolve("local", "game", "gone")]: { status: 404, body: { error: { code: "branch_not_found", message: "branch not found" } } },
    [apiPaths.resolve("local", "game", "fresh")]: { status: 404, body: { error: { code: "branch_empty", message: "the branch has no revisions yet" } } },
  });
  assert.deepEqual(await api.resolve("local", "game", "main"), { repositoryId: ID, branch: "main", revision: h(2) });
  assert.equal((await api.resolve("local", "game", "MAIN")).branch, "main", "the server's spelling");
  await assert.rejects(api.resolve("local", "game", "other"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
  await assert.rejects(api.resolve("local", "game", "zero"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
  await assert.rejects(api.resolve("local", "game", "gone"), (e: unknown) => e instanceof ApiFailure && e.code === "branch_not_found" && e.status === 404);
  await assert.rejects(api.resolve("local", "game", "fresh"), (e: unknown) => e instanceof ApiFailure && e.code === "branch_empty");
  id = OTHER; // the repository was replaced under the same name
  await assert.rejects(api.resolve("local", "game", "main"), (e: unknown) => e instanceof IdentityMismatchError && e.expected === ID && e.actual === OTHER);
  assert.ok(sameBranchName("Feature", "feature") && !sameBranchName("feature", "feature2"));
});

test("malformed responses become invalid_response, never a crash later", async () => {
  const bad: Reply[] = [
    { raw: "not json" },
    { raw: "<html>", type: "text/html" },
    { body: { repositoryId: ID, revision: h(1), path: "", entries: [{ name: 5 }] } },
    { body: { repositoryId: "not-an-id", revision: h(1), path: "", entries: [] } },
    { body: { repositoryId: ID, revision: "abc", path: "", entries: [] } },
    { body: { repositoryId: ID, revision: h(1), path: "", entries: [{ name: "a", path: "a", kind: "socket", size: 1, contentId: "" }] } },
    { body: [] },
  ];
  for (const reply of bad) {
    const { api } = fakeApi({ [apiPaths.tree("local", "g", h(1), "")]: reply });
    await assert.rejects(api.tree("local", "g", h(1), ""), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", JSON.stringify(reply));
  }
  const { api } = fakeApi({ [apiPaths.blob("local", "g", h(1), "a")]: { raw: "x", type: "application/octet-stream" } });
  await assert.rejects(api.blob("local", "g", h(1), "a"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", "a blob without its repository id");
});

test("API errors keep their code, status and message; unknown error bodies and network failures are told apart", async () => {
  const { api } = fakeApi({
    "/api/servers/local/repositories": { status: 502, body: { error: { code: "lore_unavailable", message: "could not connect to the Lore server" } } },
    "/api/servers/x/repositories": { status: 500, raw: "<html>proxy error</html>", type: "text/html" },
    "/api/servers/y/repositories": { status: 418, body: { error: { code: "teapot", message: "?" } } },
  });
  await assert.rejects(api.repositories("local"), (e: unknown) =>
    e instanceof ApiFailure && e.code === "lore_unavailable" && e.status === 502 && e.message === "could not connect to the Lore server");
  await assert.rejects(api.repositories("x"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response" && e.status === 500);
  await assert.rejects(api.repositories("y"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
  await assert.rejects(api.repositories("unrouted"), (e: unknown) => e instanceof ApiFailure && e.code === "network" && e.status === null);
});

test("a cancelled request is passed through, not reported as a network failure", async () => {
  const controller = new AbortController();
  const api = createApi(async () => { controller.abort(); throw new DOMException("aborted", "AbortError"); }, new RepositoryIdentities());
  await assert.rejects(api.servers(controller.signal), (e: unknown) => e instanceof DOMException && e.name === "AbortError");
});

test("file bytes arrive unchanged with the repository id from the header", async () => {
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const api = createApi(async () => new Response(bytes, { headers: { "content-type": "application/octet-stream", "x-lorehub-repository-id": ID } }), new RepositoryIdentities());
  const blob = await api.blob("local", "g", h(1), "bin/x.dat");
  assert.deepEqual([blob.repositoryId, [...blob.bytes]], [ID, [0, 1, 2, 255]]);
});

test("F014: a refused response never establishes the repository identity; file bytes must be application/octet-stream", async () => {
  const blobPath = apiPaths.blob("local", "g", h(1), "a");
  const { api, identities } = fakeApi({
    [blobPath]: { raw: "<h1>x</h1>", type: "text/html", headers: { "x-lorehub-repository-id": OTHER } },
    [apiPaths.tree("local", "g", h(1), "")]: tree(OTHER, h(2)), // answers for another revision
    [apiPaths.history("local", "g", h(1), null, 30)]: { body: { repositoryId: OTHER, anchor: h(9), revisions: [], nextCursor: null } },
    [apiPaths.revision("local", "g", h(1))]: { body: { repositoryId: OTHER, revision: h(2), number: 1, parents: [], message: null, timestamp: null, author: null, base: null, changes: [], warnings: [], incomplete: false } },
    [apiPaths.repository("local", "g")]: { body: { server: "local", name: "other", id: OTHER, description: "", defaultBranch: "main", createdAt: null } },
    "/api/servers/local/repositories": { body: [{ server: "elsewhere", name: "g", id: OTHER }] },
  });
  await assert.rejects(api.blob("local", "g", h(1), "a"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response" && /octet-stream/.test(e.message));
  await assert.rejects(api.tree("local", "g", h(1), ""), ApiFailure);
  await assert.rejects(api.history("local", "g", h(1), null, 30), ApiFailure);
  await assert.rejects(api.revision("local", "g", h(1)), ApiFailure);
  await assert.rejects(api.repository("local", "g"), ApiFailure);
  await assert.rejects(api.repositories("local"), ApiFailure);
  assert.equal(identities.get("local", "g"), undefined, "no refused response set the expected id");

  const ok = createApi(async () => new Response("x", { headers: { "content-type": "application/octet-stream; charset=binary", "x-lorehub-repository-id": ID } }), new RepositoryIdentities());
  assert.equal((await ok.blob("local", "g", h(1), "a")).repositoryId, ID, "parameters on the content type are allowed");
});

// ---------------------------------------------------------------- stage 5: the report's job

const JOB = { state: "running", replacing: false, cancelRequested: false, claims: 1, failures: 0, maxAttempts: 3, retryAt: null, code: null, progress: { phase: "comparing", filesDone: 1, filesTotal: 4 } };
const missing = (processing?: unknown) => ({ body: { state: "missing", repositoryId: ID, revision: h(1), otherProcessorVersions: [], ...(processing !== undefined && { processing }) } });

test("stage 5: a lookup's `processing` is optional and checked exactly", async () => {
  const path = apiPaths.report("local", "g", h(1));
  const lookup = async (processing?: unknown) => fakeApi({ [path]: missing(processing) }).api.report("local", "g", h(1));
  assert.equal("processing" in await lookup(), false, "absent: no job, or an API that doesn't process reports");
  assert.deepEqual((await lookup(JOB)).processing, JOB);
  assert.deepEqual((await lookup({ ...JOB, state: "failed", progress: null, code: "lore_unavailable" })).processing?.code, "lore_unavailable");
  for (const bad of [
    null, { ...JOB, state: "paused" }, { ...JOB, code: "something_new" }, { ...JOB, extra: 1 }, { ...JOB, claims: -1 }, { ...JOB, failures: 1.5 },
    { ...JOB, progress: { phase: "comparing", filesDone: 5, filesTotal: 4 } }, { ...JOB, progress: { phase: "listing" } }, { ...JOB, progress: { phase: "cloning", filesDone: 0 } },
    { ...JOB, state: "queued" }, // progress outside a running attempt
    { ...JOB, cancelRequested: true, state: "publishing", progress: null }, { ...JOB, retryAt: 1 }, { ...JOB, message: "C:\secret\path" },
  ]) {
    await assert.rejects(lookup(bad), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", JSON.stringify(bad));
  }
});

test("stage 5: the status endpoint: its URL, an exact answer about the revision and repository asked for, identity rules", async () => {
  const path = apiPaths.processing("local", "my game", h(1), ID);
  assert.equal(path, `/api/repos/local/my%20game/revisions/${h(1)}/processing?repositoryId=${ID}`);
  let answer: Reply = { body: { repositoryId: ID, revision: h(1), processing: JOB } };
  const { api, identities } = fakeApi({ [path]: () => answer });
  assert.deepEqual(await api.processing("local", "my game", h(1), ID), { repositoryId: ID, revision: h(1), processing: JOB });
  answer = { body: { repositoryId: ID, revision: h(1), processing: null } };
  assert.equal((await api.processing("local", "my game", h(1), ID)).processing, null);
  for (const body of [
    { repositoryId: ID, revision: h(2), processing: null }, { repositoryId: OTHER, revision: h(1), processing: null },
    { repositoryId: ID, revision: h(1) }, { repositoryId: ID, revision: h(1), processing: null, error: "x" },
  ]) {
    answer = { body };
    await assert.rejects(api.processing("local", "my game", h(1), ID), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", JSON.stringify(body));
  }
  // A start-over while the request was in flight: superseded, never recorded.
  answer = { body: { repositoryId: ID, revision: h(1), processing: null } };
  identities.forget("local", "my game");
  const late = api.processing("local", "my game", h(1), ID);
  identities.forgetServer("local");
  await assert.rejects(late, SupersededError);
  // A recorded conflict stops it.
  identities.recordConflict("local", "my game", ID, OTHER);
  await assert.rejects(api.processing("local", "my game", h(1), ID), IdentityMismatchError);
});

test("W1: a revision's Git origin and merge record are read when well formed, and dropped (not refused) when not", async () => {
  const G = (c: string) => c.repeat(40);
  const base = { revision: h(1), number: 4, parents: [h(2)], message: "Merge", timestamp: 0, author: "Alex Example", repositoryId: ID, base: h(2), changes: [], warnings: [], incomplete: false };
  const git = { commit: G("a"), parents: [G("b"), G("c")], merge: { state: "recorded", commits: 1, commitsListed: 1, authors: [{ name: "Bea Example", commits: 1 }] } };
  const mergeDetail = { commits: [{ commit: G("c"), author: "Bea Example", authored: { seconds: 1, offset: "+0100" }, subject: "Fix the build", merge: false }], paths: [{ path: "a.cs", origin: "merged_branch", commits: [0], source: 0, version: "one_commit" }, { path: "b.cs", origin: "combined_in_merge", commits: [0], source: null, version: "not_established" }], pathsTotal: 2 };
  const good = fakeApi({ [apiPaths.revision("local", "g", h(1))]: { body: { ...base, git, mergeDetail } } });
  const d = await good.api.revision("local", "g", h(1));
  assert.deepEqual([d.git, d.mergeDetail], [git, mergeDetail]);
  // Review F1: a source is kept only where exactly one merged commit is said to have produced the version.
  const ambiguous = fakeApi({ [apiPaths.revision("local", "g", h(1))]: { body: { ...base, git, mergeDetail: { ...mergeDetail, paths: [{ ...mergeDetail.paths[0], version: "several_commits" }] } } } });
  assert.deepEqual((await ambiguous.api.revision("local", "g", h(1))).mergeDetail?.paths[0], { path: "a.cs", origin: "merged_branch", commits: [0], source: null, version: "several_commits" });
  const bad = fakeApi({ [apiPaths.revision("local", "g", h(1))]: { body: { ...base, git: { ...git, commit: "nope" }, mergeDetail: { ...mergeDetail, paths: [{ ...mergeDetail.paths[0], source: 5 }] } } } });
  const b = await bad.api.revision("local", "g", h(1));
  assert.deepEqual([b.git, b.mergeDetail, b.author], [null, null, "Alex Example"]);
  const old = fakeApi({ [apiPaths.revision("local", "g", h(1))]: { body: { ...base, git: { ...git, merge: { state: "not_recorded" } } } } });
  assert.deepEqual((await old.api.revision("local", "g", h(1))).git?.merge, { state: "not_recorded" });
});
