# Self-service repository management: feasibility and design

**Status: proposal for independent review and owner decision. Nothing here is implemented or
approved.** Roadmap stage 2 of the owner-approved sequence (planning `3bf320d`, decisions
"Owner-approved staged roadmap" and "Owner direction: self-service repositories deferred").
Design only: no repository creation, no live repository mutation, no deployment.

Baseline: main `82e5655` (PR #36), Lore SDK `@lore-vcs/sdk` 0.15.0, Lore server v0.15.0
(tag `v0.15.0`, commit `ff0e65de98db84c8d258d2739a9335c029aaf0e2`). Source references below
point at that tag.

## 1. Summary

The workflow the owner asked for (signed-in users create private repositories, own them,
see owned and shared repositories apart, and share them with scoped collaborators) fits the
existing design: verified issuer + subject principals, SQLite grants keyed by server key and
Lore repository id, and API-side enforcement before every read. It needs one schema
migration, a few browser and admin routes, and a provisioning path with its own credential.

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
3. **LoreHub grants do not reach the Lore CLI on the current deployment.** The pilot runs
   Tier 1 (global grants): every valid token reaches every repository. Lore can enforce
   per-repository access natively (Tier 2, per-repository resource claims in the token), but
   only if the token issuer puts each person's repositories into their token. That means
   LoreHub, or a service fed by it, would have to mint the team's Lore tokens. This is a
   separate, optional stage that needs an owner decision
   ([§5](#5-native-lore-authorization-and-direct-cli-access)).

Recommended stages ([§11](#11-recommended-implementation-stages)):
- **S1:** ownership roles, owned/shared lists, owner-managed read sharing, admin owner
  assignment. No Lore writes.
- **S2:** creation through LoreHub with a separate provisioning token, an intent record,
  idempotent retry, recovery and limits.
- **S3:** discovery of LoreHub-created repositories from the store.
- **S4 (optional):** native per-repository enforcement through LoreHub-issued Tier 2 tokens.

Decisions SS-1 to SS-14 are in [§10](#10-decisions-requiring-owner-approval).

## 2. Scope

In scope:
- create a repository through LoreHub;
- private by default;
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
                          │ SQLite: principals, repository_grants(role), provisioning, creators
                          ├─ read path (existing): RepositoryGuard → LoreBrowser (read token)
                          └─ create path (new): Provisioner → lore-client.createRepository
                                                   (provisioning token, explicit id)
admin ─ admin token ─> admin listener: owner assignment, creators, provisioning recovery
team CLI ─ Lore token ─> Lore server (native auth; Tier 1 today, Tier 2 optional, §5)
```

Boundaries kept:
- lore-client stays the only SDK caller.
- The provisioning call is a new, narrowly named lore-client operation; nothing else in
  LoreHub writes to Lore.
- Grants stay in the job store (same backup/restore).
- Grants stay keyed by server key and repository id, never by name.
- The browser read path is unchanged except for list annotations.

### 4.1 Data model (jobs-sqlite migration 5)

```sql
-- Roles on the existing grant row. Existing rows become 'read' (default), so nothing changes.
ALTER TABLE repository_grants ADD COLUMN role TEXT NOT NULL DEFAULT 'read'
  CHECK (role IN ('read', 'owner'));

-- Who may create repositories through LoreHub (SS-1). Absent row: may not.
CREATE TABLE repository_creators (
  principal_id INTEGER PRIMARY KEY REFERENCES principals (id),
  allowed_at INTEGER NOT NULL CHECK (allowed_at >= 0)
) STRICT;

-- One row per creation attempt through LoreHub: the intent, written before Lore is called.
CREATE TABLE repository_provisioning (
  repository_id TEXT PRIMARY KEY CHECK (/* 32 lower-case hex, chosen by LoreHub */),
  server TEXT NOT NULL CHECK (/* server key */),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description TEXT NOT NULL CHECK (length(description) <= 1000),
  principal_id INTEGER NOT NULL REFERENCES principals (id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'failed', 'abandoned')),
  failure TEXT CHECK (failure IS NULL OR failure IN ('name_taken', 'invalid_name', 'refused', 'abandoned_by_admin')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  requested_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
-- At most one live intent per name on a server (concurrent LoreHub requests).
CREATE UNIQUE INDEX provisioning_pending_name ON repository_provisioning (server, name)
  WHERE state = 'pending';
```

- **Owner** implies read. An owner is a grant row with `role = 'owner'`, so every existing read
  check (`canReadRepository`, `readableRepositories`) keeps working unchanged.
- **Collaborator** is a `read` grant (SS-5). LoreHub itself only reads, so a LoreHub `write`
  role would mean nothing unless native tokens carry it (S4).
- **Provenance:** a `complete` provisioning row records that the repository was created
  through LoreHub, by whom and when. That is the only trustworthy creator record. Lore's own
  `creator` field for these repositories names the provisioning subject ([§4.3](#43-provisioning-credential)).

### 4.2 Creation flow

The API process holds the data-dir lock, so it is the only writer. SQLite transactions use
`BEGIN IMMEDIATE`, as everywhere in jobs-sqlite.

1. **Admission** (browser listener):
   - verified principal (not development mode, SS-12);
   - same-origin check ([§8](#8-security-boundaries));
   - the principal is in `repository_creators`;
   - name and description valid under LoreHub's stricter rules ([§7](#7-concurrency-duplicates-limits-and-unauthorized-requests)).
2. **Intent** (one transaction):
   - check the limits (per principal, per server, in-flight);
   - check that no `pending` row holds the name;
   - generate a random 128-bit id (lower-case hex), retrying on a collision with an existing
     provisioning row;
   - insert `state = 'pending'`.

   From here on, the name is reserved within LoreHub and the id is fixed.
3. **Create:** `createRepository(server, name, id, description)` with the provisioning token,
   in a private working directory `<dataDir>/provisioning/<id>`. The SDK insists on a local
   instance, which is removed afterwards (best effort, like clones). The call is bounded by
   the existing limiter and deadline.
4. **Confirm:** `repositoryList` on the server must show `name → id`. This check is used
   instead of the SDK's error code, because the SDK reports `ALREADY_EXISTS` only as code −1
   plus text (probe 5).
5. **Grant** (one transaction):
   - insert the creator's owner grant `(principal, server key, id, name, role 'owner')`;
   - set the intent to `complete`.

   The grant and the completion commit together, so LoreHub can never mark a creation complete
   without its owner.
6. **Answer:** `201` with the repository. The repository is private: one owner grant, no
   community mark.

**Outcome of step 3 or 4 when not success:**

| Observation (after the call, from `repositoryList`) | Action | Answer |
|---|---|---|
| `name → id` (ours) | continue with step 5 (the create succeeded even if the call reported an error) | 201 |
| `name → other id` | intent `failed/name_taken` | 409 `name_taken` |
| name absent, and the call failed definitively (invalid argument, 16/17) | intent `failed/refused` (or `invalid_name`) | 400/502 |
| name absent and the outcome unknown (timeout, disconnect 28, slow down 31, list failed) | leave `pending`; recovery retries | 202 `{ provisioning: { id, state: "pending" } }` |

### 4.3 Provisioning credential

- A **separate Lore token** with its own subject (`lorehub-provisioner`), minted by root with the
  existing `lore-token.ts mint ... --out`. It is kept in its own file
  (`provisioning.loreAccessTokenFile`, same file checks as today: regular file, not readable
  by others, owned by the API user).
- **Actions: `read` only** (SS-3).
  - In Tier 1 that is enough to create (probe 2).
  - It cannot delete anything: delete needs `write` even for the creator. It cannot push
    either.
  - If an upstream release starts requiring `write` to create, the token is re-minted. Even
    then the provisioner could delete only repositories it created (`CreatorOnly`).
- It is used **only** by the provisioning operation. Today lore-client keeps one process-wide
  token (`useLoreAccessToken`, `packages/lore-client/src/sdk.ts`). The provisioning operation
  would pass its token per call, without touching the browsing token. The redactor would cover
  both tokens.
- The browsing/discovery read token and the runner token are unchanged and never used to
  create.
- **Honest limit:** Lore 0.15.0 does not stop those tokens from creating repositories either
  (probe 2, T1). The separation gives least privilege, attribution and auditing within LoreHub.
  It does not cut a capability that Lore already gives every token.
- Lore records `creator = lorehub-provisioner` for repositories created through LoreHub. The
  SDK refuses to send a different identity with a token (probe 4), and we do not want to rely
  on the server's unchecked `creator` field anyway (SS-4).
- The provisioning token never reaches the runner, the worker or the browser.

### 4.4 Recovery (intent pending, Lore state unknown)

Runs at API start (after the existing recovery, before listeners open) and every 60 s while
`pending` rows exist. It can also be triggered through admin.

For each `pending` row, oldest first, with at most 5 attempts per pass:
1. `repositoryList` on its server.
   - `name → id`: go to step 5 of the flow (owner grant plus `complete`).
   - `id` present under another name (renamed between create and recovery): grant by id (the
     grant follows the id) and complete it. The recorded display name is the current one.
   - `name → other id`: `failed/name_taken`.
   - Neither present: retry the **same** create (same id and name; idempotent per §3.2), up to
     a bounded number of attempts with backoff. After that, the row stays `pending` and admin
     status shows it.
2. The list fails: leave it for the next pass.

Guarantees:
- No Lore repository created through LoreHub is left without an owner once Lore is reachable.
- No owner grant exists for a repository Lore does not have, because the grant is written only
  after Lore lists it.
- LoreHub never deletes a Lore repository. The plan excludes deletion, and the provisioning
  token can't delete anyway.

Admin operations:
- `lorehub-admin provisioning list`;
- `retry <id>`;
- `abandon <id>`: marks the intent `abandoned/abandoned_by_admin`. It only releases the name
  reservation in LoreHub. If the repository does exist in Lore, it becomes an ordinary
  unassigned repository ([§6](#6-existing-repositories-migration-and-ownership-assignment)).

Backup and restore: the provisioning table is in the job store. A restore can bring back a
`pending` row whose repository was created after the backup; recovery then finds `name → id`
and completes it. A restored `complete` row whose grant was revoked later regains its owner
grant, because grants and rows restore together. That is the existing restore semantics for
grants (documented).

### 4.5 Owned and shared lists

- `readableRepositories` gains the role.
- The repository list answers `access: "owner" | "read" | "community"` per repository. If
  there are several sources, the strongest wins: owner > read > community.
- The web app shows "Your repositories" (owner) and "Shared with you" (read and community, the
  latter labelled), using Primer's existing list and tab components.
- No new query per repository: the grants come from one indexed query, as today.

### 4.6 Collaborator management

Owners manage `read` grants on their own repositories through the browser listener.

Rules:
- Only owners of that repository id. The owner check runs before anything else, and a
  non-owner gets 404 `repository_not_found`, exactly like an unreadable repository.
- The person must have signed in once (a recorded principal), found by email or subject
  (SS-7). The existing admin rule applies: an ambiguous email is refused.
- Owners add or remove `read` grants. They cannot change another owner, and cannot remove the
  last owner. Adding owners and transferring ownership are admin operations in S1 (SS-6).
- Revocation takes effect on the next request (existing behavior).
- Each change is logged with the acting principal, the target principal, the server key, the
  repository id and the role.
- Community visibility stays admin-only (D031).

## 5. Native Lore authorization and direct CLI access

What each enforcement point can actually guarantee:

| Question | LoreHub API | Lore, Tier 1 (pilot today) | Lore, Tier 2 with LoreHub-issued tokens (S4) |
|---|---|---|---|
| Who can read a repository's content | grants (verified per request) | **every token holder**: grants not enforced | the repositories in the person's token |
| Who can push | n/a (LoreHub doesn't push) | every `write` holder, any repository | per repository (`write` in the token entry) |
| Who can create | LoreHub creators allow-list | **any token**, even `read` | **any token** |
| Who can delete | nobody through LoreHub | `owner`/`admin`, or `write` + recorded creator | per repository `owner`, or `write` + creator |
| Names visible in `repository list` | filtered by grants | every name (`reachable`); none at all (`denied`) | the same |
| Revocation latency | next request | token expiry (no revocation list) | token expiry |

Conclusions:
- **Today, sharing in LoreHub is a LoreHub view permission, not Lore access control.**
  - A collaborator with a Lore CLI token can already read and push every repository on the
    server.
  - A user without a Lore token can't use the CLI at all.
  - This is acceptable for one trusted small team, which is the current scope (D023/D031). It
    must be stated in the UI ("Sharing controls who can view the repository in LoreHub; Lore
    CLI access is managed by your administrator") and in the docs. LoreHub must not claim more.
- **Creation cannot be restricted natively in Lore 0.15.0**, whatever the tier. The only native
  control is who holds a Lore token at all.
  - Repositories that token holders create directly are allowed. They appear to LoreHub as
    unassigned ([§6](#6-existing-repositories-migration-and-ownership-assignment)).
  - Report the ungated create and the unchecked `creator` to Epic (SS-10). The proto promises
    a permission check for creator attribution.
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
  `creator`, `created`, any existing grants, and whether LoreHub provisioning has a record.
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
| Two LoreHub requests, same name | the partial unique index on `pending` names: the second gets 409 `name_taken` before Lore is called |
| LoreHub vs CLI, same name | Lore binds the name to one id. The loser of the race sees `name → other id` at confirmation: `failed/name_taken`, 409. LoreHub never grants a repository whose listed id isn't its own. |
| Same user double-submits | 409 for the second while the first is pending. The web form disables itself and shows the pending state (`GET /api/provisioning/{id}`). |
| Retry after an unknown outcome | the same id and name: idempotent in Lore; never a second repository |
| Name already used by a repository the user can't see | 409 `name_taken` with no further detail. This tells the user that the name exists, which is unavoidable because names are global per Lore server. Accept (SS-9). |
| LoreHub name rules (stricter than Lore) | `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`: one segment (the web routes take the name as one path segment), at most 100 characters, not 32 hex characters (Lore refuses names that parse as an id), description at most 1000 characters |
| Limits (defaults, configurable; SS-11) | per principal: 10 repositories owned through LoreHub provisioning, 2 pending, 10 creations per hour; per server: 200 LoreHub-created repositories. Answer: 429 `quota_exceeded` with `Retry-After` for the rate limit. |
| Disk growth | Lore has no quotas; pushes are outside LoreHub. Out of scope; the operations doc keeps the low-space monitor guidance. |
| Lore unavailable | 503 `lore_unavailable` before the intent if the server is known unreachable, else a pending intent and 202 |
| No token or invalid token | 401 (existing), nothing written |
| Signed in, not allowed to create | 403 `forbidden`, nothing written (the creators table is the user's own capability, so no concealment is needed) |
| Development mode | create and collaborator routes answer 404 (no principal to own anything) |
| Cross-site request | refused before admission ([§8](#8-security-boundaries)) |
| Server id unknown, or no readable server | 404 `unknown_server`, existing behavior |

## 8. Security boundaries

**Credentials**:

| Credential | Accepted on | Never |
|---|---|---|
| Access JWT (a person) | browser listener: reads, create, collaborator changes on their own repositories | admin, runner |
| Admin token | admin listener: roles, owner assignment, creators, provisioning recovery | browser, runner |
| Runner token | runner listener | browser, admin |
| Lore read token (API) | browsing and discovery | creating |
| **Lore provisioning token (new)** | the provisioning operation only | browsing, runner, worker, browser, logs |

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
- **Authorization before effects:**
  - the owner check reads the grant table only;
  - the create check reads only the creators table and the limits;
  - no Lore call is made for a refused request.
- **Concealment:** owner routes on a repository the caller can't read answer 404
  `repository_not_found`, as reads do (D031).
- **No provider-claim trust:** the creator is the verified principal. The email is display and
  lookup only.
- **Audit:** create, complete, fail, abandon, grant, revoke and role change are logged with
  principals and ids, never tokens. Admin status counts `pending` and `failed` intents.

## 9. API contracts (proposed)

Browser listener (`packages/api-types` additions):

```ts
// GET /api/me (extended)
interface Me {
  mode: "cloudflare-access" | "development";
  principal: { issuer: string; subject: string; email: string | null } | null;
  capabilities: { createRepository: boolean };            // new
}

// GET /api/servers/{s}/repositories (extended; same filtering)
interface RepositorySummary { server: string; name: string; id: string; access?: "owner" | "read" | "community" }

// POST /api/servers/{s}/repositories      body { name: string; description?: string }
//   201 { repository: RepositorySummary & { access: "owner" } }
//   202 { provisioning: { id: string; state: "pending" } }
//   400 invalid_name | bad_request · 403 forbidden | forbidden_origin · 404 unknown_server
//   409 name_taken | provisioning_pending · 429 quota_exceeded · 503 lore_unavailable
// GET /api/provisioning/{id}   (own requests only; others 404 not_found)
//   200 { provisioning: { id, server, name, state: "pending" | "complete" | "failed", failure?: string } }

// GET    /api/repos/{s}/{repo}/collaborators                 owner only, else 404
//   200 { repositoryId, collaborators: { subject, issuer, email: string | null, role: "owner" | "read" }[] }
// PUT    /api/repos/{s}/{repo}/collaborators   body { email } | { subject, issuer? }  (role "read")
//   200 | 404 principal_not_found | 409 ambiguous_email
// DELETE /api/repos/{s}/{repo}/collaborators   body { subject, issuer? }
//   200 | 409 last_owner | 403 owner_change_admin_only
```

New `ErrorCode` values: `invalid_name`, `name_taken`, `provisioning_pending`, `quota_exceeded`,
`forbidden`, `forbidden_origin`, `principal_not_found`, `ambiguous_email`, `last_owner`,
`owner_change_admin_only`.

Admin listener / `lorehub-admin`:
- `access grant|revoke ... --role owner|read` (`role` added to the existing grant route,
  default `read`);
- `access unassigned <server>`;
- `access creators list|allow|deny --email|--subject`;
- `provisioning list|retry <id>|abandon <id>`;
- `status` gains `provisioning: { pending, failed }`.

Configuration:
- `provisioning: { loreAccessTokenFile, limits? }` (absent: creation off);
- `auth.publicOrigin` (required once provisioning or collaborator routes are on).

## 10. Decisions requiring owner approval

| ID | Decision | Recommendation |
|---|---|---|
| SS-1 | Who may create repositories through LoreHub | Admin allow-list (`repository_creators`), default nobody. Alternative: every signed-in principal (the Access policy already limits who can sign in). |
| SS-2 | Accept that LoreHub sharing is not Lore CLI access control (Tier 1) for now | Accept for the single trusted team, and say so in the UI and docs. Revisit S4 when the CLI must separate users. |
| SS-3 | Provisioning token: separate subject, `read` only | Yes. Re-mint with `write` only if upstream starts gating create. |
| SS-4 | Lore's `creator` names `lorehub-provisioner` for LoreHub-created repositories | Accept; LoreHub's provisioning record is the ownership source. |
| SS-5 | Collaborator role = LoreHub `read` only | Yes until S4. |
| SS-6 | Who can add owners or transfer ownership | Admin only in S1; optionally owners later. |
| SS-7 | Invite only people who have signed in once (no pending email invitations) | Yes (matches the existing admin flow; no email-bound pending grants). |
| SS-8 | Existing and CLI-created repositories: explicit admin assignment, Lore `creator` as a hint | Yes; no automatic association in Lore 0.15.0. |
| SS-9 | `name_taken` reveals that a name exists on the server | Accept (names are global per server). |
| SS-10 | Report to Epic that creation is ungated and `creator` is unchecked (their SECURITY.md process) | Owner's call (and whether it's public). |
| SS-11 | Limits and name rules in [§7](#7-concurrency-duplicates-limits-and-unauthorized-requests) | Accept the defaults, configurable. |
| SS-12 | Creation and collaborator routes off in development mode | Yes. |
| SS-13 | New LoreHub-created repositories automatically enrolled in discovery (S3, default branch) | Yes in S3, with the existing target limits; pre-existing repositories stay configured as today. |
| SS-14 | Pilot: Lore 0.15.0 lets the LoreHub read and runner tokens create repositories (shown on the disposable server only) | Accept as a known upstream limitation. Verifying on the Acer would create a repository that the read token itself cannot delete (it needs an `owner`/`admin` token, or `write` under the same subject), so it needs explicit authorization. |

## 11. Recommended implementation stages

Each stage is a separate PR, assigned, reviewed and merged by the owner; D028 testing applies.

**S1: ownership and sharing (no Lore writes).**
- Contents:
  - migration 5 (role column and creators table; the provisioning table can wait for S2);
  - role-aware grant store;
  - `access` on lists;
  - owned/shared UI;
  - collaborator routes with the CSRF guard and `auth.publicOrigin`;
  - admin `--role owner` and `unassigned`;
  - docs.
- Acceptance:
  - migration keeps every existing grant readable and makes no owners;
  - an owner sees the repository under "Your repositories" and a read grantee under "Shared
    with you";
  - an owner adds a signed-in user's read grant, and that user sees it on their next request;
  - removal is effective on the next request;
  - a non-owner gets 404 on collaborator routes;
  - the last owner can't be removed;
  - a cross-origin or form-encoded mutation gets 403 with no write;
  - backup/restore keeps roles;
  - focused tests plus one full suite at the merge gate.

**S2: creation through LoreHub.**
- Contents:
  - provisioning table;
  - lore-client `createRepository` with a per-call token and redaction;
  - provisioning config and token file checks;
  - the flow of [§4.2](#42-creation-flow) and recovery of [§4.4](#44-recovery-intent-pending-lore-state-unknown);
  - limits;
  - admin provisioning commands;
  - creators allow-list;
  - New-repository UI;
  - docs, including the minting command.
- Acceptance:
  - an allowed user creates a repository that appears owned and private (no other principal
    sees it);
  - a duplicate name gets 409 without a second repository;
  - a killed API between create and grant completes on restart with exactly one owner;
  - a forced unknown outcome retries idempotently (one repository);
  - a disallowed user gets 403 with no Lore call;
  - limits give 429;
  - the provisioning token never appears in logs or the runner environment;
  - verification on a disposable Lore 0.15 server, plus an owner-authorized scratch creation on
    the pilot (a name the owner chooses and can delete).

**S3: discovery for owned repositories.**
- Contents: store-backed discovery targets (server key, repository id, default branch) for
  repositories created through LoreHub. Config targets remain.
- Acceptance: a push to a newly created repository is reported without configuration changes;
  the existing target and branch limits hold.

**S4 (optional, separate owner decision): native per-repository Lore access.**
- Contents:
  - a Tier 2 server configuration;
  - a signer outside the API account;
  - LoreHub-issued short-lived per-person tokens;
  - a migration of team tokens and the LoreHub service token.
- Design and probe first (wildcard behavior, token refresh in the CLI, `baseline_access`).

## 12. Unresolved questions

1. Whether a later Lore release gates `RepositoryCreate` or checks `creator` attribution (the
   proto promises the latter). Re-check on each upgrade; it changes SS-3, SS-8 and S4.
2. The `urc-*` wildcard returning 79 on clone by name (C4): a client lookup detail or a server
   rule. This matters only for S4's service token.
3. With `baseline_access = "denied"`, `repository list` returns nothing even to writers
   (observed in item 4). LoreHub's list then needs ids from its own store; this matters only if
   name secrecy from CLI users is ever required.
4. Lore CLI behavior with frequently rotated Tier 2 tokens: there is no refresh for
   `LORE_ACCESS_TOKEN`, so the user would paste a new token (S4 usability).
5. Whether the owner wants owners to see collaborators' emails. The proposal shows them to
   owners only; principals' emails are otherwise admin-only today.

## 13. Validation of this proposal

Documentation only; no product code changed, so no test suite was run (D028). The evidence is:
- source reading of SDK 0.15.0 type declarations and server tag `v0.15.0`;
- the official configuration reference;
- one probe on a disposable local Lore 0.15.0 server in Tier 1 and Tier 2 configurations
  ([§3.3](#33-probe-on-a-disposable-lore-0150-server)): Windows build, single runs, about 20
  minutes including setup.

Nothing was run against the pilot or any persistent server. The probe scripts were not
committed.
