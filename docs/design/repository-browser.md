# Proposal: Lore repository browser, API contracts and boundaries

Status: **Proposed, revised after review of PR #5.** Code baseline: main
`7288b7b`. Written for the owner and reviewer before implementation. It is
based on the SDK findings in `docs/lore-sdk-browsing.md`, including the
history, freshness and corrected concurrency experiments. The report pipeline
proposal (`docs/design/report-pipeline.md`) is paused and not part of this
milestone.

Changes since the first version:
- **History** is anchored to a revision hash, and branch names are resolved to hashes first (section 4).
- **Clones** are keyed by server identity and Lore repository id, with serialized creation and recovery from interrupted creation (section 3).
- **Queued SDK work** is bounded as well as concurrent work, and a timed-out operation keeps its resources until it completes (section 3).
- **Loopback only** is enforced, not just warned about (section 5).
- **Freshness** has been verified (section 3, rule 6).
- **Probe caveats** are corrected in the findings.

## 1. Scope

In scope: repository discovery, branch listing, folder browsing, file content
(including a README), revision history and commit details. Commit details list
the changed paths and how each changed, without semantic diffs.

Out of scope: database, report caching, runner, job queue, authentication,
the per-entry "last change" column, semantic diffs on commit pages, write
operations of any kind.

Stack, as the reviewer proposed: Fastify, React, Vite, TypeScript, Tailwind
CSS, TanStack Query and React Router, in the existing npm workspaces.

## 2. Packages and boundaries

```text
apps/web ──HTTP /api──▶ apps/api ──▶ packages/lore-client ──▶ @lore-vcs/sdk ──▶ Lore server
   │                       │                 │
   └──── types ───▶ packages/api-types ◀── types
```

| Unit | New? | Responsibility | May import | Must not import |
|---|---|---|---|---|
| `packages/api-types` | new | The JSON contract (section 4), as TypeScript types only. No runtime code. | nothing | anything |
| `packages/lore-client` | extended | All Lore access. New SDK methods go in `sdk.ts`, which stays the only file that calls the SDK. New `mirrors.ts` owns the server's clones (section 3). New `limiter.ts` bounds SDK work. New `browse.ts` holds the read operations. | core (types), SDK | api-types, Fastify, React |
| `apps/api` | new | Fastify server: configuration, loopback enforcement, routes, input validation, error mapping, mapping lore-client results to api-types. Serves the built web app in production. | api-types, lore-client, core (types) | the SDK directly, React |
| `apps/web` | new | React UI. Talks only to `/api`. | api-types | lore-client, core, the SDK, Node APIs |
| `core`, `uasset-diff`, `apps/cli` | unchanged | | | |

`apps/api` reaches Lore through an interface it defines
(`RepositoryBrowser`). The lore-client implementation is passed in at
startup, so route tests can use a fake and need no server.

`apps/web` has its own `tsconfig.json` (JSX, DOM libraries) and is built by
Vite. `npm run typecheck` covers both the Node packages and the web app.

## 3. Lore access rules

### Clones (`mirrors.ts`)

1. **Owned by the server.** The data directory is configured, default
   `.lorehub-data/` and git-ignored. Only one API process may use it: at
   startup the API takes an exclusive lock file and refuses to start if
   another process holds it. Clones are never shared with the CLI, a working
   copy or another process, because a storage handle in one process blocks
   others (findings, experiments 5 and 6).
2. **Keyed by identity, never by raw names.** A clone lives at
   `clones/<serverKey>/<repositoryId>/`.
   - `serverKey` is the first 16 hex characters of the SHA-256 of the
     configured server's canonical URL (scheme, lower-case host and port).
   - `repositoryId` is the Lore repository id from `repositoryList`, accepted
     only if it matches `^[0-9a-f]{32}$`.

   Repository names and paths from requests never become filesystem paths.
3. **Name to id.** URLs use the repository name. The API maps it to the id
   with `repositoryList` and keeps the map in memory. The map is replaced on
   every repository-list request, and on first use of an unknown name. If an
   operation fails with "repository not found" (code 89), the name is looked
   up once more. That covers a repository that was deleted or recreated under
   the same name, which gives it a new id and therefore a new clone.
4. **Creation is serialized and recoverable.**
   - **One creation at a time:** within the process, first use of a
     (server, repository id) pair goes through a single in-flight promise per
     key. Concurrent requests wait for the same clone.
   - **Marking completion:** a clone counts as complete only once
     `lorehub-clone.json` has been written into it, after the clone call
     succeeded. The file records the server URL, repository id, repository
     name, creation time and SDK version.
   - **Recovering from an interrupted creation:** a directory without that
     file, or whose file doesn't match the key, is left from an interrupted
     creation. It is deleted and cloned again. The data directory lock
     guarantees no other process is still writing to it.
   - **No renaming:** clones are never moved after creation, because Lore
     records an instance's path (there is a `repositoryUpdatePath` call).
     Moving one is untested.
5. **Deletion only when idle.** Each clone counts its operations in flight. A
   clone is deleted or recreated only when that count is zero.
6. **Freshness: resolve branches on the server, read by hash.** A bare clone's
   own branch pointer is stale after a push, but reads by hash work at once,
   and the server reports its current branch heads (findings, Freshness). So:
   - branch to hash goes through a single-branch lookup on the server
     (`revisionGraphBranchResolve` with `remote`, through a storage handle on
     the clone) on each request that names a branch. Changed in stage 3.5
     (F051): it used `branchList` location 1, which a Lore 0.15 server may
     answer from a shared read up to about a second old; the list now serves
     enumeration only (docs/lore-0.15.md);
   - every other read takes a hash;
   - the clone is never synced, so the browser makes no local writes after
     creation.

### SDK calls

7. **Handles only within one operation.** lore-client's `withRevisionTree`
   opens storage (with the server as the handle's remote, found necessary in
   step 2: see the findings, "Reading trees from a bare clone"), loads the tree, runs the operation and closes the tree and
   then the storage handle in `finally`. It checks every close result. A
   failed close is logged and counted, and the clone is marked suspect: no new
   storage handles are opened on it until it is recreated. No handle outlives
   an operation.
8. **Always resolve paths** with `revisionTreeResolvePath`. Never assume a node
   id, including the root, and check each call's `errorCode`.
9. **No extra calls.** Each endpoint makes only the calls listed for it in
   section 4. There is no per-entry history and no prefetching, and content is
   read only for the file requested.
10. **Bounded work** (`limiter.ts`).
    - At most `maxConcurrentLoreCalls` operations run at once (default 8).
    - At most `maxQueuedLoreCalls` wait (default 32). A request that would
      exceed the queue fails at once with 503 `busy`, without waiting.
    - Requests wait in the queue in arrival order. A request whose own timeout
      passes while it waits is removed and never starts.
11. **A timeout ends the HTTP response, not the operation.** Native calls can't
    be cancelled. When `requestTimeoutMs` passes, the API answers 504, but the
    running operation keeps:
    - its limiter slot,
    - its clone's in-flight count,
    - its storage handle and trees,
    - its temp files.

    It releases all of them in its own `finally` when the native call
    completes. Its result is discarded. Timed-out operations still running are
    exposed as a count in the server log and in `GET /api/health`.

## 4. HTTP API

JSON under `/api`. Errors always look like
`{ "error": { "code": string, "message": string } }`. Messages never contain
local paths.

**Identifiers:**
- `server` is the id of a configured server (section 5), never a URL.
- `repo` is the repository name on that server.
- `rev` is a full 64-character revision hash. Revision numbers repeat across
  branches, so they're never used as identifiers.
- Branch names and paths go in query parameters, so slashes in them need no
  escaping.
- Paths are relative to the repository root and use `/`. They're rejected with
  400 if they contain `..`, `.`, a leading `/`, `\`, NUL or an empty segment.

**Anchoring.** A branch is resolved to a hash once, by `/resolve` (not by
`/branches`, whose heads may be about a second old on a Lore 0.15 server,
F051). Every page of history, folder listing and file view is then read
by hash. A user browsing a branch keeps a consistent snapshot until they
reload, even if someone pushes meanwhile.

**Cache headers.** Changed in review of step 3: every response is sent with
`Cache-Control: no-store` for this milestone. URLs name repositories by name and
servers by configured id, so a URL-keyed HTTP cache could serve a replaced
repository's content even for a fixed hash. Responses carry the repository id
instead (`docs/browser-api.md`, Caching). The first version proposed
`Cache-Control: private, max-age=31536000, immutable` for responses for a fixed
hash.

**Repository identity.** Changed in steps 2 and 3: every response about one
repository carries its Lore repository id (`id` in `RepositorySummary` and
`RepositoryDetail`, `repositoryId` elsewhere, and the `X-LoreHub-Repository-Id`
header on blobs), so a client can check that consecutive responses came from the
same repository. For that reason `/branches` returns a `BranchList` object rather
than a bare `BranchSummary[]` array. `packages/api-types` is the authoritative
contract; the block below mirrors it as merged in step 3.

### Types (`packages/api-types`)

```ts
export interface ServerSummary { id: string; label: string }

export interface RepositorySummary { server: string; name: string; id: string }

export interface RepositoryDetail extends RepositorySummary {
  description: string;            // "" when none
  defaultBranch: string;          // name
  createdAt: number | null;       // ms since epoch
}

export interface BranchSummary {
  name: string;
  id: string;
  latestRevision: string;         // hash, from the server's branch list (location 1); enumeration only, not authoritative (F051)
  createdAt: number | null;
  isDefault: boolean;
}

/** The server's branches of one repository, default branch first. */
export interface BranchList { repositoryId: string; branches: BranchSummary[] }

export interface ResolvedBranch { repositoryId: string; branch: string; revision: string }

/** One revision with its Lore metadata. author is null: Lore returned no author (see docs/lore-sdk-browsing.md). */
export interface RevisionSummary {
  revision: string;               // full hash: the identifier
  number: number;                 // position in its line of history; repeats across branches; for display only
  parents: string[];              // zero hashes removed; 0, 1 or 2 entries
  message: string | null;         // metadata "message"; null if absent
  timestamp: number | null;       // metadata "timestamp", ms; null if absent
  author: null;                   // widened to a type only when Lore provides one
}

/** A page of history, newest first. `anchor` is the revision the history started from; `nextCursor` continues it. */
export interface HistoryPage { repositoryId: string; anchor: string; revisions: RevisionSummary[]; nextCursor: string | null }

export type ChangeKind = "added" | "removed" | "modified" | "moved" | "copied";

export interface ChangedPath { path: string; previousPath?: string; kind: ChangeKind; contentChanged: boolean }

export interface RevisionDetail extends RevisionSummary {
  repositoryId: string;
  base: string | null;            // first parent, the side changes are listed against
  changes: ChangedPath[];         // sorted by path
  warnings: string[];             // e.g. merge revision, directory entries, linked repositories
  incomplete: boolean;            // some entry could not be classified
}

export type EntryKind = "directory" | "file" | "link";

export interface TreeEntry { name: string; path: string; kind: EntryKind; size: number; contentId: string }

export interface TreeListing { repositoryId: string; revision: string; path: string; entries: TreeEntry[] } // directories first, then by name

export interface Health { ok: true; loreCallsRunning: number; loreCallsQueued: number; timedOutStillRunning: number }

export interface ApiError { error: { code: ErrorCode; message: string } }

export type ErrorCode =
  | "bad_request" | "forbidden_host" | "not_found" | "unknown_server" | "repository_not_found" | "branch_not_found" | "branch_empty"
  | "revision_not_found" | "path_not_found" | "not_a_directory" | "not_a_file" | "too_large"
  | "busy" | "lore_unavailable" | "lore_error" | "timeout" | "internal_error";

/** The response header on `/blob/{rev}` that carries the Lore repository id the bytes were read from. */
export type RepositoryIdHeader = "x-lorehub-repository-id";
```

### Endpoints

| Method and path | Response | Lore calls | Errors |
|---|---|---|---|
| `GET /api/health` | `Health` | none | |
| `GET /api/servers` | `ServerSummary[]` | none (configuration) | |
| `GET /api/servers/{server}/repositories` | `RepositorySummary[]`, sorted by name | `repositoryList` | `unknown_server`, `lore_unavailable` |
| `GET /api/repos/{server}/{repo}` | `RepositoryDetail` | `repositoryInfo` on the clone (made on first use) | `repository_not_found` |
| `GET /api/repos/{server}/{repo}/branches` | `BranchList` (`{ repositoryId, branches }`), default branch first, archived excluded; heads not authoritative | `branchList` with `remote`, location 1 entries only | |
| `GET /api/repos/{server}/{repo}/resolve?branch=` | `ResolvedBranch`, the authoritative head; name compared regardless of case | `revisionGraphBranchResolve` with `remote` on a storage handle (stage 3.5, F051) | `branch_not_found`, `branch_empty` |
| `GET /api/repos/{server}/{repo}/history/{rev}?cursor=&limit=` | `HistoryPage` with `anchor = rev` | `revisionHistory({ revision: cursor ?? rev, length: limit + 1 })` | `bad_request` (limit 1–100, default 30; cursor must be a full hash), `revision_not_found` |
| `GET /api/repos/{server}/{repo}/revisions/{rev}` | `RevisionDetail` | `revisionInfo` with metadata, then `revisionDiff` against the first parent (or the delta for a first revision), through the existing `openRevision` code without reading content | `revision_not_found` |
| `GET /api/repos/{server}/{repo}/tree/{rev}?path=` | `TreeListing` (empty `path` = root) | `withRevisionTree`: resolve the path, list its children | `path_not_found`, `not_a_directory`, `too_large` (over 5,000 entries) |
| `GET /api/repos/{server}/{repo}/blob/{rev}?path=` | the file's bytes, `Content-Type: application/octet-stream`, `Content-Length` | `withRevisionTree` (resolve the path, check kind and size), then `fileWrite` | `path_not_found`, `not_a_file`, `too_large` (over 5 MiB, checked before reading) |

**History paging** (verified in the findings). The page starts at
`cursor ?? rev`, and the start revision is included. The API asks for
`limit + 1` entries, returns `limit` and puts the extra entry's hash in
`nextCursor`, or `null` when there is none. History follows parents across
branch points, like `git log`. The cursor alone determines the page, so pages
never shift when someone pushes. The history of a branch is
`/resolve?branch=` followed by `/history/{revision}`. The SDK refuses a branch
name and a revision in the same call, so there is no shortcut.

### Status mapping

| Cause | HTTP | Code |
|---|---|---|
| Invalid parameter, path or hash | 400 | `bad_request` |
| Host header or peer address is not loopback (section 5) | 403 | `forbidden_host` |
| Server id not configured | 404 | `unknown_server` |
| Lore code 89, or the name isn't in `repositoryList` after one fresh lookup | 404 | `repository_not_found` |
| Lore code 87 (after the repository name re-check), or an archived branch | 404 | `branch_not_found` |
| The branch has no revisions yet (zero head; stage 3.5) | 404 | `branch_empty` |
| Lore code 79 for a revision | 404 | `revision_not_found` |
| Path not in the tree | 404 | `path_not_found` |
| Directory requested as file or the reverse | 409 | `not_a_file` / `not_a_directory` |
| Over a size or entry limit | 413 | `too_large` |
| Limiter queue full | 503 | `busy`, with `Retry-After: 1` |
| Can't connect to the Lore server | 502 | `lore_unavailable` |
| Any other Lore failure (code kept in the log, not the message) | 502 | `lore_error` |
| Request timeout | 504 | `timeout` |

Codes 79, 87 and 89 were seen live. An unreachable server gives code 28, recorded
in step 2 by a live test against a closed port.

## 5. Configuration and security

Configuration comes from a JSON file whose path is in `LOREHUB_CONFIG`. It is
not committed; the repository has an example with placeholders only.

```json
{
  "listen": { "host": "127.0.0.1", "port": 4300 },
  "dataDir": ".lorehub-data",
  "servers": [{ "id": "local", "label": "Local Lore", "url": "lore://127.0.0.1:41337" }],
  "limits": { "maxBlobBytes": 5242880, "maxTreeEntries": 5000, "maxConcurrentLoreCalls": 8, "maxQueuedLoreCalls": 32, "requestTimeoutMs": 30000 }
}
```

- **Loopback only, enforced.** No authentication exists in this milestone, so
  the API enforces loopback in three places, with no override:
  - **At startup:** it refuses to start unless `listen.host` is `127.0.0.1`,
    `::1` or `localhost`.
  - **Per request, peer address:** requests whose peer address is not
    loopback get 403.
  - **Per request, Host header:** requests whose `Host` header is not
    `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` get 403. This
    blocks DNS rebinding, where a web page tricks the browser into sending
    requests to a local server.

  Remote access needs the security work of a later milestone.
- **Clients never supply URLs or local paths.** They name a configured server
  id, so the API can't be used to reach arbitrary hosts. `--instance` stays
  CLI-only.
- **Read-only.** lore-client's browse code exposes no write calls, and the
  clone is never synced. Seeding stays in the test and probe scripts.
- **No invented data.** No visibility badge, no owner and no author. The UI
  shows "Author not recorded by Lore" where an author would go.
- **File content is untrusted.** The blob endpoint always serves
  `application/octet-stream` with `X-Content-Type-Options: nosniff`, so
  repository content is never interpreted as HTML. The web app renders Markdown
  with raw HTML disabled.
- **TLS to Lore is unverified.** The SDK accepted self-signed certificates with
  no configuration. Until that is understood (T003), the API-to-Lore link must
  stay on a trusted network.
- The default limits are provisional, not benchmarks.

## 6. Web app

Routes (React Router). The branch is resolved to the server's current head each
time the user enters the files page (changed in review of step 4, F011: "once per
page load" let a cached head go stale), and the resulting hash goes into the links
the page renders:

| Route | Page | Data (TanStack Query) |
|---|---|---|
| `/` | Servers and their repositories | `/servers`, `/servers/{s}/repositories` |
| `/{server}/{repo}?branch=&path=` | Files: branch selector, folder listing, README below the root listing | `/repos/…`, `/branches` (gives the hash), `/tree/{hash}`, `/blob/{hash}?path=README.md` only when the listing contains it |
| `/{server}/{repo}/tree/{rev}?path=` | Files pinned to a revision: the same view, read by hash; `branch` only as context. Added in step 4 so folder links stay pinned | `/branches` (selector only), `/tree/{rev}`, the root README's `/blob/{rev}` |
| `/{server}/{repo}/blob/{rev}?path=` | One file: text with line numbers if it decodes as UTF-8 and has no NUL bytes; otherwise size and a download link | `/blob/{rev}` |
| `/{server}/{repo}/history/{rev}` | History from `rev`: message, number, time, "Author not recorded by Lore", short hash; "Older" follows `nextCursor` | `/history/{rev}` |
| `/{server}/{repo}/revision/{rev}` | Commit: message, number, time, parents, changed paths grouped by kind, moves shown as `old → new`, warnings | `/revisions/{rev}` |

The files page has a `branch` parameter. The pinned tree, history, blob and revision pages
are pinned to a hash and show which branch they were reached from only as
context, never as the identifier. Tailwind for styling, with no component
library unless the owner wants one. (2026-12-06: the owner chose GitHub's Primer
components; see `docs/web-app.md`.) Loading, empty and error states are
designed for every page, using the API's error codes.

Caching (step 4, F011 and F012): data read by hash is cached without expiry and
shared between pages. Branch heads and repository details are fetched afresh for
each navigation into a view and stay fixed for that view; nothing polls or replaces
an open snapshot. A changed repository id seen by any request is recorded and
replaces every view of that repository, cached or not, until the user starts over.
`docs/web-app.md` has the details.

## 7. Open questions

| ID | Question | Status |
|---|---|---|
| Q-1 | Does a bare clone see revisions pushed after it was made? | **Settled.** Reads by hash work at once, and only the clone's own branch pointer is stale. Rule 6 resolves branches on the server (a single-branch lookup since stage 3.5, F051). |
| Q-2 | Does an ordinary call in one process block another process for its duration? | Open. Not needed, because the server owns its clones (rule 1). |
| Q-3 | Lore error codes | **Settled in step 2:** 79, 87 and 89 seen; an unreachable server gives 28, and cloning an unknown repository name gives 79 (`docs/lore-sdk-browsing.md`). |
| Q-4 | History paging and branch semantics | **Settled:** start revision included, `limit + 1` paging, branch and revision can't be combined, history crosses branch points, numbers repeat across branches. |
| Q-5 | Linux SDK behavior (T004) if the API runs on Linux | Open. Run the probe and the live tests on Linux before deploying there. |
| Q-6 | Which parent history follows after a merge | Open. Needs a merge in the scratch repository; test before merges matter to the UI. |

## 8. Tests

- **lore-client:**
  - Unit tests for the mapping (metadata to `RevisionSummary`, tree children
    to `TreeEntry`, sorting, zero-hash parents, history paging and cursor),
    using event shapes recorded from the live server.
  - Limiter tests: concurrency cap, queue cap rejects at once, queued timeout
    never starts, a timed-out running operation keeps its slot until it
    settles.
  - `withRevisionTree` releases on exception and reports a failed close.
  - `mirrors.ts`: serialized first use (concurrent callers get one clone), an
    interrupted directory without the completion file is recreated, ids that
    aren't 32 hex characters are refused, and the data directory lock refuses
    a second process.
  - Live tests, when `LOREHUB_LORE_URL` is set, against the seeded test
    repositories: list, branches, resolve, history pages, tree, blob, revision
    details, history across a move, and the clone deletable after an exception.
  - With an approved scratch repository, a live test also covers branch
    resolution after a push.
- **apps/api:** route tests through Fastify's `inject` with a fake
  `RepositoryBrowser`. They cover every error code, path and hash validation,
  the Host header and peer address checks, limits, a 503 when the queue is
  full, a 504 with a stalled fake that keeps its slot, cache headers, and that
  no response contains the data directory path.
- **apps/web:** typecheck and build. Component tests are the owner's decision
  (they add Vitest and Testing Library); the proposal is to add them once
  pages exist.
- All 73 existing tests stay unchanged.

## 9. Implementation order

Each step is a PR:

1. **SDK experiments:** done in this PR (findings updated).
2. **lore-client browsing:** `sdk.ts` methods, `limiter.ts`, `mirrors.ts`,
   `withRevisionTree` and `browse.ts`, with unit and live tests. No HTTP.
3. **api-types and apps/api:** configuration, loopback enforcement, routes,
   errors, limits, route tests.
4. **apps/web:** repository list, files and README, file view, history,
   commit page.
5. **End-to-end check** against the sandbox server, plus notes for the next
   milestone (what was slow, what needed caching).

## 10. Decisions needed

| ID | Decision | Proposal |
|---|---|---|
| B-1 | Contracts and endpoints as in section 4, hash-anchored. | As written. |
| B-2 | One persistent bare clone per (server, repository id), in a server-owned data directory, one API process, never synced. | Yes. |
| B-3 | Commit details list changed paths without semantic diffs in this milestone. | Yes. |
| B-4 | Markdown rendering library for README (e.g. `react-markdown`, raw HTML off). | Yes, or plain text for the first cut. |
| B-5 | Fastify serves the built web app in production (one process); the Vite dev server proxies `/api` in development. | Yes. |
| B-6 | Limits in section 5 as provisional defaults. | As written; adjust after step 5. |
| B-7 | Scratch-only pushes for experiments. | Granted by the owner on 2026-12-01 for `lorehub-history-scratch`; used for Q-1 and Q-4. |
