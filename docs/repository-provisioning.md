# Repository creation through LoreHub (self-service S2)

People the administrator allows can create Lore repositories from LoreHub. The person who asks
becomes the repository's only owner, so it is **private in LoreHub** until they share it
([access-control.md](access-control.md#owners-and-collaborators)). Design:
[design/self-service-repositories.md](design/self-service-repositories.md) §4.1–4.6 and §7, with
decisions SS-1 to SS-14.

What this does **not** change: Lore's own authorization. Under Lore 0.15.0 (Tier 1), every
Lore token can reach every repository on its server, and the team's `read,write` tokens can
also create repositories directly. LoreHub privacy controls who can view a repository **in
LoreHub** only ([operations.md](operations.md#lore-authentication), SS-2).

## Configuration

Creation is enabled per server, under `provisioning` in the API configuration. Without that
section, nobody can create, and the API behaves as before.

```json
"auth": { "mode": "cloudflare-access", "teamDomain": "...", "audience": "...", "publicOrigin": "https://lorehub.example.com" },
"loreAccessTokenFile": "/etc/lorehub/lore.token",
"provisioning": {
  "servers": { "main": { "loreAccessTokenFile": "/etc/lorehub/lore-provisioner.token" } },
  "limits": { "ownedPerPrincipal": 10, "pendingPerPrincipal": 2, "admissionsPerHour": 10, "perServer": 200, "pendingPerServer": 20 }
}
```

The API refuses to start if:
- `auth.mode` is not `cloudflare-access`. Development mode has no people to own anything.
- `auth.publicOrigin` is missing. Creation is a state-changing request, and those are refused
  without it.
- A server id is not configured.
- A provisioning token file is the browsing `loreAccessTokenFile`.
- The server's URL isn't `lores://` or loopback, like every Lore token.
- A limit is unknown, or not an integer from 1 to 10000.

`limits` is optional; the values above are the defaults.

### The provisioning token

The provisioning token is a **separate Lore token per server**, with its own subject. It is
minted **read-only**, which is enough to create under Lore 0.15.0. As root, using the issuer
from [operations.md](operations.md#lore-authentication):

```sh
$M --subject lorehub-provisioner --actions read --days 365 \
  --out /etc/lorehub/lore-provisioner.token --owner "$(id -u lorehub):$(id -g lorehub)"
```

- The API reads the file at start, with the same checks as every token file: a regular file,
  not readable by others, and owned by the API user.
- It is sent **only** on create calls, per call. Listing and browsing keep using the read
  token, which is never sent on a create.
- It never reaches the runner, a worker or the browser. Logs are redacted of it.
- **No automatic escalation.** If a later Lore release needs more than `read` to create,
  creation fails with `refused`, and LoreHub never asks for more. The owner decides whether
  to mint a more privileged token, after reviewing what it allows on that release.
- Lore records `lorehub-provisioner` as the creator of every repository created through
  LoreHub. LoreHub's own record of who asked is the intent's requester and the owner grant.

## Who may create

Two conditions both apply:
- the server is enabled under `provisioning`;
- the administrator allowed the person on that server.

Allowing someone grants no read access. Having grants doesn't allow anyone to create.

```sh
lorehub-admin access creators allow main --email alice@example.com   # after alice has signed in once
lorehub-admin access creators allow main --subject <sub> [--issuer <url>]
lorehub-admin access creators list [main]
lorehub-admin access creators deny main --email alice@example.com
```

A person who may create sees the server on the home page with **New repository**, even when
they have no repository there yet. Their repository list is then empty, and LoreHub makes no
Lore call for it. `/api/me` lists the servers in `capabilities.createRepositoryOn`, and
`/api/servers` marks them `canCreate`.

Denying someone stops new requests at once. Requests already admitted stay pending and complete
as usual. `deny` lists those requests: abandon them if they are unwanted (below).

## What happens when someone creates a repository

1. **Admission.** One job store transaction checks that the person may create on the server,
   that no pending request in LoreHub holds the name, and the limits. It then chooses a random
   repository id and records a *provisioning intent* (`pending`). A refusal writes nothing.
2. **One attempt, by id first.** LoreHub lists the server fresh, then:
   - The intent's id is listed: the intent completes. The requester's owner grant on exactly
     that id is written in the same transaction. If LoreHub never made a create call for the
     id, it is not LoreHub's repository: the intent fails `id_taken`, with no grant.
   - The id is absent but the name is listed under another id: the intent fails `name_taken`,
     with no grant. A name collision never grants access to the other repository.
   - Otherwise the create call is counted, then made with the provisioning token. LoreHub
     lists again and decides as above. If Lore refused definitively, the intent fails
     `invalid_name` (bad arguments) or `refused` (not authenticated or not authorized).
     Anything else stays pending with a backoff, including an unknown outcome or a timeout.
3. **The answer.** The request waits up to 10 seconds for the attempt:
   - created: 201;
   - still being created: 202, and the web page polls `GET /api/provisioning/{id}` every 3 s;
   - failed: 409 `name_taken`, 400 `invalid_name`, or 502 for the others.

Lore names are case-sensitive (verified): `Game` and `game` are different repositories.

### Guarantees

- **No duplicate repository.** Every create for an intent uses the same id and name. On Lore
  0.15.0 a repeated create with the same id and name returns the existing repository
  (verified). The confirming listing decides by id.
- **Single flight.** Within the API process, one attempt per intent runs at a time. A
  request, a recovery pass and an admin retry join the running attempt. An attempt keeps the
  intent until the native call has actually settled, even after its caller timed out.
  Meanwhile the intent can't be retried or abandoned (409 `provisioning_active`). One API
  process holds the data directory, so no other lock is needed.
- **End once.** Every transition out of `pending` is conditional. A database trigger refuses
  any change to an ended intent, so a late result can't revive an abandoned or failed intent,
  or grant anything after it.
- **Recovery without blocking startup.** A recovery pass runs every minute, once all listeners
  are up. Each pass takes at most 10 due intents, one at a time, and passes never overlap. A
  crash between counting a create and making it is finished by the next pass (verified on a
  disposable server).
- **Create budget, not a deadline.** An intent fails `retries_exhausted` after 5 counted create
  calls, or 24 hours after the request, checked before each create. Backoff: 1, 2, 5, 15 and
  30 minutes. While the server can't be listed at all, no create is counted, and the intent
  stays pending past 24 hours. It ends at the first attempt that can list again.
- **Disabled servers are left alone.** If a server is removed from `provisioning`, its pending
  intents are neither attempted nor retryable (409 `provisioning_disabled`). They can still be
  listed and abandoned.

### Limits

Limits are checked in the admission transaction, against intents and grants:

| Limit | Counts | Default |
|---|---|---|
| `ownedPerPrincipal` | repositories created through LoreHub on the server that the person owns now, plus their pending intents there | 10 |
| `pendingPerPrincipal` | the person's pending intents (all servers) | 2 |
| `admissionsPerHour` | the person's admitted requests in the last hour (all servers); answered 429 with `Retry-After` | 10 |
| `perServer` | repositories created through LoreHub on the server that still have an owner, plus pending intents there | 200 |
| `pendingPerServer` | pending intents on the server | 20 |

A refused limit is 429 `quota_exceeded`. Transferring ownership moves the count. Repositories
granted by the administrator, and failed or abandoned intents, count toward none of these limits,
except that every admitted request counts toward the hourly rate.

## Administrator commands

```sh
lorehub-admin provisioning list [--state pending|complete|failed|abandoned] [--limit <n>]
lorehub-admin provisioning retry <id>     # a pending intent of an enabled server, now (joins an active attempt)
lorehub-admin provisioning abandon <id>   # a pending intent with no attempt in flight: ends it, grants nothing
lorehub-admin access stale <server id>    # grants and community marks whose repository id the server no longer lists
lorehub-admin status                      # "provisioning": enabled servers, intents per state, active attempts, pending on disabled servers, last pass
```

The routes are:
- `GET /admin/v1/provisioning`;
- `POST /admin/v1/provisioning/{id}/retry|abandon`;
- `GET|POST /admin/v1/access/creators[/allow|/deny]`;
- `GET /admin/v1/access/stale?server=`.

`access unassigned` shows the intent behind a repository LoreHub created.

**Abandoning** stops LoreHub only. If Lore already created the repository, it stays on the
server, unassigned in LoreHub. Use `access unassigned` and `access grant --role owner`, or
delete it with Lore's tools.

**Failures that need the administrator:**
- `id_taken`: the server already lists the id LoreHub chose before LoreHub asked for it. See
  restore below.
- `refused`: check the provisioning token: expired, or a Lore release that needs more.
- `retries_exhausted`: the server kept failing. Check whether the repository exists
  (`access unassigned`), then grant ownership or ask the person to try again.

## Deleted repositories, id reuse and stale grants

Lore 0.15.0 accepts a create with the id of a **deleted** repository, under the same name or
another (verified on a disposable server). LoreHub keys grants by id, so a grant left on a
deleted repository's id would apply to any later repository created with that id.

- LoreHub never chooses such an id: it draws ids that no intent, grant or community mark uses.
- A create made **outside** LoreHub can still choose a deleted repository's id on purpose.
  Lore's CLI chooses a random one otherwise.
- **When a repository is deleted, revoke its grants and community mark.** `lorehub-admin access
  stale <server>` lists every grant and mark whose id the server no longer lists. Revoke them by
  `--repository-id` (`access revoke ... --orphan` for the last owner).
- A repository deleted and made again under its old name gets a new id and no grants,
  as before.

## Backup and restore

A restored job store may hold pending intents whose outcome on the server is newer than the
backup. Before starting a restored API, **remove the server from `provisioning`** (or the whole
section). Then:

1. Start the API and list the pending intents: `provisioning list --state pending`.
2. For each one, check the server: `access unassigned`, with the intent shown beside the
   repository.
3. Abandon intents that should not continue. Grant ownership by hand where Lore has the
   repository.
4. Enable provisioning again. Any intents still pending continue.

An intent restored with no create counted, whose id Lore now lists, fails `id_taken`. Its
repository is then unassigned; grant ownership by hand. This is the safe outcome: LoreHub
never takes ownership of a repository it can't show it asked for.

## Verification

- **Unit and integration tests** (no Lore server):
  - [packages/jobs-sqlite/test/provisioning.test.ts](../packages/jobs-sqlite/test/provisioning.test.ts):
    migration 6, creators, end-once, limits, id choice;
  - [apps/api/test/provisioning.test.ts](../apps/api/test/provisioning.test.ts): the API with a
    fake Lore whose create calls the test settles by hand;
  - [apps/cli/test/admin.test.ts](../apps/cli/test/admin.test.ts) and
    [apps/web/test/provisioning.test.ts](../apps/web/test/provisioning.test.ts).
- **Disposable Lore 0.15.0 server** (Windows build, loopback, 2026-12-08). Checked against the
  real API with a synthetic Access issuer and separate read and provisioning tokens:
  - first creation by a person with no grants (201, owner, private to others);
  - a person who may not create is refused;
  - a duplicate name gives 409 `name_taken` with no grant;
  - names are case-sensitive;
  - a repeated native create with the same id and name returns the same repository;
  - a crashed intent is finished by recovery after a restart (API up in 60 ms, intent complete
    0.3 s later);
  - no token appears in the API's log.

  The persistent pilot server was not used.

## Limitations

- Lore's authorization is unchanged (Tier 1). Team tokens can still create repositories
  directly, and those appear unassigned in LoreHub. Discovery of such repositories is S3;
  native per-repository authorization is S4.
- Names are unique per server, not per person. A name in use, or pending in LoreHub, is refused.
- The 24-hour budget doesn't bound how long an intent can stay pending while its server is
  unreachable.
- Single flight relies on one API process per data directory, which is already enforced.
- Deleting a repository through LoreHub is not offered.
