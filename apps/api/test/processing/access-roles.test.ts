// Item 4 (D031): role separation across the three real listeners, and the admin's grant and
// revocation taking effect on the browser listener's next request. Synthetic Access tokens only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AUDIENCE, TEAM_DOMAIN, testIssuer } from "../access-fixtures.ts";
import { ID, REV } from "../report-fixtures.ts";
import { call, harness, readToken } from "./harness.ts";

test("human, admin and runner credentials stay separate; an admin grant and its revocation apply to the next request", async t => {
  const issuer = await testIssuer();
  const origin = "https://lorehub.example.com";
  const h = await harness(t, { auth: { mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, publicOrigin: origin }, accessKeys: issuer.keys });
  const alice = await issuer.token("alice");
  const human = { "cf-access-jwt-assertion": alice };
  const browse = (path: string, headers: Record<string, string>) => call(h.api.url, "GET", path, { headers });
  const page = `/api/repos/local/game/revisions/${REV}`;

  // The instance's Lore activity is for the admin (F079), not on a person's health.
  assert.deepEqual((await browse("/api/health", human)).body, { ok: true });
  assert.deepEqual(Object.keys((await h.admin.status()).loreCalls).sort(), ["queued", "running", "timedOutStillRunning"]);

  // Alice signs in once: recorded, with no access.
  assert.equal((await browse("/api/me", human)).body.principal.subject, "alice");
  assert.equal((await browse(page, human)).status, 404);

  // Admin and runner tokens are no human identity on the browser listener.
  const runner = await h.admin.addRunner();
  for (const token of [readToken(h.api), runner.token]) {
    assert.equal((await browse(page, { authorization: `Bearer ${token}` })).status, 401);
    assert.equal((await browse(page, { "cf-access-jwt-assertion": token })).status, 401);
  }

  // The admin grants by the email alice signed in with; she reads the repository on her next request.
  const grant = await h.admin.call("POST", "/admin/v1/access/grant", { server: "local", repository: "game", email: "alice@example.com" });
  assert.equal(grant.status, 201, grant.text);
  assert.deepEqual(grant.body.granted, { principal: { issuer: TEAM_DOMAIN, subject: "alice" }, server: grant.body.granted.server, repositoryId: ID, repositoryName: "game" });
  assert.equal((await browse(page, human)).status, 200);
  const listed = await h.admin.call("GET", "/admin/v1/access");
  assert.deepEqual(listed.body.principals.map((p: any) => [p.subject, p.email, p.grants.map((g: any) => g.repositoryId)]), [["alice", "alice@example.com", [ID]]]);

  // A human with a read grant is still no admin and no runner, whichever header carries the token.
  for (const headers of [human, { authorization: `Bearer ${alice}` }]) {
    assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status", { headers })).status, 401);
    assert.equal((await call(h.api.adminUrl!, "POST", "/admin/v1/access/grant", { headers, body: { server: "local", repository: "game", subject: "bob" } })).status, 401);
    assert.equal((await call(h.api.adminUrl!, "POST", "/admin/v1/jobs", { headers, body: { server: "local", repository: "game", revision: REV } })).status, 401);
    assert.equal((await call(h.api.runnerUrl!, "POST", "/runner/v1/claim", { headers, body: {} })).status, 401);
  }
  // Nothing on the browser listener starts or changes a job: a change without LoreHub's same-origin
  // marks is refused first (S1), and with them there is still no such route.
  const job = { server: "local", repository: "game", revision: REV };
  assert.equal((await call(h.api.url, "POST", "/admin/v1/jobs", { headers: human, body: job })).body.error.code, "forbidden_origin");
  assert.equal((await call(h.api.url, "POST", "/admin/v1/jobs", { headers: { ...human, origin, "x-lorehub-request": "1" }, body: job })).status, 404);

  // Revoked: refused on the next request.
  const revoke = await h.admin.call("POST", "/admin/v1/access/revoke", { server: "local", repository: "game", subject: "alice" });
  assert.equal(revoke.status, 200, revoke.text);
  assert.equal((await browse(page, human)).status, 404);
  assert.equal((await h.admin.call("POST", "/admin/v1/access/revoke", { server: "local", repository: "game", subject: "alice" })).status, 404, "nothing left to revoke");
});
