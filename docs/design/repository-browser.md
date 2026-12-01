# Proposal: Lore repository browser, API contracts and boundaries

Status: **Proposed, not approved.** Code baseline: main `7288b7b`. Written for
the owner and reviewer before any implementation. It is based on the SDK
findings in `docs/lore-sdk-browsing.md`. The report pipeline proposal
(`docs/design/report-pipeline.md`) is paused and not part of this milestone.

## 1. Scope

In scope: repository discovery, branch listing, folder browsing, file content
(including a README), revision history and commit details. Commit details list
the changed files and how each changed, without semantic diffs. Integrating
the differ comes in a later milestone.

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
| `packages/lore-client` | extended | All Lore access. New `browse.ts` holds the read functions. New SDK methods go in `sdk.ts`, which stays the only file that calls the SDK. New `mirrors.ts` manages the server's clones. | core (types), SDK | api-types, Fastify, React |
| `apps/api` | new | Fastify server: routes, configuration, input validation, error mapping, limits, mapping lore-client results to api-types. Serves the built web app in production. | api-types, lore-client, core (types) | the SDK directly, React |
| `apps/web` | new | React UI. Talks only to `/api`. | api-types | lore-client, core, the SDK, Node APIs |
| `core`, `uasset-diff`, `apps/cli` | unchanged | | | |

`apps/api` reaches Lore through an interface it defines
(`RepositoryBrowser`). The lore-client implementation is passed in at startup.
Route tests then use a fake and need no server.

`apps/web` has its own `tsconfig.json` (JSX, DOM libraries) and is built by
Vite. The root typecheck keeps covering the Node packages. `npm run typecheck`
runs both.

## 3. Lore access rules (from the findings)

1. **The server owns its clones.** There is one bare clone per repository, made
   on first use in the server's own data directory (configured, default
   `.lorehub-data/` outside version control). Clones are never shared with the
   CLI, a working copy or another process. Only one API process may use a data
   directory. The API takes a lock file at startup and refuses to start if
   another process holds it.
2. **Storage handles only inside one request.** `lore-client` exposes
   `withRevisionTree(repo, revision, fn)`. It opens storage, loads the tree, runs
   `fn` and closes the tree and then the storage handle in `finally`. A close
   failure is logged, never swallowed silently. No handle outlives a request.
   A unit test checks that `fn` throwing still releases both, and a live test
   checks that the clone can be deleted afterwards.
3. **Always resolve paths** with `revisionTreeResolvePath`. Never assume a node
   id, including the root.
4. **No extra calls.** Each endpoint makes the calls listed for it in section 4
   and no others. There is no per-entry history and no prefetching. Content is
   read only for the file requested.
5. **Freshness.** It's not yet verified how a bare clone sees revisions pushed
   after it was made (section 7, Q-1). Until that is settled, endpoints that
   take a branch name read the branch's latest revision from the server-side
   branch list (location 1) on every request. Endpoints that take a revision
   hash need no freshness check, because the hash is immutable.
6. **Bounded work.** SDK calls in flight are limited per process (default 8;
   others wait in a queue). Each request has a timeout (default 30 s). A native
   call can't be cancelled, so a timed-out request answers 504 and the call
   finishes in the background while still counting against the limit.

## 4. HTTP API

JSON under `/api`. Errors always look like
`{ "error": { "code": string, "message": string } }`. Messages never contain
local paths.

Identifiers: `server` is the id of a configured server (section 5), never a
URL. `repo` is the repository name on that server. `rev` is a full revision
hash. Branch names and paths go in query parameters, so slashes in them need
no escaping. Paths are relative to the repository root and use `/`. They are
rejected with 400 if they contain `..`, a leading `/`, `\` or an empty segment.

Responses for a fixed revision hash are immutable and are sent with
`Cache-Control: private, max-age=31536000, immutable`. That's an HTTP header
for the browser, not server-side caching. Responses that depend on a branch
name or list repositories get `Cache-Control: no-store`.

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
  latestRevision: string;         // hash, from the server's branch list
  createdAt: number | null;
  isDefault: boolean;
}

/** Lore's revision metadata. author is null: Lore returned no author (see docs/lore-sdk-browsing.md). */
export interface RevisionSummary {
  revision: string;               // full hash
  number: number;
  parents: string[];              // zero hashes removed; 0, 1 or 2 entries
  message: string | null;         // metadata "message"; null if absent
  timestamp: number | null;       // metadata "timestamp", ms; null if absent
  author: null;                   // widened to a type only when Lore provides one
}

export interface HistoryPage { branch: string; revisions: RevisionSummary[]; nextCursor: string | null }

export type ChangeKind = "added" | "removed" | "modified" | "moved" | "copied";

export interface ChangedFile {
  path: string;
  previousPath?: string;
  kind: ChangeKind;
  contentChanged: boolean;
}

export interface RevisionDetail extends RevisionSummary {
  base: string | null;            // first parent, the side changes are listed against
  changes: ChangedFile[];         // sorted by path
  warnings: string[];             // e.g. merge revision, directory entries, linked repositories
  incomplete: boolean;            // some entry could not be classified
}

export type EntryKind = "directory" | "file" | "link";

export interface TreeEntry { name: string; path: string; kind: EntryKind; size: number; contentId: string }

export interface TreeListing { revision: string; path: string; entries: TreeEntry[] } // directories first, then by name

export interface ApiError { error: { code: ErrorCode; message: string } }

export type ErrorCode =
  | "bad_request" | "unknown_server" | "repository_not_found" | "revision_not_found"
  | "path_not_found" | "not_a_directory" | "not_a_file" | "too_large"
  | "lore_unavailable" | "lore_error" | "timeout";
```

### Endpoints

| Method and path | Response | Lore calls | Errors |
|---|---|---|---|
| `GET /api/servers` | `ServerSummary[]` | none (configuration) | |
| `GET /api/servers/{server}/repositories` | `RepositorySummary[]`, sorted by name | `repositoryList` | `unknown_server`, `lore_unavailable` |
| `GET /api/repos/{server}/{repo}` | `RepositoryDetail` | `repositoryInfo` (clone made on first use) | `repository_not_found` |
| `GET /api/repos/{server}/{repo}/branches` | `BranchSummary[]`, default branch first, archived excluded | `branchList` | |
| `GET /api/repos/{server}/{repo}/history?branch=&cursor=&limit=` | `HistoryPage` | `revisionHistory({ branch, revision: cursor, length: limit + 1 })` | `bad_request` (limit 1–100, default 30), `revision_not_found` |
| `GET /api/repos/{server}/{repo}/revisions/{rev}` | `RevisionDetail` | `revisionInfo` with metadata, then `revisionDiff` against the first parent (delta for a first revision), through the existing `openRevision` code without reading content | `revision_not_found` |
| `GET /api/repos/{server}/{repo}/tree/{rev}?path=` | `TreeListing` (empty `path` = root) | `withRevisionTree`: resolve path, list children | `path_not_found`, `not_a_directory`, `too_large` (over 5,000 entries) |
| `GET /api/repos/{server}/{repo}/blob/{rev}?path=` | the file's bytes, `Content-Type: application/octet-stream`, `Content-Length` | `withRevisionTree` (resolve the path, check kind and size), then `fileWrite` | `path_not_found`, `not_a_file`, `too_large` (over 5 MiB, checked before reading) |

The history cursor is the hash of the first revision of the next page. The API
asks for `limit + 1` entries, returns `limit` and uses the extra one as
`nextCursor`.

The web app shows a branch as its latest revision. It reads
`latestRevision` from `/branches`, then requests the tree, blob and history
pages by hash. A page shows a consistent snapshot even if someone pushes
meanwhile.

### Status mapping

| Cause | HTTP | Code |
|---|---|---|
| Invalid parameter or path | 400 | `bad_request` |
| Server id not configured | 404 | `unknown_server` |
| Lore error 89, or the name isn't in `repositoryList` | 404 | `repository_not_found` |
| Revision hash unknown to the repository | 404 | `revision_not_found` |
| Path not in the tree | 404 | `path_not_found` |
| Directory requested as file or the reverse | 409 | `not_a_file` / `not_a_directory` |
| Over a limit | 413 | `too_large` |
| Can't connect to the Lore server | 502 | `lore_unavailable` |
| Any other Lore failure (code kept in the log, not the message) | 502 | `lore_error` |
| Request timeout | 504 | `timeout` |

Lore's error codes for "revision not found" and "cannot connect" are not yet
mapped. Step 1 records them from live calls before the table is coded.

## 5. Configuration and security

Configuration comes from a JSON file whose path is in `LOREHUB_CONFIG`. It is
not committed; the repository has an example with placeholders only.

```json
{
  "listen": { "host": "127.0.0.1", "port": 4300 },
  "dataDir": ".lorehub-data",
  "servers": [{ "id": "local", "label": "Local Lore", "url": "lore://127.0.0.1:41337" }],
  "limits": { "maxBlobBytes": 5242880, "maxTreeEntries": 5000, "maxConcurrentLoreCalls": 8, "requestTimeoutMs": 30000 }
}
```

- **No authentication in this milestone**, so the default listen address is
  `127.0.0.1`. Binding elsewhere logs a warning. This is a private prototype and
  must not be exposed: security remains a prerequisite for exposure or real
  projects.
- **Clients never supply URLs or local paths.** They name a configured server
  id, so the API can't be used to reach arbitrary hosts. `--instance` stays
  CLI-only.
- **Read-only.** lore-client's browse code exposes no write calls. Seeding
  stays in the test script.
- **No invented data.** No visibility badge, no owner and no author. The UI
  shows "Author not recorded by Lore" where an author would go.
- **File content is untrusted.** The blob endpoint always serves
  `application/octet-stream` with `X-Content-Type-Options: nosniff`, so
  repository content is never interpreted as HTML by the browser. The web app
  renders README and other Markdown with raw HTML disabled.
- **TLS to Lore is unverified.** The SDK accepted self-signed certificates with
  no configuration. Until that is understood (T003), the API-to-Lore link must
  stay on a trusted network.

## 6. Web app

Routes (React Router). Branch and path are query parameters, matching the API:

| Route | Page | Data (TanStack Query) |
|---|---|---|
| `/` | Servers and their repositories | `/servers`, `/servers/{s}/repositories` |
| `/{server}/{repo}?branch=&path=` | Files: branch selector, folder listing, README below the root listing | `/repos/…`, `/branches`, `/tree/{latest}`, `/blob/{latest}?path=README.md` only when the listing contains it |
| `/{server}/{repo}/blob?branch=&path=` | One file: text with line numbers if it decodes as UTF-8 and has no NUL bytes; otherwise size and a download link | `/blob/{latest}` |
| `/{server}/{repo}/history?branch=` | History: message, revision number, time, "Author not recorded by Lore", short hash | `/history` (paginated with "Older") |
| `/{server}/{repo}/revision/{rev}` | Commit: message, number, time, parents, changed files grouped by kind, moves shown as `old → new`, warnings | `/revisions/{rev}` |

Tailwind for styling. No component library unless the owner wants one. Loading,
empty and error states are designed for every page, using the API's error
codes.

## 7. Open questions to settle in step 1

| ID | Question | How to settle |
|---|---|---|
| Q-1 | Does a bare clone see revisions pushed after it was made? If not, which call refreshes it (`revisionSync`, the branch list's remote location, or something else)? | Live experiment. Needs one push to a scratch repository, so it needs the owner's OK. |
| Q-2 | Does an ordinary call in one process block another process for the call's duration? | Probe experiment (read-only). Matters only for running the CLI against the server's data directory, which the rules above forbid anyway. |
| Q-3 | Lore error codes for an unknown revision, an unreachable server and an unknown repository. | Probe experiment (read-only). |
| Q-4 | Does `revisionHistory` with a `revision` cursor work as page continuation, and does `onlyBranch` matter for linear history? | Probe experiment on a repository with more than one page of history. That needs more revisions, so it needs the owner's OK to push to a scratch repository. |
| Q-5 | Does the Linux SDK behave the same (T004) if the API runs on Linux? | Run the probe and live tests on Linux. |

## 8. Tests

- **lore-client:** unit tests for the mapping (metadata to `RevisionSummary`,
  tree children to `TreeEntry`, sorting, zero-hash parents), using event shapes
  recorded from the live server. Release-on-exception for `withRevisionTree`.
  Live tests, when `LOREHUB_LORE_URL` is set, against the seeded test
  repositories: list, branches, history, tree, blob, revision details, history
  across a move, and the clone deletable after an exception.
- **apps/api:** route tests through Fastify's `inject` with a fake
  `RepositoryBrowser`. Cover every error code, path validation, limits,
  timeouts with a stalled fake, cache headers, and that no response contains
  the data directory path.
- **apps/web:** typecheck and build in `npm run typecheck` and the build
  script. Component tests are a decision for the owner, because they add
  dependencies (Vitest and Testing Library). The proposal is to add them once
  pages exist.
- All 73 existing tests stay unchanged.

## 9. Implementation order

Each step is a PR:

1. **Settle Q-1 to Q-3** with the probe, after the owner approves the push
   needed for Q-1. Record the results in `docs/lore-sdk-browsing.md`.
2. **lore-client browsing:** `sdk.ts` methods, `withRevisionTree`, `mirrors.ts`
   and `browse.ts`, with unit and live tests. No HTTP.
3. **api-types and apps/api:** configuration, routes, errors, limits, route
   tests.
4. **apps/web:** repository list, files and README, file view, history, commit
   page.
5. **End-to-end check** against the test server, plus the notes for the next
   milestone (what was slow and what needed caching).

## 10. Decisions needed

| ID | Decision | Proposal |
|---|---|---|
| B-1 | Contracts and endpoints as in section 4. | As written. |
| B-2 | One persistent bare clone per repository in a server-owned data directory, one API process. | Yes. The alternative, a fresh clone per request, avoids staleness but costs a clone on every request. |
| B-3 | Commit details list changes without semantic diffs in this milestone. | Yes. Diffs come with the "integrate the differ" milestone. |
| B-4 | Markdown rendering library for README (e.g. `react-markdown`, raw HTML off). | Yes, or plain text for the first cut. |
| B-5 | Fastify serves the built web app in production (one process); Vite dev server proxies `/api` in development. | Yes. |
| B-6 | Limits in section 5 as defaults. | As written; adjust after step 5. |
| B-7 | Allow one push to a scratch repository to settle Q-1 and Q-4. | Needed before step 2. |
