# Access control: managed sign-in and repository grants

Roadmap item 4 (D031). People sign in through **Cloudflare Access** (with Google as the identity
provider) and reach LoreHub through a **Cloudflare Tunnel**. The API verifies every request's
Access token itself and reads only the repositories that person has been granted. LoreHub has no
passwords, registration, sessions or account recovery of its own: those belong to Cloudflare
and Google.

```
browser ──HTTPS──> Cloudflare Access (Google sign-in, session)
                     │ adds Cf-Access-Jwt-Assertion (signed application token)
                     ▼
               Cloudflare Tunnel ──> cloudflared on the host ──> 127.0.0.1:4300 (browser listener)
                                                                   │ verify token (jose): signature, issuer, audience, expiry
                                                                   │ principal = issuer + subject
                                                                   │ grants (job store) by server key + repository id
                                                                   ▼
                                                                 LoreBrowser (read-only Lore) / report store
```

The tunnel is only transport. The API's own check is what authenticates. Any request without a
valid token gets 401, whether it came through the tunnel or from a local process on the host.

## Modes

`auth` is required in the API's configuration. There is no default, so an installation has to
say which mode it runs in.

| `auth` | Who may read what |
|---|---|
| `{ "mode": "cloudflare-access", "teamDomain": "https://<team>.cloudflareaccess.com", "audience": "<AUD tag>", "community": false }` | Only requests with a valid Access token. Each principal reads only the repositories granted to it (plus community repositories, if `community` is true). Needs a `processing` section, because the grants live in the job store and are managed through the admin listener. |
| `{ "mode": "development" }` | No sign-in: anyone who reaches the loopback port reads every configured repository. For development, tests and synthetic sandboxes (including the SSH-forwarded pilot) only. The API prints a warning at every start. |

`teamDomain` must be an https origin with no path. It is the tokens' issuer, and the signing keys
are fetched from `<teamDomain>/cdn-cgi/access/certs` (cached, refetched when an unknown key id
appears). `audience` is the Access application's AUD tag.

## What the API checks

For every request on the browser listener (API routes, web app files and unknown routes alike),
after the existing loopback and Host checks:

1. **Identity.** The `Cf-Access-Jwt-Assertion` header must hold a JWT signed with RS256 by one of
   the team's published keys, with issuer `teamDomain`, audience `audience`, an unexpired `exp`
   (60 s clock tolerance) and a non-empty `sub`. The library is
   [`jose`](https://github.com/panva/jose) 6.3.0. No other header, cookie or bearer token is read,
   so `Cf-Access-Authenticated-User-Email`, an admin token or a runner token is no identity.
   - Missing or invalid token: **401 `unauthenticated`**.
   - The keys can't be fetched: **503 `identity_unavailable`** (with `Retry-After`).
   - Either way, nothing else runs.
2. **Principal.** The verified issuer and subject identify the person. The `email` claim is stored
   for display and for the admin's lookup only, never as identity. A first request records the
   principal with **no grants**. Nobody is granted anything automatically, and there is no human
   administrator role.
3. **Authorization**, read from the job store on every request, so a revoked grant refuses the
   next request:

| Route | Rule |
|---|---|
| `GET /api/servers` | Only servers where the principal can read at least one repository. |
| `GET /api/servers/{s}/repositories` | Filtered to readable repositories. A server with none answers like an unconfigured one (404 `unknown_server`). |
| `GET /api/repos/{s}/{repo}`, `/branches`, `/resolve`, `/history/{rev}`, `/revisions/{rev}`, `/tree/{rev}`, `/blob/{rev}` | The route hands lore-client a guard. lore-client calls it with every repository id it resolves the name to, the id of a retry included (when a name turns out to belong to another repository), **before** that repository's clone is opened or made. A refused id ends the operation at once, so nothing of that repository is read and none of its errors (sizes, counts, branch or path existence) reach the answer (F078). After the read, the id the answer carries is checked again (defence in depth). An unreadable repository answers exactly like a missing one (404 `repository_not_found`, same message). |
| `GET /api/repos/{s}/{repo}/revisions/{rev}/report` | Authorized by the repository id the lookup itself resolved, **before** the job store, the report store or the report cache is read. A cached report is never served without that check. |
| `GET /api/repos/{s}/{repo}/revisions/{rev}/processing?repositoryId=` | The given repository id must be readable before the job store is read. |
| `GET /api/me` | The principal itself (issuer, subject, email), or `principal: null` in development mode. |
| `GET /api/health` | Any authenticated principal: `{ "ok": true }` only (F079). The instance's Lore call counts appear only in development mode, and always in the admin listener's `status` (`loreCalls`). |

Nothing on the browser listener starts, changes or cancels a job, whoever asks. Jobs come from
discovery and from the admin listener.

## Roles stay separate

| Credential | Accepted on | Not accepted on |
|---|---|---|
| Access token (a person) | browser listener (4300) | runner (4301), admin (4302) |
| Admin token (`<dataDir>/admin.token`, readable by `lorehub` only) | admin listener | browser, runner |
| Runner token (per runner, revocable) | runner listener | browser, admin |
| Lore service token (`loreAccessTokenFile`) | sent by the API and runner to Lore | never accepted by LoreHub |

A read grant gives a person no admin or runner authority, and no admin or runner token
authenticates a person.

## Grants

A grant lets one principal (issuer + subject) read one repository, keyed by the **server key**
(derived from the configured Lore URL, scheme included) and the **Lore repository id**, never by
name.

- **Renamed repository:** keeps its grants (same id).
- **Repository deleted and made again under the old name, or another repository renamed onto
  it:** new id, no grants.
- **Server URL changed in the configuration:** new server key, so the old grants no longer
  apply. Grant again.
- **Revocation** deletes the grant. The next request is refused, unless the repository is
  also a community repository and community visibility is on: that access is independent of
  grants. To cut it, unmark the repository (`access community ... off`) or turn
  `auth.community` off. To cut a person off entirely, also remove them from the Access policy
  (their current token stays valid until it expires).

### Admin operations

Through the admin listener only (loopback, admin token), with `lorehub-admin`:

```sh
lorehub-admin access list                                        # principals, their grants, community repositories
lorehub-admin access grant main game --email alice@example.com   # after alice has signed in once
lorehub-admin access grant main game --subject <sub>             # by subject (issuer: auth.teamDomain unless --issuer)
lorehub-admin access revoke main game --email alice@example.com
lorehub-admin access revoke main --repository-id <id> --subject <sub>   # e.g. a repository that no longer exists
lorehub-admin access community main sample on|off
```

To grant a person access:
1. They open LoreHub and sign in once. LoreHub records them with no access and shows an empty
   list.
2. The admin grants by the email they signed in with. The lookup is refused if more than one
   principal has that email; grant by subject then.

The routes are `GET /admin/v1/access`, `POST /admin/v1/access/grant`,
`POST /admin/v1/access/revoke` and `POST /admin/v1/access/community`, each taking
`{ server, repository | repositoryId, subject [, issuer] | email }`. Grants and revocations are
logged by issuer, subject, server key and repository id.

## Community visibility

Off by default. Two switches must both be on:
- `auth.community: true` in the configuration;
- the repository marked with `lorehub-admin access community <server> <repository> on`.

Then every signed-in principal may read that repository. "Signed in" means a valid Access
token: the Access application's policy decides who that can be. There is no anonymous access.
Community users get the same read-only routes and nothing more: no jobs, no admin, no runner.
Running an actual community deployment is a separate decision and is not authorized by this
document (D031).

## Setting up Cloudflare

These steps follow Cloudflare's documentation (checked 2026-12-07; dashboard menus move, so
follow the names rather than the exact paths). They need the owner's Cloudflare and Google
accounts and root on the host. They were carried out on the pilot on 2026-12-07
([Verification](#verification)).

**Before you start:** a domain on Cloudflare (the tunnel publishes a hostname under it), a
Cloudflare Zero Trust organization on the Free plan, and a check that the plan's terms cover
this use. The organization's account details show a **Team domain**
(`<team>.cloudflareaccess.com`) and a **Team name**, which can differ. Everything below uses the
**team domain**: Google's origin and redirect URI, LoreHub's `teamDomain`, and `cloudflared`'s
team name (the part before `.cloudflareaccess.com`). Check that
`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` returns a JSON key set before going
on; a wrong name answers "Unable to find your Access organization" (404). If the team domain is
changed later, update all three.

1. **Google sign-in.**
   - In Google Cloud Console: create a project, configure the OAuth consent screen (audience
     External), then create an OAuth client of type **Web application** with authorized
     JavaScript origin `https://<team>.cloudflareaccess.com` and authorized redirect URI
     `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`. Copy the client id and
     secret.
   - In Zero Trust → Integrations → Identity providers → Add new → Google: paste the client id
     (the "App ID" field) and the secret, save, and use **Test**.
2. **Access application.** Zero Trust → Access → Applications → Add → **Self-hosted**, for the
   hostname LoreHub will have (for example `lorehub.<your domain>`). Identity provider: Google
   only. Policy: **Allow** only the team, for example an explicit list of emails. Do not add a
   Bypass or "Everyone" rule. Note the **Application Audience (AUD) Tag** (the application's
   settings).
3. **Tunnel.** Networks → Tunnels → Create a tunnel (cloudflared) → choose Debian/Ubuntu and run
   the install command the dashboard shows on the LoreHub host (it installs `cloudflared` as a
   systemd service holding the tunnel token; it is a credential: root-only). Then add one
   **published application** route:
   - hostname: the Access application's hostname;
   - service URL: `http://127.0.0.1:4300`, with the `http://` scheme (the browser listener,
     nothing else; this hop stays on loopback, and the browser-to-Cloudflare and
     Cloudflare-to-`cloudflared` legs are TLS);
   - additional settings → HTTP → **HTTP Host Header**: `127.0.0.1:4300` (the API answers only
     its loopback Host);
   - additional settings → Access → **Protect with Access**: on, with the team name and the AUD
     tag. `cloudflared` then refuses requests without a valid Access token before they reach the
     host's port: a second check in front of the API's own.

   Never route the runner (4301) or admin (4302) ports, the Lore ports or SSH through the tunnel,
   and add no other hostname for this tunnel. A locally managed tunnel's `config.yml` has the
   same settings:
   ```yaml
   ingress:
     - hostname: lorehub.example.com
       service: http://127.0.0.1:4300
       originRequest:
         httpHostHeader: 127.0.0.1:4300
         access:
           required: true
           teamName: <team>
           audTag: [<AUD tag>]
     - service: http_status:404
   ```
4. **LoreHub.** Set `auth` to
   `{ "mode": "cloudflare-access", "teamDomain": "https://<team>.cloudflareaccess.com", "audience": "<AUD tag>", "community": false }`
   and restart the API. Its unit allows the outbound HTTPS the key fetch needs.
5. **First sign-in and grants.** Each person opens the hostname, signs in with Google, and sees
   an empty LoreHub (recorded, no access). The administrator then grants repositories
   ([Admin operations](#admin-operations)). Give no grants to anyone you have not checked.
6. **Check the ingress before anyone else uses it** (below).

### Checking that the origin cannot be bypassed

Run these after step 4, before granting anyone but yourself. Expected results in brackets.

| # | Where | Check |
|---|---|---|
| 1 | host | `ss -ltnp` shows 4300, 4301 and 4302 on `127.0.0.1` only [no `0.0.0.0` or LAN address] |
| 2 | another machine on the LAN | `curl -m 5 http://<host LAN address>:4300/api/health` [connection refused] |
| 3 | host | `curl -s http://127.0.0.1:4300/api/servers` [401 `unauthenticated`]; also with `-H 'Cf-Access-Authenticated-User-Email: you@…'` [401] |
| 4 | outside, private window | `https://lorehub.<domain>/` [Cloudflare sign-in page, never LoreHub without signing in]; `curl -sI https://lorehub.<domain>/api/servers` [a redirect to `<team>.cloudflareaccess.com`, not a LoreHub answer] |
| 5 | outside, signed in as yourself | `/api/me` shows the issuer `https://<team>.cloudflareaccess.com` and your Cloudflare subject; the repository list shows only what you were granted |
| 6 | outside, signed in as a second Google account allowed by the policy but without grants | an empty list; a direct `/api/repos/<server>/<repo>/tree/<rev>` URL copied from the first account [404 `repository_not_found` or `unknown_server`] |
| 7 | outside, a Google account the policy does not allow | Cloudflare refuses it; LoreHub never sees the request |
| 8 | host | revoke the second account's grant: its next request [404]; `journalctl -u lorehub-api` shows the grant and revoke lines and no token |
| 9 | Zero Trust | the tunnel has exactly one route; no Access application or policy uses Bypass for this hostname |

Checks 5 and 6 are the live proof of the API's token verification against Cloudflare's published
keys (signature, issuer, audience, expiry); everything before them was verified with a stand-in
issuer only.

## Backup and restore

Principals, grants and community marks are tables of the job store (migration 4). The existing
online backup (`scripts/ops/backup.sh`, `lorehub-jobs backup`) copies them, and the existing
restore (`scripts/ops/restore.sh`) brings them back. There is nothing extra to back up. See
[operations.md](operations.md#backup-and-restore).

## Verification

**Target host, stand-in issuer (2026-12-07, main 39cee8a, Ubuntu, Node 22.23.5).** An isolated
second API (its own state directory and loopback ports, no runner, no discovery) in
`cloudflare-access` mode, reading the live Lore server's existing test repositories with the
API's read token. The team domain was a name that cannot resolve; a scratch preload sent only
that origin's key fetch to a loopback https stand-in serving an RS256 key set, so jose's
verification, the key fetch over TLS and everything after it ran as in production. 37 of 37
checks passed:
- identity: no token, the email header alone, another key's signature, wrong audience, wrong
  issuer, expired, and the web app without a token are all 401; a valid token is the principal;
- private by default: a new principal sees no servers and no repositories;
- an explicit grant shows that repository only, with tree, blob and history readable;
- the ungranted repository is 404 on every direct route (repository, branches, resolve, history,
  revision, tree, blob, report, processing by id), as for a principal with no grants;
- roles: an Access token is refused on the admin and runner listeners, the admin token on the
  browser and runner listeners and as an Access header; the browser listener has no admin or
  job routes;
- a repository marked community stays private while `auth.community` is false;
- a revoked grant refuses the same, still valid token on its next request;
- the Lore service token does not appear in the API's log.

Grants survive the existing `backup.sh` → `restore.sh` path (checked in the restored job store).

**Live, on the pilot (2026-12-07, main 39cee8a).** The owner set up a Free-plan Zero Trust
team, Google sign-in (OAuth app in Testing, two test users), a self-hosted Access application
allowing two emails with Google as the only login method, and a remotely managed tunnel with one
route (Host header rewrite, Protect with Access). The API ran in `cloudflare-access` mode with
that team domain and AUD tag. Bypass checklist:
- 1–3: LoreHub listeners on loopback only; refused from the LAN on 4300–4302; 401 on the host
  without a token, also with only the email header and with a forged token. The forged token
  was refused with `ERR_JWKS_NO_MATCHING_KEY` after the API fetched the team's real keys.
- 4: from the internet without signing in, the web app, the API and a direct tree URL, also
  with forged identity headers, are 302 redirects to the team's login, with no LoreHub content.
- 5: after signing in, the principal is the team domain plus Cloudflare's subject, with the
  Google email; no grants, empty list. After a grant: that repository only.
- 6: a second allowed account without grants: empty list; a direct tree URL, in the UI and the
  API, is 404 `unknown_server`.
- 8: that account granted, then revoked while signed in: its next request is refused again;
  both logged.
- 7 (an account the policy does not allow) was covered by the policy tester and by Google's
  test-user list, not by a third live account; 9 (one route, no Bypass) by the owner's
  dashboard review.

Not verified: `cloudflared`'s own Access check separately from the edge's (both stand in front
of the API; requests that reach the API carry a valid token either way).

## Limitations and risks

- **Cloudflare sees the traffic.** TLS ends at Cloudflare's edge, so Cloudflare can read the
  pages it relays (accepted in D031). The last hop, `cloudflared` to the API, is loopback HTTP.
- **Token lifetime.** An Access token stays valid until it expires, even after the person is
  removed from the Access policy. To cut access at once, revoke the LoreHub grant, which is
  checked on every request.
- **Subject stability.** Principals are keyed by Cloudflare's `sub`. If Cloudflare issues a new
  subject (for example, after the user is removed and added again), the old grants don't carry
  over. Grant again.
- **A clone of a replacement may be fetched, never read.** Lore clones by name. If a name is
  re-pointed at another repository after lore-client resolved its id, but before the clone is
  made, Lore fetches the replacement. The existing identity check then refuses that clone and
  deletes it, and the guard refuses the retry's id before anything is opened or read. A clone
  that already exists is never opened for an id the guard refused.
- **Timing.** An unreadable repository and a missing one give the same answer, but they may take
  different times (a missing name refreshes the repository list). That could reveal whether a
  name exists.
- **No groups, roles or audit trail** beyond the grant and revoke log lines. The administrator is
  whoever can use the admin token on the host.
- **Development mode** is guarded only by the configuration, a start-up warning and the loopback
  listener. Never expose an API running in development mode.
