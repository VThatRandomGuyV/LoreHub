// Self-service S1 in the web app: owned and shared repository lists, and the collaborator calls
// (addressed by repository id, sent as LoreHub's own JSON change). A fake fetch, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RepositorySummary } from "@lorehub/api-types";
import { ApiFailure, apiPaths, createApi } from "../src/lib/api.ts";
import { groupRepositories, plausibleEmail, removalMessage } from "../src/lib/access.ts";
import { RepositoryIdentities } from "../src/lib/identity.ts";

const ID = "01a22fa2fca773059f7dec58cbf7d177";
const repo = (name: string, access?: RepositorySummary["access"]): RepositorySummary =>
  ({ server: "local", name, id: name.padEnd(32, "0").replace(/[^0-9a-f]/g, "a").slice(0, 32), ...(access && { access }) });

test("repositories split into owned and shared (read and community); development mode has one list", () => {
  const list = [repo("a", "read"), repo("b", "owner"), repo("c", "community"), repo("d", "owner")];
  const g = groupRepositories(list);
  assert.equal(g.annotated, true);
  assert.deepEqual(g.owned.map(r => r.name), ["b", "d"]);
  assert.deepEqual(g.shared.map(r => r.name), ["a", "c"]);
  assert.deepEqual(groupRepositories([repo("x"), repo("y")]), { annotated: false, owned: [], shared: [repo("x"), repo("y")] });
  assert.equal(plausibleEmail(" bob@example.com "), true);
  assert.equal(plausibleEmail("bob"), false);
});

test("collaborator changes are JSON with the change header, by repository id; answers about another id are refused", async () => {
  const requested: Array<{ url: string; init: RequestInit }> = [];
  let answerId = ID;
  const fetchImpl = async (url: string, init: RequestInit) => {
    requested.push({ url, init });
    if (url.endsWith("/repositories")) return Response.json([{ server: "local", name: "game", id: ID, access: "owner" }]);
    const collaborator = { issuer: "https://t", subject: "bob", email: "bob@example.com", role: "read" };
    if (init.method === undefined) return Response.json({ repositoryId: answerId, name: "game", community: false, automaticReports: "on", collaborators: [collaborator] });
    return Response.json({ repositoryId: answerId, collaborator }, { status: init.method === "PUT" ? 201 : 200 });
  };
  const api = createApi(fetchImpl, new RepositoryIdentities());
  assert.equal((await api.repositories("local"))[0]!.access, "owner");
  assert.equal(apiPaths.collaborators("local", ID), `/api/servers/local/repositories/${ID}/collaborators`);

  const list = await api.collaborators("local", ID);
  assert.deepEqual([list.collaborators[0]!.role, list.automaticReports], ["read", "on"]);
  assert.equal((await api.addCollaborator("local", ID, "bob@example.com")).collaborator.subject, "bob");
  await api.removeCollaborator("local", ID, { issuer: "https://t", subject: "bob" });
  const [put, del] = requested.filter(r => r.init.method !== undefined);
  for (const r of [put!, del!]) {
    assert.equal(r.url, apiPaths.collaborators("local", ID));
    assert.deepEqual(r.init.headers, { accept: "application/json", "content-type": "application/json", "x-lorehub-request": "1" });
    assert.equal(r.init.credentials, "same-origin");
  }
  assert.deepEqual([put!.init.method, JSON.parse(put!.init.body as string)], ["PUT", { email: "bob@example.com" }]);
  assert.deepEqual([del!.init.method, JSON.parse(del!.init.body as string)], ["DELETE", { subject: "bob", issuer: "https://t" }]);

  answerId = "f".repeat(32);
  await assert.rejects(api.collaborators("local", ID), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
  await assert.rejects(api.addCollaborator("local", ID, "bob@example.com"), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
});

test("F098: removing a grant confirms explicit access removed; with community access on, it says they can still view", () => {
  assert.match(removalMessage("bob@example.com", false), /^Removed bob@example\.com's explicit access\. They can no longer view/);
  const community = removalMessage("bob@example.com", true);
  assert.match(community, /^Removed bob@example\.com's explicit access\./);
  assert.match(community, /can still view it/);
  assert.doesNotMatch(community, /no longer view/);
});

test("a refused change keeps the API's error code", async () => {
  const api = createApi(async () => Response.json({ error: { code: "owner_change_admin_only", message: "only the administrator changes owners" } }, { status: 409 }), new RepositoryIdentities());
  await assert.rejects(api.addCollaborator("local", ID, "carol@example.com"), (e: unknown) => e instanceof ApiFailure && e.code === "owner_change_admin_only" && e.status === 409);
});
