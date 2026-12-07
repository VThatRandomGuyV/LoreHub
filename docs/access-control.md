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

## Setting up Cloudflare (owner, not yet done)

These steps follow Cloudflare's documented model. They have **not** been carried out or
verified against a real Cloudflare account. The tests use synthetic tokens from their own key
pair.

1. **Zero Trust → Settings → Authentication:** add Google as a login method.
2. **Access → Applications:** add a self-hosted application for the LoreHub hostname, with a
   policy that allows only the team (for example, a list of emails). Note the application's
   **AUD tag** and the **team domain**.
3. **Tunnel:** run `cloudflared` on the LoreHub host with an ingress rule to the browser listener
   only:
   ```yaml
   ingress:
     - hostname: lorehub.example.com
       service: http://127.0.0.1:4300
       originRequest:
         httpHostHeader: 127.0.0.1:4300   # the API answers only its loopback Host
     - service: http_status:404
   ```
   Never route the runner (4301) or admin (4302) ports through the tunnel.
4. Set `auth` to `cloudflare-access` with the team domain and AUD tag, then restart the API. The
   API's unit allows outbound IPv4 and IPv6, which the key fetch needs.
5. Check that the configured ingress can't be bypassed before real use (D031). Every LoreHub
   listener still binds loopback, and a request without a valid token is 401 even from the
   host itself.

## Backup and restore

Principals, grants and community marks are tables of the job store (migration 4). The existing
online backup (`scripts/ops/backup.sh`, `lorehub-jobs backup`) copies them, and the existing
restore (`scripts/ops/restore.sh`) brings them back. There is nothing extra to back up. See
[operations.md](operations.md#backup-and-restore).

## Limitations and risks

- **Not verified with a real Cloudflare account.** Token verification is tested with a synthetic
  issuer that has its own RS256 keys and Access-shaped claims. The live key fetch from
  `cloudflareaccess.com`, the tunnel, and the `httpHostHeader` rewrite are unverified.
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
