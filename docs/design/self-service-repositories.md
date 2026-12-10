# Self-service repository management: feasibility and design

**Status: S1 implemented (PR #38); S2, repository creation, implemented (PR #39; operator guide:
[repository-provisioning.md](../repository-provisioning.md)); S3, discovery of LoreHub-created
repositories, implemented on `feature/s3-discovery-enrollment` for review (operator guide:
[discovery.md](../discovery.md#enrolled-repositories)). The text below is the design as reviewed;
each implementation's deviations are listed in its PR. S3 stores no branch: the default branch is
read from Lore on each pass.**
Originally: proposal for independent review and owner decision. Roadmap stage 2 of the owner-approved sequence (decisions "Owner-approved staged
roadmap" and "Owner direction: self-service repositories deferred").
Design only: no repository creation, no live repository mutation, no deployment.

Revision 2 corrects findings F093–F097 of the first review (planning `e079003`); see
[§14](#14-revision-history). Decisions SS-1 to SS-14 remain pending owner approval.

Baseline: main `82e5655` (PR #36), Lore SDK `@lore-vcs/sdk` 0.15.0, Lore server v0.15.0
(tag `v0.15.0`, commit `ff0e65de98db84c8d258d2739a9335c029aaf0e2`). Source references below
point at that tag.

## 1. Summary

The workflow the owner asked for (signed-in users create private repositories, own them,
see owned and shared repositories apart, and share them with scoped collaborators) fits the
existing design: verified issuer + subject principals, SQLite grants keyed by server key and
Lore repository id, and API-side enforcement before every read. It needs two schema
migrations (a third if S3 stores enrollments), a few browser and admin routes, and a provisioning path with its own credential.

Investigating the real SDK and server changed three assumptions in the plan.

1. **Lore 0.15.0 does not gate repository creation.** Any authenticated token can create a
   repository, including a `read`-only token (Tier 1) and a token scoped to another repository
   (Tier 2). This was observed on a disposable server and matches the source
   ([§3.3](#33-probe-on-a-disposable-lore-0150-server)). So LoreHub can enforce creation rules
   only for creation that goes through LoreHub. Anyone holding any Lore token can still create
   repositories directly. The existing LoreHub read token and runner token can too.
2. **Lore's recorded `creator` is not trustworthy ownership evidence.** It is the token's `sub`
   for stock clients. But the server copies a client-supplied `creator` without a check, and
   Lore subjects are not LoreHub principals: they come from our own token issuer (`alice`,
   `lorehub`). So ownership of repositories created outside LoreHub must be assigned by the
   administrator. Lore's creator is shown only as a hint ([§6](#6-existing-repositories-migration-and-ownership-assignment)).
3. **On the current deployment, "private" means private in LoreHub only.** The pilot runs
   Tier 1 (global grants): every valid Lore token reaches every repository, so LoreHub grants
   do not restrict the Lore CLI. Native per-repository isolation needs Tier 2 with
   per-repository resource claims in each person's token, which LoreHub, or a service fed by
   it, would have to mint. Even then creation stays ungated. This is a separate, optional
   stage that needs an owner decision ([§5](#5-native-lore-authorization-and-direct-cli-access)).

Recommended stages ([§11](#11-recommended-implementation-stages)):
- **S1:** ownership roles, owned/shared lists, owner-managed read sharing, admin owner
  assignment and transfer. No Lore writes.
- **S2:** creation through LoreHub on explicitly enabled servers, with a separate provisioning
  token, a reserved intent, single-flight attempts, recovery and limits.
- **S3:** discovery of LoreHub-created repositories, within the existing target limit.
- **S4 (optional):** native per-repository enforcement through LoreHub-issued Tier 2 tokens.

Decisions SS-1 to SS-14 are in [§10](#10-decisions-requiring-owner-approval).

## 2. Scope

In scope:
- create a repository through LoreHub;
- private by default (in LoreHub; see [§5](#5-native-lore-authorization-and-direct-cli-access)
  for the Lore CLI);
- the creator becomes owner;
- owned and shared repositories listed apart;
- owners manage scoped collaborators;
- assignment of existing and CLI-created repositories;
- failure handling, limits and security boundaries.

Out of scope, as the plan says:
- organizations or groups;
- deleting or renaming repositories through LoreHub;
- generalized write access through LoreHub (LoreHub stays a read-only Lore client apart
  from the one provisioning call);
- public hosting or community rollout;
- a new identity system or passwords;
- inferring ownership from commit authors or email;
- Godot/Unity.

## 3. Evidence

### 3.1 SDK 0.15.0 (`node_modules/@lore-vcs/sdk`, from EpicGames/lore-js)

| Fact | Where |
|---|---|
| `repositoryCreate(globals, { repositoryUrl, description?, id?, ... })` creates a repository on the remote and a local instance at `globals.repositoryPath`. Event `REPOSITORY_CREATE` carries `id`, `name` and the local `path`. | `dist/index.d.ts` (`repositoryCreate`), `dist/types/args/index.d.ts` `LoreRepositoryCreateArgs`, `dist/types/events/index.d.ts` `LoreRepositoryCreateEventData` |
| `id` is optional; "set to empty string to generate a new ID". The caller can choose the id. | `LoreRepositoryCreateArgs.id` |
| `repositoryInfo` returns `creator` ("Name of the user who created the repository") and `created` (ms). `repositoryList` returns only `id` and `name`. | `LoreRepositoryDataEventData`, `LoreRepositoryListEntryEventData` |
| There is `repositoryDelete`, `repositoryRename` (keeps the id), and repository metadata get/set/clear. There is **no** call to manage grants, ACLs or permissions. Auth calls only log in, list and resolve the caller's own identities. | `dist/functions/ffi.d.ts` export list |
| Notifications cover branches and locks only (`NOTIFICATION_BRANCH_CREATED/DELETED/PUSHED`, `RESOURCE_LOCKED/UNLOCKED`). There is no repository-created event. | `dist/types/enums/index.d.ts` |
| With an `accessToken`, the SDK refuses `globals.identity` ("the access token already names the identity it acts as"), so a stock client cannot set another creator. | probe, [§3.3](#33-probe-on-a-disposable-lore-0150-server) case 4 |

### 3.2 Server v0.15.0 source ([EpicGames/lore](https://github.com/EpicGames/lore), MIT)

| Fact | Source (`lore-server/src/…` unless noted) |
|---|---|
| The v1 create handler is wired **without** an authorizer. Delete gets one. | [`grpc/repository/v1/service.rs#L112-L129`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/repository/v1/service.rs#L112-L129) |
| The partition-access layer checks only reachability ("Reaching a partition is the whole `read` check; handlers that write … make their own check"). A request that names no partition passes straight through. | [`grpc/tower/partition_access.rs#L27-L29`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/tower/partition_access.rs#L27-L29), [`#L102`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/tower/partition_access.rs#L102), [`#L135`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/tower/partition_access.rs#L135) |
| `creator` = the request's `creator` if non-empty, else the JWT identity. The comment says "caller-set if permitted", but the handler checks no permission. The legacy `urc.rpc` handler also copies `req.creator` and `req.created`. The proto says "If set, the caller must have permission to attribute repositories to other identities". | [`grpc/repository/v1/repository_create.rs#L143-L146`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/repository/v1/repository_create.rs#L143-L146), [`grpc/handlers/repository_create.rs#L94-L95`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/handlers/repository_create.rs#L94-L95), [`lore-proto/proto/lore/repository/v1/repository.proto#L81-L84`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-proto/proto/lore/repository/v1/repository.proto#L81-L84) |
| Create is idempotent on a caller-chosen id: the same id and name again succeeds ("early out create successful"). A name held by another id, or an id holding another name, is `ALREADY_EXISTS`. | [`repository_create.rs#L260-L308`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/repository/v1/repository_create.rs#L260-L308) |
| Name rules: at most 1000 bytes; `/`-separated segments of ASCII alphanumerics, `-`, `_` and `.`; no empty or dot-leading segment. A name that parses as another id is refused. Description at most 65,536 bytes. | [`lore-revision/src/repository.rs#L4210-L4234`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-revision/src/repository.rs#L4210-L4234), [`repository_create.rs#L202-L258`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/repository/v1/repository_create.rs#L202-L258) |
| Administration (delete, branch protection): `owner` or `admin`, or `write` **only for the recorded creator** (`CreatorOnly`). | [`grpc/mod.rs#L549-L571`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/mod.rs#L549-L571), [`grpc/repository/v1/repository_delete.rs#L79`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/repository/v1/repository_delete.rs#L79) |
| Tier 1 (`GlobalGrantsAuthorizer`): actions are global; "Any authenticated principal reaches every partition on this tier". | [`authnz/global_grants_authorizer.rs#L14`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/authnz/global_grants_authorizer.rs#L14), [`#L46`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/authnz/global_grants_authorizer.rs#L46) |
| Tier 2 (`ResourceGrantsAuthorizer`): per-repository grants from the token's `resource_claim`, entries `{resource_id: "urc-<id>", permission: [...]}`, merged per repository. A token with an empty claim is a "login token" that can look any repository up but read none. | [`authnz/resource_grants_authorizer.rs#L14`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/authnz/resource_grants_authorizer.rs#L14), [`#L155`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/authnz/resource_grants_authorizer.rs#L155) |
| Tier 2 needs `[server.auth.oidc] resource_template` or `scope_template` (clients exchange tokens per repository, RFC 8693). `implicit_actions` is refused with Tier 2. | [`settings.rs#L335`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/settings.rs#L335), probe |
| Optionally, the server registers each created repository with an external ReBAC "auth service" or "user service" **before** storing it (`RepositoryRegistry::add`). Neither service is part of the open-source server; our deployment configures neither (`Unregistered`). | [`authnz/repository_registry.rs#L87`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/authnz/repository_registry.rs#L87), [`repository_create.rs#L311`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/grpc/repository/v1/repository_create.rs#L311) |
| Server hooks (`HookPoint::RepositoryCreate`, pre-hooks can veto) are Rust modules compiled into the server, not configurable webhooks. | [`hooks/mod.rs#L21`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/hooks/mod.rs#L21), [`#L71`](https://github.com/EpicGames/lore/blob/v0.15.0/lore-server/src/hooks/mod.rs#L71) |
| Docs: "Repository delete and branch protection … need `owner` or `admin`, or `write` for the repository's creator". The caller's identity is "read from the token" (`identity` claim, else `sub`). The action required to create a repository is not documented. | [Lore server configuration reference, Authentication](https://epicgames.github.io/lore/reference/lore-server-config/#authentication) |

### 3.3 Probe on a disposable Lore 0.15.0 server

Run on 2026-12-08 on the development machine. Official `loreserver-v0.15.0-x86_64-pc-windows-msvc`
release, loopback only, its own throwaway store. A stand-in issuer
(`scripts/ops/lore-token.ts`, `lore-issuer.ts`) minted short-lived tokens. The client was the
repository's SDK 0.15.0. No pilot, no persistent server and no real data were touched. The
probe scripts stayed in the session scratchpad. Windows only, one run each: this is evidence of
behavior, not a test suite.

**Tier 1** (the pilot's mode: `permission_claim = "lore_actions"`, `implicit_actions = []`,
`baseline_access = "reachable"`):

| # | Case | Result |
|---|---|---|
| 1 | list, no token | 16 Not authenticated |
| 2 | create with a `read`-only token | **succeeds**; `creator` = `reader` (the token's `sub`) |
| 3 | create with `read,write` | succeeds; `creator` = `writer` |
| 4 | create with `globals.identity = "alice"` plus a token | refused client-side (code 3) |
| 5 | create an existing name (new id) | refused: "already exist with id … which does not match" (the SDK surfaces it as code −1 with a message) |
| 6 | explicit id; the same id and name again; the same id with another name | ok; **ok (idempotent)**; refused (already exists) |
| 7 | name `bad%20name`; a 300-character name | refused (invalid URL); accepted |
| 8 | list with a `read` token | every repository |
| 9 | delete another writer's repository with `write` | 17 Not authorized (`CreatorOnly`) |

**Tier 2** (`resource_claim = "resources"`, `resource_template = "urc-{id}"`):

| # | Case | Result |
|---|---|---|
| T1 | create with a login token (no resource entries) | **succeeds** |
| T2/T3 | create id X / id Y with a token scoped `read,write` to X | both **succeed**: creation is not checked against the scope |
| T5/T6 | list with a scoped token / a login token | every repository (`baseline_access = "reachable"`) |
| T7 | clone X with a token scoped `read` to X | succeeds |
| T8 | clone X with a token scoped to another id | 79 Not found (concealed) |
| T9 | clone X with a login token | 17 |
| T10/T11 | delete X with `write` on X, not creator / with `owner` on X | 17 / succeeds |
| C6 | delete with `write`, as recorded creator | succeeds |
| C3 | token scoped to the id in upper case | 17: ids must be lower-case hex |

Upstream quirks seen:
- Tier 2 entries must use the literal field `permission`. With `permission_claim` set to another
  name, the server failed to decode the token ("missing field `permission`") and refused
  everything.
- A `urc-*` wildcard token got 79 on clone by name (C4); not investigated.

## 4. Architecture

```text
browser ─ Access JWT ─> LoreHub API (browser listener)
                          │ verified principal (issuer+subject), CSRF/origin check
                          │ SQLite: principals, repository_grants(role), creators, provisioning
                          ├─ read path (existing): RepositoryGuard → LoreBrowser (read token)
                          ├─ owner path (new): grants only, by repository id, no Lore call
                          └─ create path (new): Provisioner → lore-client.createRepository
                                                   (per-server provisioning token, explicit id)
admin ─ admin token ─> admin listener: owners, creators, provisioning list/retry/abandon
team CLI ─ Lore token ─> Lore server (native auth; Tier 1 today, Tier 2 optional, §5)
```

Boundaries kept:
- lore-client stays the only SDK caller.
- The provisioning call is a new, narrowly named lore-client operation; nothing else in
  LoreHub writes to Lore.
- Grants stay in the job store (same backup/restore).
- Grants and every ownership check stay keyed by server key and repository id, never by name.
- The API process holds the data-dir lock, so it is the only writer, and all SQLite writes use
  `BEGIN IMMEDIATE` as everywhere in jobs-sqlite. Transactions never span an `await`: no Lore
  call happens inside one. No new service, lock or database is added.
- The browser read path is unchanged except for list annotations and create-eligible servers
  ([§4.2](#42-creation-flow)).

### 4.1 Data model and provisioning states

Main `82e5655` has migrations 1–4. S1 adds migration 5, S2 adds migration 6, and S3 adds
migration 7 if it stores enrollments. If another change merges a migration first, each stage
takes the next free number; migrations stay append-only and are never renumbered after merge.

```sql
-- Migration 5 (S1): roles on the existing grant row. Existing rows become 'read'.
ALTER TABLE repository_grants ADD COLUMN role TEXT NOT NULL DEFAULT 'read'
  CHECK (role IN ('read', 'owner'));
CREATE INDEX repository_grants_owners ON repository_grants (server, repository_id)
  WHERE role = 'owner';

-- Migration 6 (S2): who may create on which server (SS-1), and the creation intents.
CREATE TABLE repository_creators (
  principal_id INTEGER NOT NULL REFERENCES principals (id),
  server TEXT NOT NULL CHECK (/* server key */),
  allowed_at INTEGER NOT NULL CHECK (allowed_at >= 0),
  PRIMARY KEY (principal_id, server)
) STRICT;

CREATE TABLE repository_provisioning (
  repository_id TEXT PRIMARY KEY CHECK (/* 32 lower-case hex, chosen by LoreHub */),
  server TEXT NOT NULL CHECK (/* server key */),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description TEXT NOT NULL CHECK (length(description) <= 1000),
  principal_id INTEGER NOT NULL REFERENCES principals (id),  -- who asked; never changes
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'failed', 'abandoned')),
  failure TEXT CHECK ((state = 'failed') = (failure IS NOT NULL) AND (failure IS NULL OR
    failure IN ('name_taken', 'invalid_name', 'refused', 'retries_exhausted'))),
  creates INTEGER NOT NULL DEFAULT 0 CHECK (creates >= 0),   -- native create calls made
  next_attempt_at INTEGER NOT NULL,
  requested_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
-- At most one live intent per name on a server (concurrent LoreHub requests).
CREATE UNIQUE INDEX provisioning_pending_name ON repository_provisioning (server, name)
  WHERE state = 'pending';
CREATE INDEX provisioning_by_principal ON repository_provisioning (principal_id, requested_at);
```

- **Owner** implies read. An owner is a grant row with `role = 'owner'`, so every existing read
  check (`canReadRepository`, `readableRepositories`) keeps working unchanged.
- **Collaborator** is a `read` grant (SS-5). LoreHub itself only reads, so a LoreHub `write`
  role would mean nothing unless native tokens carry it (S4).
- **Provenance is not ownership.** A `complete` provisioning row records, permanently, who
  asked for the repository through LoreHub and when. That is the only trustworthy creator
  record. The current owners are the owner grants, which the administrator can change
  ([§4.8](#48-collaborators-and-owners)). Admin views show both; the browser shows owners.
  Lore's own `creator` field for these repositories names the provisioning subject
  ([§4.4](#44-provisioning-credential)).

Provisioning states:

| State | Terminal | Meaning | Counts toward limits |
|---|---|---|---|
| `pending` | no | admitted; Lore's outcome not yet confirmed. Reserves the name within LoreHub. | yes |
| `complete` | yes | Lore listed the intent's id, and the owner grant was written in the same transaction | while the repository has an owner grant ([§7.1](#71-quotas-and-rate-limits)) |
| `failed` | yes | `name_taken`, `invalid_name`, `refused` (Lore refused definitively) or `retries_exhausted` | no (the hourly rate still counts it) |
| `abandoned` | yes | the administrator ended a pending intent | no (the hourly rate still counts it) |

Every transition leaves `pending` with a conditional update (`… WHERE repository_id = ? AND
state = 'pending'`). A terminal row never changes again. A new request makes a new intent with
a new id; nothing reopens a terminal one.

### 4.2 Creation flow

**Eligibility (F093).** Creating is a capability per server, separate from reading:
- the server is enabled for provisioning in the configuration (`provisioning.servers`, with its
  own token, [§9](#9-api-contracts-proposed)); and
- the principal has a `repository_creators` row for that server (SS-1).

An eligible principal sees the server in `GET /api/servers` (with `canCreate: true`) even with
no readable repository, and `GET /api/servers/{s}/repositories` answers `200 []` instead of
404, so a principal with zero grants can create their first repository. Eligibility lists no
repository and grants no read: the repository list stays filtered by grants (and community)
exactly as today.

Steps:
1. **Admission** (browser listener; no Lore call, nothing written if refused):
   - verified principal (not development mode, SS-12);
   - same-origin check ([§8](#8-security-boundaries));
   - the principal is eligible on the server;
   - name and description valid under LoreHub's stricter rules ([§7](#7-concurrency-duplicates-limits-and-unauthorized-requests)).
2. **Reservation** (one transaction):
   - recheck eligibility;
   - check every limit of [§7.1](#71-quotas-and-rate-limits), counting `pending` intents;
   - check that no `pending` row holds the name on that server;
   - generate a random 128-bit id (lower-case hex), retrying on a collision with an existing
     provisioning row;
   - insert `state = 'pending'`, `creates = 0`, `next_attempt_at = now`.

   From here on, the name is reserved within LoreHub, the id is fixed, and the quota is held.
3. **Attempt:** the request starts (or joins) the intent's attempt ([§4.3](#43-one-provisioning-attempt))
   and waits for it for at most 10 s. The attempt does not depend on the request: if the
   browser disconnects or the wait ends, the attempt goes on.
4. **Answer** from the intent's state when the wait ends:

| State | Answer |
|---|---|
| `complete` | `201` with the repository, `access: "owner"`. It is private in LoreHub: one owner grant, no community mark. |
| `failed/name_taken` | `409 name_taken` |
| `failed/invalid_name` | `400 invalid_name` |
| `failed/refused` | `502 lore_error` |
| still `pending` | `202 { provisioning: { id, state: "pending", … } }`; the web app polls `GET /api/provisioning/{id}` |

### 4.3 One provisioning attempt

**Single flight (F094).** The initial request, periodic recovery and `lorehub-admin
provisioning retry` all drive an intent through one in-process registry keyed by intent id.
If an attempt for that intent is active, a caller joins it instead of starting another. The
admin listener runs in the same process, so it sees the same registry. One API process per
data directory (the existing data-dir lock) makes this sufficient; no distributed lock is
needed.

An attempt, for one `pending` intent:
1. **List** the server (`repositoryList`, through the API's existing limiter and deadlines),
   then classify ID first:
   - **the intent's id is listed** (under any name, so a rename is reconciled before any name
     collision): complete (step 4) with the listed name;
   - **the id is absent and the name is listed under another id:** `failed/name_taken`;
   - **neither is listed:** go on to step 2;
   - **the list failed:** the attempt ends; the intent stays `pending` with a backoff.
2. **Budget:** if the intent has used its native creates (5) or is older than 24 hours, it
   becomes `failed/retries_exhausted` and the attempt ends. Otherwise, one transaction
   increments `creates` (conditional on `pending`).
3. **Create:** `createRepository(server, name, id, description)` with that server's
   provisioning token, in a private working directory `<dataDir>/provisioning/<id>`. The SDK
   insists on a local instance, which is removed afterwards (best effort, like clones). Then
   **list again** and classify as in step 1, with one more case: the id is absent, the name is
   absent and the call failed definitively (invalid argument: `failed/invalid_name`;
   unauthenticated or not authorized: `failed/refused`). Anything else (the call succeeded or
   its outcome is unknown, but the id is not listed) leaves the intent `pending` with a backoff
   of 1, 2, 5, 15 and 30 minutes. The SDK's own error code is never trusted alone: it reports
   `ALREADY_EXISTS` only as code −1 plus text (probe 5), and a timed-out call may have
   succeeded.
4. **Complete** (one transaction): `UPDATE … SET state = 'complete' WHERE repository_id = ?
   AND state = 'pending'`. Only if that changed a row, insert the requester's owner grant
   `(principal, server key, id, listed name, role 'owner')`. Otherwise roll back: someone else
   ended the intent, and nothing is granted. Every other terminal transition is equally
   conditional.

**Native-operation lifetime.** Native Lore calls cannot be cancelled. When the limiter's
deadline passes, today's callers get `timeout` while the native call keeps its slot until it
settles (`packages/lore-client/src/limiter.ts`). The provisioning operation therefore reports
when its native call has actually settled, and an attempt stays registered, and so blocks
recovery, retry and abandonment of that intent, until then. A timed-out create is treated as
an unknown outcome: the attempt lists again after it settles. If the process exits while a
call is in flight, the intent stays `pending` and recovery takes it up after restart; a create
the Lore server completes late is then found by id, or is repeated idempotently with the same
id and name (§3.2).

### 4.4 Provisioning credential

- A **separate Lore token** per enabled server, with its own subject (`lorehub-provisioner`),
  minted by root with the existing `lore-token.ts mint ... --out`. It is kept in its own file
  (`provisioning.servers.<id>.loreAccessTokenFile`) with today's file checks: regular file, not
  readable by others, owned by the API user. It is sent only over `lores://` or to a loopback
  server, like every Lore token today (`checkTokenServers`).
- **Actions: `read` only** (SS-3).
  - In Tier 1 that is enough to create (probe 2).
  - It cannot push: pushing needs `write`. It cannot delete anything: delete needs `owner` or
    `admin`, or `write` for the recorded creator (§3.2).
  - **No automatic escalation.** If a later Lore release requires more than `read` to create,
    creation fails (`failed/refused`, shown in admin status) until the owner decides whether
    to mint a more privileged provisioning token, after reviewing what that action allows on
    that release. LoreHub never asks for or mints one itself.
- It is used **only** by the provisioning operation. Today lore-client keeps one process-wide
  token (`useLoreAccessToken`, `packages/lore-client/src/sdk.ts`). The provisioning operation
  passes its token per call, without touching the browsing token. The redactor covers every
  token.
- The browsing/discovery read token and the runner token are unchanged and never used to
  create.
- **Honest limit:** Lore 0.15.0 does not stop those tokens from creating repositories either
  (probe 2, T1). The separation gives least privilege, attribution and auditing within LoreHub.
  It does not cut a capability that Lore already gives every token.
- Lore records `creator = lorehub-provisioner` for repositories created through LoreHub. The
  SDK refuses to send a different identity with a token (probe 4), and we do not want to rely
  on the server's unchecked `creator` field anyway (SS-4).
- The provisioning token never reaches the runner, the worker or the browser.

### 4.5 Recovery of pending intents

Recovery reconciles **only** intents that are still `pending`. Terminal intents are never
revisited.

- **Startup is not blocked.** The API opens its listeners without calling Lore for
  provisioning. Reads never wait for provisioning, and a Lore server that keeps failing costs
  only the recovery pass's own limiter slot.
- **Passes:** every 60 s while `pending` rows exist, and when an admin retry asks for one. A
  pass takes at most 10 intents whose `next_attempt_at` has come and that have no active
  attempt, oldest first, and drives them one at a time through [§4.3](#43-one-provisioning-attempt).
  It therefore uses at most one limiter slot, and its length is bounded by 10 intents times the
  existing per-call deadlines.
- **Provisioning disabled** for a server (configuration removed): its `pending` intents are
  left untouched and shown by admin status, so an operator can stop recovery, for example
  after a restore.

Admin operations:
- `lorehub-admin provisioning list [--state <s>]`: intent, server, name, requester, state,
  failure, creates, ages, and whether an attempt is active.
- `retry <id>`: only for a `pending` intent (otherwise 409 `provisioning_not_pending`); it
  clears the backoff and drives the intent, joining an active attempt. A terminal intent is
  not reopened: the user asks again, with a new id.
- `abandon <id>`: only for a `pending` intent without an active attempt; while a native call
  is in flight it answers 409 `provisioning_active`, and the administrator tries again after
  it settles. It sets `abandoned` and releases the name reservation and quota in LoreHub. If
  the repository nonetheless exists in Lore, it is an ordinary unassigned repository
  ([§6](#6-existing-repositories-migration-and-ownership-assignment)).

### 4.6 What recovery guarantees, and what it does not

LoreHub and Lore are two systems with no shared transaction. The design gives these
guarantees, and no more (F096):
- **Exactly one completion per intent.** An intent becomes `complete` at most once, and its
  owner grant is written in the same transaction, for the id the intent chose.
- **No grant for an id Lore did not list.** The owner grant is written only after a listing,
  taken after the attempt's last create call, showed the intent's id.
- **A pending intent is resolved while Lore is reachable:** within its budget (5 creates, 24
  hours) it becomes `complete`, or `failed` with a reason.
- **LoreHub never deletes or renames a Lore repository.** The plan excludes it, and the
  provisioning token can't delete anyway.

Not guaranteed, with the handling for each:

| Case | Result | Handling |
|---|---|---|
| The intent ends `abandoned` or `failed/retries_exhausted`, or is lost to a restore, and the repository exists in Lore anyway (late create) | an unassigned repository | `access unassigned` shows it, with Lore's `creator = lorehub-provisioner` and any provisioning row as hints; the administrator assigns an owner |
| The repository is deleted outside LoreHub after completion | the owner grant remains (stale); reads answer 404 `repository_not_found`, as today | `access revoke --repository-id … --orphan` ([§4.8](#48-collaborators-and-owners)); the quota is held until then |
| The repository is deleted outside LoreHub before the attempt's listing | LoreHub can't tell "never created" from "created and deleted", so a remaining create may create it again under the same id and name (whether Lore lets a deleted id be reused is unverified) | rare (a deletion within the attempt window needs `owner`/`admin`, or `write` as creator); the administrator can abandon the intent |
| The repository is renamed outside LoreHub | the id is found first, so the intent completes under the new name; later lists show the current name | existing rule: grants follow the id |
| Restore from a backup older than an intent | the intent and any grant made since are gone | the repository, if created, is unassigned |
| Restore from a backup holding a `pending` intent | recovery reconciles it by id | after a restore, disable provisioning, review `provisioning list`, abandon what is unwanted, then re-enable |
| Restore of a `complete` row and owner grant revoked since | the grant is back (existing restore semantics for grants) | the administrator revokes it again |

### 4.7 Owned and shared lists

- `readableRepositories` gains the role.
- The repository list answers `access: "owner" | "read" | "community"` per repository. If
  there are several sources, the strongest wins: owner > read > community.
- The web app shows "Your repositories" (owner) and "Shared with you" (read and community, the
  latter labelled), using Primer's existing list and tab components.
- No new query per repository: the grants come from one indexed query, as today.

### 4.8 Collaborators and owners

**Owner routes are bound to the repository id (F095).** They are addressed by id,
`/api/servers/{s}/repositories/{id}/collaborators`, never by name. They read and write the
grant table only: no Lore call, no name resolution and no mirror access, so the F078 rule (no
repository read before its id is authorized) is untouched.

Every owner request is one transaction, with no `await` inside:
1. check that the caller holds `role = 'owner'` on exactly (server key, id); otherwise roll
   back and answer 404 `repository_not_found`, like an unreadable repository;
2. resolve the target principal (by subject, issuer defaulting to the Access issuer, or by
   exact email; an ambiguous email is refused, as in the existing admin flow);
3. apply the change and check the invariants below;
4. commit.

A grant revoked between two requests therefore takes effect on the next one, and a caller
demoted by the administrator cannot complete a mutation that started earlier.

Owner rules:
- Owners add and remove `read` grants of principals who have signed in once (SS-7).
- A `read` grant never lowers an owner. Adding read for a principal who is already an owner
  answers 409 `owner_change_admin_only` and changes nothing. Removing an owner, the caller
  included, answers the same. Owners are changed only by the administrator (SS-6), so a browser
  request can never reduce a repository's owner count.
- **Emails.** An owner's collaborator list shows, for each principal with a grant on that
  repository, the email recorded at their last sign-in (or none). Nobody else sees the list.
  There is no directory search. An owner adding by email learns whether that exact address has
  signed in (`principal_not_found`); that is accepted for the trusted team (SS-7).
- **Community is independent (D031).** These routes don't touch community marks. The list
  shows `community: true` when the repository is marked, so an owner knows that removing a
  grant does not hide it from other signed-in users.
- Each change is logged with the acting principal, the target principal, the server key, the
  repository id and the role.

**Last-owner invariant**, on every mutation path, browser and admin: a repository with at least
one owner grant keeps at least one, unless the administrator explicitly orphans it.
Unassigned repositories (no owner) remain allowed.

Admin paths (`lorehub-admin access`):
- `grant … [--role owner]`: the default role is `read`. The grant upsert keeps the stronger
  role (`role = CASE WHEN excluded.role = 'owner' THEN 'owner' ELSE role END`), so the existing
  command, run without `--role`, never lowers an existing owner. The answer reports the role
  kept.
- `demote …`: owner to read. Refused with 409 `last_owner` for the only owner.
- `revoke …`: refused with 409 `last_owner` for the only owner, unless `--orphan` is given
  (logged; the repository becomes unassigned). This is the cleanup for deleted repositories and
  departed principals.
- `transfer <server> <repository> --to <principal> [--from <principal> [--keep-read]]`: in one
  transaction the target becomes owner and `--from` loses ownership (removed, or kept as read).
- Admin commands that name a repository by name resolve it to an id first, as today; the
  transaction then uses that id. `--repository-id` addresses one exactly.
- There is no principal deletion today. One added later must keep this invariant.

## 5. Native Lore authorization and direct CLI access

What each enforcement point can actually guarantee:

| Question | LoreHub API | Lore, Tier 1 (pilot today) | Lore, Tier 2 with LoreHub-issued tokens (S4) |
|---|---|---|---|
| Who can read a repository's content | grants (verified per request) | **every token holder**: grants not enforced | the repositories in the person's token |
| Who can push | nobody (LoreHub doesn't push; a LoreHub grant gives no push) | holders of a token with `write`, on every repository. LoreHub's read, runner and provisioning tokens have no `write` and cannot push. | holders of `write` in that repository's token entry |
| Who can create | eligible principals on enabled servers | **any token**, even `read` | **any token** |
| Who can delete | nobody through LoreHub | `owner`/`admin`, or `write` + recorded creator | per repository `owner`, or `write` + creator |
| Names visible in `repository list` | filtered by grants | every name (`reachable`); none at all (`denied`) | the same |
| Revocation latency | next request | token expiry (no revocation list) | token expiry |

Conclusions:
- **Under Tier 1, privacy is LoreHub-only.** "Private" and sharing control who can view a
  repository in LoreHub. They are not Lore access control.
  - A collaborator with a Lore CLI token can already read every repository on the server, and
    push to every one if the token has `write`.
  - A user without a Lore token can't use the CLI at all.
  - This is acceptable only for one trusted small team, which is the current scope
    (D023/D031). The UI and docs must say so ("Private and sharing control who can view this
    repository in LoreHub. Lore CLI access is managed by your administrator."). LoreHub must
    not claim more.
- **Native isolation needs Tier 2 (S4).** Until S4, LoreHub must not describe native access as
  isolated.
- **Creation cannot be restricted natively in Lore 0.15.0**, whatever the tier. The only native
  control is who holds a Lore token at all.
  - Repositories that token holders create directly are allowed. They appear to LoreHub as
    unassigned ([§6](#6-existing-repositories-migration-and-ownership-assignment)).
  - Reporting the ungated create and the unchecked `creator` to Epic is SS-10. The proto
    promises a permission check for creator attribution. Nothing has been reported.
- **S4 (optional): native per-repository enforcement.** The Lore server switches to Tier 2.
  LoreHub, or a separate small signer process it feeds, mints each person a short-lived Lore
  token, with `sub` = a LoreHub-chosen stable id for the principal and
  `resources = [{resource_id: "urc-<id>", permission: [...]}]` for exactly their grants.
  - The person fetches it from LoreHub ("CLI token" page) and sets `LORE_ACCESS_TOKEN`.
  - Requirements and costs:
    - the issuer's signing key must not live in the API's account (a separate signer
      process/user with a tiny local interface);
    - revocation is bounded by token lifetime, so keep it short (hours);
    - a new repository needs a new token;
    - LoreHub's own read token needs an entry for every served repository (re-minted on
      change), or a wildcard (C4 needs investigation first);
    - `baseline_access` still exposes names;
    - CLI usability (frequent token refresh) is untested;
    - it needs a migration of every team token.
  - The alternative upstream path is RFC 8693 token exchange (`token_exchange_issuer`). LoreHub
    would then implement an exchange endpoint, which is much larger.
  - Recommendation: do not build S4 until the team has users who must not see each other's
    repositories through the CLI (SS-2).

## 6. Existing repositories, migration and ownership assignment

- Migration 5 makes every existing grant `read`. No owner is created automatically, and no
  existing access changes.
- **Unassigned repository:** a repository on a configured server with no owner grant,
  including any created directly through Lore. The admin sees them with
  `lorehub-admin access unassigned <server>`, which shows the name, id, Lore's recorded
  `creator`, `created`, any existing grants, and any provisioning row for that id (its
  requester and state).
- **Assignment is explicit:**
  `lorehub-admin access grant <server> <repository> --email <e> --role owner` (or `--subject`).
  It uses the existing admin route with a new `role` field and is logged as now.
- **Why Lore's `creator` is a hint only** (SS-8):
  - it is a Lore token subject, from a different namespace than Cloudflare principals;
  - stock clients can't forge it, but the server accepts a client-sent `creator` without a
    check (§3.2), so a modified client could;
  - for LoreHub-created repositories it names the provisioner.

  A hint may be shown, but nothing is granted from it.
- **When automatic association could become acceptable** (future, owner decision), all of
  these at once:
  - the Lore server version enforces creator attribution (verified in source and by probe);
  - the person's Lore token is issued by LoreHub with `sub` bound to their principal (S4);
  - the repository was created after that token scheme started.

  Even then: LoreHub's provisioning rows remain the primary record, and email or commit authors
  are never used.
- Repository renamed in Lore: grants follow the id; the display name refreshes from the list.
  Deleted and recreated under the same name: new id, no grants, unassigned (existing rule).

## 7. Concurrency, duplicates, limits and unauthorized requests

| Case | Handling |
|---|---|
| Two LoreHub requests, same name | the partial unique index on `pending` names: the second gets 409 `provisioning_pending` before Lore is called |
| LoreHub vs CLI, same name | Lore binds the name to one id. The attempt's ID-first listing sees `name → other id`: `failed/name_taken`, 409. LoreHub never grants an id it did not choose. |
| Same user double-submits | 409 for the second while the first is pending. The web form disables itself and shows the pending state (`GET /api/provisioning/{id}`). |
| Request, recovery and admin retry on one intent | one attempt at a time (single flight, [§4.3](#43-one-provisioning-attempt)); terminal transitions are conditional on `pending` |
| Admin abandon during a native call | 409 `provisioning_active` |
| Retry after an unknown outcome | the same id and name: idempotent in Lore; never a second repository |
| Name already used by a repository the user can't see | 409 `name_taken` with no further detail. This tells the user that the name exists, which is unavoidable because names are global per Lore server. Accept (SS-9). |
| LoreHub name rules (stricter than Lore) | `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`: one segment, at most 100 characters, not 32 hex characters (Lore refuses names that parse as an id), description at most 1000 characters |
| Disk growth | Lore has no quotas; pushes are outside LoreHub. Out of scope; the operations doc keeps the low-space monitor guidance. |
| Lore unreachable | the intent is admitted and stays `pending` (202); recovery completes it when Lore returns, within its budget |
| No token or invalid token | 401 (existing), nothing written |
| Signed in, not eligible on a server it can read | 403 `forbidden`, nothing written (eligibility is the user's own capability, so no concealment is needed) |
| Server unknown, or neither readable nor create-eligible for the principal | 404 `unknown_server`, nothing written (existing concealment) |
| Owner route on a repository id where the caller is not an owner | 404 `repository_not_found`, nothing written |
| Development mode | create and collaborator routes answer 404 (no principal to own anything) |
| Cross-site request | refused before admission ([§8](#8-security-boundaries)) |

### 7.1 Quotas and rate limits

Limits (defaults, configurable; SS-11), all checked and reserved in the reservation transaction
of [§4.2](#42-creation-flow), so concurrent requests cannot both pass a limit:

| Limit | Default | Counts |
|---|---|---|
| per principal and server | 10 | the principal's `pending` intents there, plus `complete` LoreHub-created repositories there on which it holds an owner grant |
| per principal, in flight | 2 | its `pending` intents |
| per principal, rate | 10 per rolling hour | intents it was admitted for, whatever their outcome (failures and abandonments are not refunded; rows are durable, so a restart doesn't reset it) |
| per server | 200 | `pending` intents plus `complete` LoreHub-created repositories with at least one owner grant |
| per server, in flight | 20 | `pending` intents |

Answer: 429 `quota_exceeded`, with `Retry-After` when only the hourly rate is exceeded. A
request refused before admission (invalid name, not eligible, name pending, cross-site) writes
nothing, makes no Lore call and is not counted.

Accounting:
- **Admitted:** counts at once (reservation).
- **Complete:** moves from in-flight to owned; still counts.
- **Failed or abandoned:** released, except from the hourly rate.
- **Owners change** (admin grant, transfer or demote): a LoreHub-created repository counts for
  each principal holding an owner grant on it, so a transfer moves the count to the new owner.
  An admin transfer may take the recipient over its limit; that is shown in admin views and
  blocks only that principal's new creations.
- **Last owner orphaned by the administrator:** released.
- **Deleted outside LoreHub:** not detected; it counts until the administrator removes the
  stale grant.
- Repositories assigned by the administrator but not created through LoreHub never count.

### 7.2 Discovery capacity (S3)

Discovery today takes 1–100 configured targets (`MAX_DISCOVERY_TARGETS`,
`docs/discovery.md`), and a failing server costs up to the request timeout per target and pass.
S3 keeps that bound (F097):
- Store-backed enrollments of LoreHub-created repositories (server key, repository id, default
  branch) and configured targets share the one limit of 100, counted together. A configured
  target for the same repository id counts once, and its branches win.
- A repository is enrolled at completion when there is room. When there isn't, it is created
  and owned normally but not enrolled: the state is recorded, logged, counted in admin status,
  and shown to the owner ("Automatic reports are not enabled for this repository: discovery is
  at its limit. Ask your administrator."). Nothing is skipped silently and the limit is never
  bypassed.
- The administrator enrolls or unenrolls with `lorehub-admin discovery enroll|unenroll
  <server> --repository-id <id>`, within the same limit.
- The per-server creation limit (200) is deliberately independent: creation is not refused for
  lack of discovery capacity.

## 8. Security boundaries

**Credentials**:

| Credential | Accepted on | Never |
|---|---|---|
| Access JWT (a person) | browser listener: reads, create, collaborator changes on their own repositories | admin, runner |
| Admin token | admin listener: roles, owner assignment and transfer, creators, provisioning recovery | browser, runner |
| Runner token | runner listener | browser, admin |
| Lore read token (API) | browsing and discovery | creating |
| **Lore provisioning token (new, per enabled server)** | the provisioning operation only | browsing, runner, worker, browser, logs |

**Rules:**
- **First state-changing browser routes.** Cloudflare Access adds the JWT from its cookie, so a
  cross-site form or fetch would arrive authenticated. Mutating routes therefore require all
  of these:
  - method POST, PUT or DELETE;
  - `Content-Type: application/json` (a cross-site form can't send it without a CORS
    preflight, and LoreHub answers no CORS);
  - an `Origin` header equal to the configured public origin (new `auth.publicOrigin`, e.g.
    `https://lorehub.example.com`, required when mutations are on);
  - a custom header `X-LoreHub-Request: 1`.

  A failure answers 403 `forbidden_origin`, and nothing is read or written.
- **Authorization before effects, rechecked at the write:**
  - create: eligibility and limits are checked at admission and again inside the reservation
    transaction; no Lore call is made for a refused request;
  - owner routes: the owner role on the exact repository id is checked inside the same
    transaction that writes ([§4.8](#48-collaborators-and-owners));
  - eligibility never makes a repository readable.
- **Concealment:** owner routes on a repository the caller does not own answer 404
  `repository_not_found`, as reads do (D031).
- **No provider-claim trust:** the creator is the verified principal. The email is display and
  lookup only.
- **Audit:** create, complete, fail, abandon, grant, revoke, role change, transfer and orphan are
  logged with principals and ids, never tokens. Admin status counts `pending` and `failed`
  intents and active attempts.

## 9. API contracts (proposed)

Browser listener (`packages/api-types` additions):

```ts
// GET /api/me (extended, S2)
interface Me {
  mode: "cloudflare-access" | "development";
  principal: { issuer: string; subject: string; email: string | null } | null;
  capabilities: { createRepositoryOn: string[] };     // new: server ids where the principal is eligible
}

// GET /api/servers (extended, S2): readable servers plus create-eligible ones (F093)
interface ServerSummary { id: string; label: string; canCreate?: boolean }

// GET /api/servers/{s}/repositories (extended; same filtering; 200 [] on an eligible server with none)
interface RepositorySummary { server: string; name: string; id: string; access?: "owner" | "read" | "community" }

interface ProvisioningSummary {
  id: string; server: string; name: string; requestedAt: number;
  state: "pending" | "complete" | "failed" | "abandoned";
  failure?: "name_taken" | "invalid_name" | "refused" | "retries_exhausted";   // only when failed
}

// POST /api/servers/{s}/repositories      body { name: string; description?: string }
//   201 { repository: RepositorySummary & { access: "owner" } }
//   202 { provisioning: ProvisioningSummary }               (state "pending")
//   400 invalid_name | bad_request · 403 forbidden | forbidden_origin · 404 unknown_server
//   409 name_taken | provisioning_pending · 429 quota_exceeded · 502 lore_error
// GET /api/provisioning            the caller's own intents, newest 20
// GET /api/provisioning/{id}       own intents only; others 404 not_found
//   200 { provisioning: ProvisioningSummary }

// Owner routes, by repository id (F095); a non-owner gets 404 repository_not_found
// GET    /api/servers/{s}/repositories/{id}/collaborators
//   200 { repositoryId, name, community: boolean,
//         collaborators: { issuer, subject, email: string | null, role: "owner" | "read" }[] }
// PUT    /api/servers/{s}/repositories/{id}/collaborators   body { email } | { subject, issuer? }
//   201 added | 200 already read | 404 principal_not_found | 409 ambiguous_email | owner_change_admin_only
// DELETE /api/servers/{s}/repositories/{id}/collaborators   body { subject, issuer? }
//   200 | 404 grant_not_found | 409 owner_change_admin_only
```

New `ErrorCode` values: `invalid_name`, `name_taken`, `provisioning_pending`, `quota_exceeded`,
`forbidden`, `forbidden_origin`, `principal_not_found`, `ambiguous_email`, `grant_not_found`,
`owner_change_admin_only`. (`last_owner`, `provisioning_active` and `provisioning_not_pending`
are admin-only.)

Admin listener / `lorehub-admin`:
- `access grant ... [--role owner|read]` (`role` added to the existing grant route, default
  `read`, never lowering an owner), `access demote`, `access revoke ... [--orphan]`,
  `access transfer` ([§4.8](#48-collaborators-and-owners));
- `access unassigned <server>`;
- `access creators list|allow|deny <server> --email|--subject`;
- `provisioning list|retry <id>|abandon <id>`;
- S3: `discovery enroll|unenroll <server> --repository-id <id>`;
- `status` gains `provisioning: { pending, active, failed }` and, in S3, discovery capacity and
  not-enrolled counts.

Configuration:
- `provisioning: { servers: { "<server id>": { loreAccessTokenFile } }, limits? }`. Absent, or
  a server not listed: creation off there.
- `auth.publicOrigin` (required once provisioning or collaborator routes are on).

## 10. Decisions requiring owner approval

All pending. Reviewer recommendations are noted in planning; none is an owner decision.

| ID | Decision | Recommendation |
|---|---|---|
| SS-1 | Who may create repositories through LoreHub | Admin allow-list per server (`repository_creators`), default nobody, on servers explicitly enabled for provisioning. Eligibility shows the server, never its repositories (F093). Alternative: every signed-in principal. |
| SS-2 | Accept that, under Tier 1, privacy and sharing are LoreHub-only and do not restrict the Lore CLI | Accept for the single trusted team only, say so in the UI and docs, and do not describe native access as isolated before S4. Revisit S4 when the CLI must separate users. |
| SS-3 | Provisioning token: separate subject per enabled server, `read` only, TLS or loopback only | Yes. No automatic escalation: if Lore starts gating create, creation fails until the owner decides on a more privileged token. |
| SS-4 | Lore's `creator` names `lorehub-provisioner` for LoreHub-created repositories | Accept; LoreHub's provisioning row is the provenance record, owner grants are the current owners. |
| SS-5 | Collaborator role = LoreHub `read` only | Yes until S4. |
| SS-6 | Who can add owners, transfer ownership or orphan a repository | Admin only, with the last-owner invariant on every path ([§4.8](#48-collaborators-and-owners)). Optionally owners later. |
| SS-7 | Invite only people who have signed in once; owners see collaborators' recorded emails | Yes (matches the existing admin flow; no pending email invitations). Accept that adding by email reveals whether that address has signed in. |
| SS-8 | Existing and CLI-created repositories: explicit admin assignment, Lore `creator` as a hint | Yes; no automatic association in Lore 0.15.0. |
| SS-9 | `name_taken` reveals that a name exists on the server | Accept (names are global per server). |
| SS-10 | Report to Epic that creation is ungated and `creator` is unchecked | A private report through Epic's security process; the owner decides whether and when. Nothing has been submitted. |
| SS-11 | Limits, accounting and name rules in [§7](#7-concurrency-duplicates-limits-and-unauthorized-requests) | Accept the defaults, configurable. |
| SS-12 | Creation and collaborator routes off in development mode | Yes. |
| SS-13 | LoreHub-created repositories enrolled in discovery automatically (S3, default branch) | Yes in S3, within the shared 100-target limit, visibly not enrolled when full ([§7.2](#72-discovery-capacity-s3)). Pre-existing repositories stay configured as today. |
| SS-14 | Pilot: Lore 0.15.0 lets the LoreHub read and runner tokens create repositories (shown on the disposable server only) | Accept as a known upstream limitation without a pilot reproduction. Reproducing it on the Acer would leave a repository the read token cannot delete, so it would need explicit authorization. |

## 11. Recommended implementation stages

Each stage is a separate PR, assigned, reviewed and merged by the owner; D028 testing applies.

**S1: ownership and sharing (no Lore writes).**
- Contents:
  - migration 5 (role column);
  - role-aware grant store with the non-lowering upsert and the last-owner invariant;
  - `access` on lists;
  - owned/shared UI with the LoreHub-only privacy notice;
  - id-addressed collaborator routes with the CSRF guard and `auth.publicOrigin`;
  - admin `--role`, `demote`, `revoke --orphan`, `transfer` and `unassigned`;
  - docs.
- Acceptance:
  - migration keeps every existing grant readable and makes no owners;
  - an owner sees the repository under "Your repositories" and a read grantee under "Shared
    with you";
  - an owner adds a signed-in user's read grant, and that user sees it on their next request;
  - removal is effective on the next request;
  - a non-owner, or an owner of another id, gets 404 on collaborator routes, with nothing
    written;
  - adding read for an owner, or removing an owner, from the browser gets 409 and changes
    nothing;
  - `access grant` without `--role` leaves an owner an owner;
  - the last owner can't be demoted, revoked or transferred away without `--orphan`;
  - a cross-origin or form-encoded mutation gets 403 with no write;
  - backup/restore keeps roles;
  - focused tests plus one full suite at the merge gate.

**S2: creation through LoreHub.**
- Contents:
  - migration 6 (creators and provisioning tables);
  - lore-client `createRepository` with a per-call token, redaction and a settled signal;
  - per-server provisioning config and token file checks;
  - eligibility in `/api/me` and `/api/servers`;
  - the flow, attempt and recovery of [§4.2](#42-creation-flow)–[§4.5](#45-recovery-of-pending-intents);
  - limits and accounting;
  - admin provisioning and creators commands;
  - New-repository UI;
  - docs, including the minting command and the restore procedure.
- Acceptance:
  - an eligible principal with zero grants sees the server and creates their first
    repository, which appears owned and private in LoreHub (no other principal sees it);
  - eligibility shows no repository and allows no read;
  - a duplicate name gets 409 without a second repository;
  - a killed API between create and completion completes on restart with exactly one owner,
    without delaying reads at startup;
  - a forced unknown outcome retries idempotently (one repository), and the budget ends in
    `failed/retries_exhausted`;
  - a request, a recovery pass and an admin retry on one intent make one native call at a time;
    abandon during a call gets 409; a completion after abandonment grants nothing;
  - concurrent requests at the limit admit only up to the limit, with pending intents counted;
  - an ineligible user gets 403 (404 if the server is otherwise hidden) with no Lore call;
  - the provisioning token never appears in logs or the runner environment;
  - verification on a disposable Lore 0.15 server, plus an owner-authorized scratch creation on
    the pilot (a name the owner chooses and can delete).

**S3: discovery for owned repositories.**
- Contents: store-backed enrollments (server key, repository id, default branch) for
  repositories created through LoreHub, within the shared target limit; admin enroll/unenroll;
  config targets remain.
- Acceptance: a push to a newly created repository is reported without configuration changes;
  configured and store-backed targets together never exceed 100; at the limit a new repository
  is visibly not enrolled, and nothing is skipped silently.

**S4 (optional, separate owner decision): native per-repository Lore access.**
- Contents:
  - a Tier 2 server configuration;
  - a signer outside the API account;
  - LoreHub-issued short-lived per-person tokens;
  - a migration of team tokens and the LoreHub service token.
- Design and probe first (wildcard behavior, token refresh in the CLI, `baseline_access`).
- Required before LoreHub may describe native access as isolated; creation stays ungated.

## 12. Unresolved questions

1. Whether a later Lore release gates `RepositoryCreate` or checks `creator` attribution (the
   proto promises the latter). Re-check on each upgrade; it changes SS-3, SS-8 and S4.
2. Whether Lore lets a deleted repository id be created again
   ([§4.6](#46-what-recovery-guarantees-and-what-it-does-not)). It matters only for a
   deletion inside an attempt's window; check on the disposable server in S2.
3. The `urc-*` wildcard returning 79 on clone by name (C4): a client lookup detail or a server
   rule. This matters only for S4's service token.
4. With `baseline_access = "denied"`, `repository list` returns nothing even to writers
   (observed in item 4). LoreHub's list then needs ids from its own store; this matters only if
   name secrecy from CLI users is ever required.
5. Lore CLI behavior with frequently rotated Tier 2 tokens: there is no refresh for
   `LORE_ACCESS_TOKEN`, so the user would paste a new token (S4 usability).

## 13. Validation of this proposal

Documentation only; no product code changed, so no test suite was run (D028). The evidence is:
- source reading of SDK 0.15.0 type declarations and server tag `v0.15.0`;
- the official configuration reference;
- one probe on a disposable local Lore 0.15.0 server in Tier 1 and Tier 2 configurations
  ([§3.3](#33-probe-on-a-disposable-lore-0150-server)): Windows build, single runs, about 20
  minutes including setup.

Nothing was run against the pilot or any persistent server. The probe scripts were not
committed. Revision 2 changed the design only; it added no probe.

## 14. Revision history

| Revision | Change |
|---|---|
| 1 (`fa7c3de`) | First proposal. |
| 2 | F093: create eligibility per server, separate from read visibility ([§4.2](#42-creation-flow)). F094: single-flight attempts, conditional terminal transitions, native-call lifetime, bounded non-blocking recovery ([§4.3](#43-one-provisioning-attempt), [§4.5](#45-recovery-of-pending-intents)). F095: id-addressed owner routes with transactional recheck, no owner lowering, last-owner invariant on browser and admin paths ([§4.8](#48-collaborators-and-owners)). F096: ID-first reconciliation and stated limits of recovery ([§4.6](#46-what-recovery-guarantees-and-what-it-does-not)). F097: reserved quotas counting pending intents, accounting and release, rate limit, discovery within the 100-target limit ([§7.1](#71-quotas-and-rate-limits), [§7.2](#72-discovery-capacity-s3)). Also: LoreHub-only privacy under Tier 1, push needs `write`, no automatic escalation of the provisioning token, terminal states, migration numbering, email visibility. |
