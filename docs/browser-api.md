# LoreHub browser API (`apps/api`)

Step 3 of the repository browser milestone (`docs/design/repository-browser.md`,
section 9): a JSON API over lore-client's `LoreBrowser`, read-only towards Lore
(`docs/lore-browser-client.md`), and its contract in `packages/api-types`.
The web app (step 4) is described in `docs/web-app.md`; the API serves its
build. Who may read what is decided per request by `auth` (item 4,
[access-control.md](access-control.md)): Cloudflare Access tokens and repository grants, or an
explicit development mode with no sign-in. The only browser requests that change anything are an
owner's collaborator changes (self-service S1), which write LoreHub grants, never Lore. With a `processing` section
(stage 4a) the same process also opens a job store and two more loopback
listeners, for runners and for the admin CLI: see [processing.md](processing.md).

## Running

```sh
cp apps/api/lorehub.config.example.json lorehub.config.json   # edit the server URL; git-ignored
LOREHUB_CONFIG=lorehub.config.json npm run api
# LoreHub API listening on http://127.0.0.1:4300
```

`LOREHUB_LOG_LEVEL` sets the log level (default `info`; `silent`, `warn`, ...).
Every native Lore call's duration is logged at `debug` level, and a call that
took 5 s or more as a `warn` ("slow Lore call", with the operation name, the
duration and Lore's code). The threshold is provisional; the log is there to
find which call is slow (T002) rather than to raise timeouts.

### Configuration

| Key | Default | Rule |
|---|---|---|
| `listen.host` | `127.0.0.1` | Only `127.0.0.1`, `::1` or `localhost`: people come through the managed ingress or SSH. |
| `auth` | (required) | `{ "mode": "cloudflare-access", "teamDomain", "audience", "community"?, "publicOrigin"? }` or `{ "mode": "development" }`. `publicOrigin` is the https origin state-changing requests must come from (S1). See [access-control.md](access-control.md). |
| `listen.port` | `4300` | 1 to 65535. |
| `dataDir` | `.lorehub-data` | Relative to the configuration file's directory. Only one process may use it. |
| `servers` | (required) | `[{ "id", "label"?, "url" }]`. `id` is what clients name (letters, digits, `-`, `_`; not `api`, `assets`, `runner` or `admin`, which the web app's and the other listeners' URLs use). `url` is `lore://host:port` and is never sent to clients. `label` defaults to the id. |
| `webDir` | `apps/web/dist`, if built | The built web app to serve, relative to the configuration file's directory. When it is set, it must load or startup fails; the default is served only if `npm run web:build` produced it. |
| `reportsDir`, `reportLimits` | `.lorehub-reports`, the approved limits | The semantic report store and its limits ([report-api.md](report-api.md)). |
| `processing` | absent: browse only | Durable report processing (stage 4a): `{ "runner": { "host"?, "port"?, "supervise"? }, "admin": { "host"?, "port"? }, "discovery"? }`, ports 4301 and 4302 by default, loopback hosts only, three different ports ([processing.md](processing.md#turning-it-on), [runner.md](runner.md), [discovery.md](discovery.md); a complete example is in the [README](../README.md#turn-on-reports)). |
| `builds` | absent: no builds | Game builds, with `processing` only: `{ "dir"?, "listen"?: { "host"?, "port"? }, "limits"?, "downloads"? }`; the builder listener is on port 4303 by default, loopback only; `downloads` (off) lets readers download finished packages ([builds.md](builds.md#builder-configuration)). |
| `limits` | the lore-client defaults | `maxBlobBytes` (5 MiB: the largest file shown), `maxDownloadBytes` (1 GiB: the largest file that can be downloaded), `maxConcurrentDownloads` (4), `maxTreeEntries`, `maxConcurrentLoreCalls`, `maxQueuedLoreCalls`, `requestTimeoutMs`, `repositoryMapTtlMs`. Provisional, not benchmarks. See [Large files](#large-files). |

Unknown keys are refused, so a typo can't silently fall back to a default.
An explicit `null` is refused too; only a key that is left out takes the default.
The whole configuration, limits included, is checked before the data
directory is touched. Exit codes: 2 for a missing or invalid configuration,
1 when startup fails (data directory in use, the server can't be built, port
taken, invalid limits). Once the data directory is locked, any later startup
failure closes the browser and releases the lock again, so the next start isn't
blocked.

### Shutdown

On SIGINT, SIGTERM or SIGHUP (its terminal or SSH session closed), the server
stops accepting connections, ends downloads (`/download/{rev}`) that are still
being sent and finishes the other in-flight HTTP requests. It then closes
the `LoreBrowser`, which waits for every Lore operation, including timed-out ones
whose native calls are still running, before it releases the data directory lock.
A signal during startup is acted on once startup has finished. A second signal
only reports what is still running. Nothing bounds the wait, because native
calls can't be cancelled.

A process killed outright leaves its lock file, and the next start refuses
with a message that names the old process and says whether it still seems to
run. Remove the lock file by hand once no LoreHub server uses the directory.
On Windows, a signal sent from another process (`kill`, Task Manager) ends
Node immediately. Only Ctrl+C, or closing the window of a Windows console, takes
the graceful path, and once the window is closed Windows allows about 5 seconds.
Closing a Git Bash window ends the server immediately: press Ctrl+C there first.
The graceful path (`startApi().stop()`) is covered by tests.

## Security

- **Loopback only, in three places:**
  - **At startup:** the configuration refuses any other listen host, and the
    bound address is checked again after listening.
  - **Per request, peer address:** it must be loopback (127.0.0.0/8 or `::1`,
    also IPv4-mapped).
  - **Per request, Host header:** it must be exactly `127.0.0.1:<port>`,
    `localhost:<port>` or `[::1]:<port>`, case-insensitively, which blocks DNS
    rebinding.

  Otherwise the answer is 403 `forbidden_host`, for unknown routes too, before
  anything else runs.
- **Identity and grants** (item 4): next, every request is authenticated (`auth`); in
  cloudflare-access mode a missing or invalid Access token is 401 `unauthenticated` before any
  route runs. Repository routes authorize the repository by id before reading it and again on the
  answer's id; listings are filtered; an unreadable repository answers like a missing one. See
  [access-control.md](access-control.md).
- **State-changing requests** (S1): in cloudflare-access mode, anything but GET and HEAD is
  refused with 403 `forbidden_origin` before authentication unless it is JSON, carries
  `X-LoreHub-Request: 1` and an `Origin` equal to `auth.publicOrigin`. Development mode has no
  such route (404).
- **Clients never supply URLs or local paths:** they name a configured server
  id. `/api/servers` returns ids and labels only.
- **File content is untrusted:** `/blob` and `/download` always send
  `application/octet-stream`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'; sandbox` and
  `Content-Disposition: attachment` with the file name encoded per RFC 8187
  (`filename*=UTF-8''...`, every byte outside attr-char percent-encoded).
- **Error messages are client-safe:** Lore's diagnostic detail, which may
  contain local paths, is logged and never sent.
- No request body is accepted (1 KiB body limit), and only GET (and the HEAD
  Fastify adds for it) is routed.
- **Timeouts** (PD-16, stage 4a): headers within 10 s, a whole request within
  120 s, keep-alive 72 s. Fastify applies none to a server made by
  `serverFactory`, so `apps/api/src/http-server.ts` sets them on the Node
  server. A client sending its headers over more than 10 s is refused.
- `/runner/*` and `/admin/*` answer 404 here (never the web app), whether or not
  processing is on; those routes exist only on their own listeners.

## Endpoints

All under `/api`, read only except the collaborator routes (S1), repository creation (S2) and
an owner's build actions and targets, which take LoreHub's same-origin marks. `rev` and `cursor` are full 64-character
lower-case hashes; `/resolve?revision=` gives the full one for a shortened one. Branch names and
paths go in query parameters. Each parameter may be given once.

| Endpoint | Response (`@lorehub/api-types`) |
|---|---|
| `GET /health` | `Health`: `{ ok: true }`; in development mode also Lore operations running, queued, and timed out but still running (with sign-in these are on the admin status only, F079) |
| `GET /me` | `Me`: the principal and, since S2, `capabilities.createRepositoryOn` (the server ids where they may create) |
| `GET /servers` | `ServerSummary[]`; with sign-in, the servers they can read or create on, the latter with `canCreate: true` (S2) |
| `GET /servers/{server}/repositories` | `RepositorySummary[]`, by name; with sign-in each has `access`: `owner`, `read` or `community` (S1). A server they may only create on: `[]`, with no Lore call |
| `POST /servers/{server}/repositories` | body `{ name, description? }`: creates a repository they own (S2; cloudflare-access mode, [repository-provisioning.md](repository-provisioning.md)). 201 `CreatedRepository` (since S3 with `automaticReports`, below), or 202 `ProvisioningAnswer` while it is still being created |
| `GET /provisioning` | `ProvisioningList`: their own creation requests, newest 20 (S2); a complete one has `automaticReports` (S3) |
| `GET /provisioning/{id}` | `ProvisioningAnswer`: one of their own; anyone else's is 404 `not_found` (S2) |
| `GET /servers/{server}/repositories/{id}/collaborators` | `CollaboratorList`, for an owner of repository id `{id}` only (S1; cloudflare-access mode); with `automaticReports` (S3) |
| `PUT /servers/{server}/repositories/{id}/collaborators` | body `{ email }` or `{ subject, issuer? }`: adds a read grant; `CollaboratorChange`, 201 or 200 |
| `DELETE /servers/{server}/repositories/{id}/collaborators` | body `{ subject, issuer? }`: removes a read grant; `CollaboratorChange` |
| `GET /repos/{server}/{repo}` | `RepositoryDetail` |
| `GET /repos/{server}/{repo}/branches` | `BranchList`: `{ repositoryId, branches }`, default branch first. Enumeration: heads may be about a second old (below) |
| `GET /repos/{server}/{repo}/resolve?branch=` | `ResolvedBranch`: the branch's head now (authoritative); name compared regardless of case, answered in the branch's own spelling |
| `GET /repos/{server}/{repo}/resolve?revision=` | `ResolvedRevision`: the full id of the one revision that starts with these 12 to 63 characters ([below](#shortened-revision-ids)) |
| `GET /repos/{server}/{repo}/history/{rev}?cursor=&limit=` | `HistoryPage` (limit 1 to 100, default 30) |
| `GET /repos/{server}/{repo}/merges/{rev}?limit=&commits=` | `MergesPage`: what the merges on that page of history brought in ([Merges](#merges)) |
| `GET /repos/{server}/{repo}/file-history/{rev}?path=&limit=` | `FileHistoryPage`: the revisions up to `{rev}` that changed one file, or anything in one folder (W6, below; limit 1 to 100, default 30) |
| `GET /repos/{server}/{repo}/revisions/{rev}` | `RevisionDetail` |
| `GET /repos/{server}/{repo}/revisions/{rev}/report` | `ReportLookup`: the stored semantic report, if any, and with processing on its job's state ([report-api.md](report-api.md)) |
| `GET /repos/{server}/{repo}/revisions/{rev}/processing?repositoryId=` | `ProcessingLookup`: the job state of the report's key, from the job store only (stage 5; only with processing on; [report-api.md](report-api.md#processing-stage-5)) |
| `GET /repos/{server}/{repo}/tree/{rev}?path=` | `TreeListing` (no path: the root) |
| `GET /repos/{server}/{repo}/blob/{rev}?path=` | the file's bytes, up to `maxBlobBytes`; header `X-LoreHub-Repository-Id` |
| `GET /repos/{server}/{repo}/download/{rev}?path=` | the same for a file up to `maxDownloadBytes`, streamed ([below](#large-files)) |
| `GET /repos/{server}/{repo}/revisions/{rev}/builds?repositoryId=` | `RevisionBuilds`: each build target and how it built this revision ([Game builds](#game-builds)) |
| `GET /repos/{server}/{repo}/builds?repositoryId=&before=` | `RepositoryBuilds`: each target's last successful and newest build, and 20 builds, newest first; for an owner who may set up targets, `setup` |
| `GET /repos/{server}/{repo}/builds/{build}/changes?repositoryId=` | `BuildChanges`: the last successful build before this one and the revisions since |
| `GET /repos/{server}/{repo}/builds/{build}/log?repositoryId=` | the log, `text/plain` |
| `GET /repos/{server}/{repo}/builds/{build}/package?repositoryId=` | the package's bytes, only with `builds.downloads` |
| `POST /servers/{server}/repositories/{id}/builds` | body `{ target, revision? }`: an owner builds a revision of the trusted branch, or its head; `BuildChange`, 201 or, when nothing new was queued, 200 (cloudflare-access mode) |
| `POST /servers/{server}/repositories/{id}/builds/{build}/retry`, `/cancel` | body `{}`: `BuildChange` |
| `POST /servers/{server}/repositories/{id}/build-targets` | body `{ version, platform, engineVersion, projectDir?, preset? }`: an owner adds a build target, where the operator [allowed it](builds.md#letting-owners-set-up-builds); 201 `BuildTargetChange` (cloudflare-access mode) |
| `POST /servers/{server}/repositories/{id}/build-targets/{target}` | the same without `platform`: changes one; `BuildTargetChange` |

`automaticReports` (`AutomaticReports`, S3) tells an owner whether discovery makes the
repository's reports automatically ([discovery.md](discovery.md#enrolled-repositories)):
`on` (enrolled and followed, or followed by a configured target), `at_limit` (not enrolled,
or enrolled but left out, because the shared limit of 100 is reached), `turned_off` (the
administrator unenrolled it), `pending` (created through LoreHub; a coming discovery pass
decides) or `unavailable` (discovery is off, or it is not a repository LoreHub created and has
no decision). It
grants nothing and says nothing about who can read the repository.

The Lore calls behind each endpoint are listed in `docs/lore-browser-client.md`.

**Caching:** every response, errors included, is `Cache-Control: no-store`. The
only server-side cache holds report responses, keyed by repository id and file
identity ([report-api.md](report-api.md)). A revision hash pins the content, but the URL
names the repository by name and the server by configured id. A repository can
be replaced under the same name, and a server id can be reconfigured to point
elsewhere; an HTTP cache keyed on the URL would then serve the old
repository's content. Responses keep the repository's identity (below) so a
client can check what it got. Revisit caching once URLs carry a key that is
stable across both kinds of change.

**Branch enumeration and resolution (F051):** `/branches` lists the server's
branches for choosing one. A Lore 0.15 server may answer that list from a
shared read up to `branch_list_share_window_millis` old (default 1000 ms), so
a just-pushed head or a just-created branch can be missing from it for about a
second. `/resolve` is a separate single-branch lookup that sees the server's
current head. Clients navigate to a branch's head through `/resolve` only and
use `BranchList.latestRevision` for display at most. A missing or archived
branch is `branch_not_found`; a branch with no revisions yet is `branch_empty`.

**History paging:** a page starts at `cursor`, or at `rev`, and includes it.
Follow `nextCursor` for older pages. Pages depend only on their start hash, so
they don't shift when someone pushes. **A cursor is not checked to be an
ancestor of `rev`.** The page is the history of whatever revision the cursor
names, and `anchor` only echoes `rev`. A hand-made cursor therefore shows that
revision's true history, not the anchor's; it can't show anything that isn't
in the repository. A branch's history is
`/resolve?branch=` followed by `/history/{revision}`.

With a `cursor`, `previousCursor` is where the page before this one starts (`limit` revisions
newer), or `{rev}` when that is the first page (#83), so a page opened from a shared link has a way
back too. Lore knows a revision's parents, not its children. So LoreHub finds the cursor's place in
`{rev}`'s line of history by a few single lookups (`<hash>~<count>`), guided by the revision
numbers. `previousCursor` is null when the cursor isn't in that line, or is more than 2,000
revisions back.

### Shortened revision ids

LoreHub shows the first 12 characters of a revision's id. `/resolve?revision=` gives the full id for
12 to 63 lower-case characters (#83), never a guess:

- It looks among the revisions the server's branches lead to, on both sides of a merge. A revision
  only an archived branch has is not found, and one pushed within the last second may not be yet (the
  branch list's age, above).
- Two such revisions are 409 `ambiguous_revision`; none is 404 `revision_not_found`.
- Lore has no such lookup, so LoreHub reads the histories: the default branch first, then the others
  up to where they meet a revision already read. It stops after 5,000 different revisions or 5 seconds.
  Then `revision_not_found` says that there are more revisions, which were not searched, and a
  revision that was found comes with `complete: false`: another one could start the same way, so a
  client asks before it goes on.
- Every branch with revisions of its own costs a call to Lore. On a local server, 1,300 revisions on
  one branch took 1.1 s, and 330 branches with one revision each 1.6 to 2.4 s. At most two lookups run
  at once. More of them wait, and take no place that other pages need.
- Permission is checked as for every other repository route. The text itself is never passed to Lore,
  which would read one of digits only as a revision number.

### File history

Newest first, from Lore's own history of the file or folder (W6; folders #83); nothing is indexed or
stored. What is said of a file here holds for a folder too, whose history has every revision that
changed something below it. `pathKind` is `file` or `directory`, or null when that can't be told.
An entry's `path` is the file's path as of that revision, and `previousPath` is set for a
move or copy recorded in Lore. For an older page, ask again with `next.revision` as `{rev}` and
`next.path` as `path`. When `next` is null, `end` says why the list stops:

| `end` | Meaning |
|---|---|
| `added` | The last entry added the file, and no earlier file had the path. |
| `search_limit` | The last entry added the file. No earlier file at the path was found in the 500 revisions before it, and older ones were not searched. |
| `copied` | The last entry copied the file; the original's history is not followed. |
| `unknown` | Lore's list stopped without an addition: older changes may be missing. |

An `added` entry followed by older ones means that an earlier, separate file or folder had the same
path. The list doesn't say which of the two it was; `pathKind` is about the newest entry. Lore itself
can list a folder in a revision in which nothing below it changed: seen in the first commit made with
the Lore command line after a Git import.
What a merge entry leaves out, and why a Git import's renames are not followed, is in
[lore-sdk-browsing.md](lore-sdk-browsing.md#per-path-history). A path with nothing at `{rev}` or
in the 500 revisions before it is 404 `path_not_found`.

### Large files

`/blob` reads a file into memory, so it refuses one over `maxBlobBytes`: 413 `too_large`, with
`reason: "downloadable"` when the file is within `maxDownloadBytes`. `/download` gives such a file
(#83) with the same permission checks and the same headers as `/blob`, and a `Content-Length`:

- **Memory.** The file is never in memory as a whole. Lore writes it to a file in the data directory's
  `tmp/` in pieces, and the API sends it from there. Its size is checked before it is read and again
  once it is written. With the memory limits of the systemd unit in `deploy/systemd`, four downloads
  of 1 GiB at once took up to 460 MiB for the whole process (Lore 0.16, a server on the same host).
- **Disk.** At most `maxConcurrentDownloads` × `maxDownloadBytes`, 4 GiB with the defaults. The file
  loses its name before the first byte is sent, so the system frees its space when the download ends,
  however it ends, or with the process. Lore keeps no copy in the repository's clone.
- **Lore.** Fetching the file is one Lore operation like any other: it takes one of the
  `maxConcurrentLoreCalls` places and must finish within `requestTimeoutMs`. Over a slow link to the
  Lore server, that limits the size before `maxDownloadBytes` does.
- **Sending** holds one of `maxConcurrentDownloads` places until the last byte is sent; one more
  download is 503 `busy`. It has no time limit, but it ends when the reader goes away, takes nothing
  for a minute, or the server shuts down.
- No ranges, so an interrupted download starts again, and no HEAD.

`maxDownloadBytes: 1` turns downloads off: the page then only says that the file is too large to show.

### Repository identity

Every response about one repository carries its Lore repository id: `id` in
`RepositorySummary` and `RepositoryDetail`; `repositoryId` in `BranchList`,
`ResolvedBranch`, `ResolvedRevision`, `HistoryPage`, `MergesPage`, `RevisionDetail`,
`TreeListing` and `ReportLookup`; and the `X-LoreHub-Repository-Id` header on
blobs and downloads. A client can check that consecutive responses came from the same
repository.

### Merges

History follows first parents, so `HistoryPage` leaves out the revisions a merge brought in: those
in its second parent's history and not in its first parent's (issue #79). `/merges/{rev}` looks at
the `limit` revisions from `{rev}` on, the same ones as `/history/{rev}`, and answers a
`MergedRevisions` for each merge made in Lore among them:

| Field | |
|---|---|
| `revision` | The merge. |
| `commits`, `complete` | How many revisions it brought in. With `complete: false` LoreHub stopped at a limit, so there are **at least** `commits`; 0 then means that nothing is known. |
| `authors` | Whose they are: recorded names, with the number of revisions, among the counted ones. |
| `listed` | The ones with the highest numbers, as `RevisionSummary`: at most the query's `commits` (default 3; `limit` times `commits` is at most 300). |

An imported Git merge has a single Lore parent and a record of its own (`git.merge`,
[git-import.md](git-import.md#merges)), so it is not in the answer.

It is a request of its own so that a list never waits for it, and nothing is stored. One merge may
ask Lore for 1,000 revisions and one request for 2,000, and no call starts more than 5 s after the
first (`MERGE_LIMITS` in `packages/lore-client/src/merges.ts`). The newest merges come first, and a
very long one leaves enough for everyday ones after it. Two such requests run at a time; more of
them wait (at most `maxQueuedLoreCalls`, then `busy`), without a place among the
`maxConcurrentLoreCalls`.

`RevisionDetail.sameAsBase` is `true` on a merge of either kind whose files are proven to be its
first parent's: Lore lists no difference, and a comparison of both trees finds none in any folder
(names, kinds, modes, sizes, content hashes; at most 1,000 folders and 2 s). Otherwise it is absent
and nothing is claimed.

### Game builds

What the pages show is in [builds.md](builds.md#builds-in-the-browser). For clients:

- `repositoryId` is required on every build route: builds belong to a repository's id. All but `changes`
  and an owner's requests other than `cancel` read LoreHub's records only, so a page may ask again while a build runs.
- With builds off, the two lists are empty and the other routes answer `build_not_found`. A build of
  another repository is `build_not_found` too.
- `engine` and `platform` are open strings: LoreHub will add values. A package is always one ZIP,
  whatever it holds. `package.state` is `available`, `expired` or `missing`.
- A build's `engine`, `engineVersion` and `platform` are what it was made with, and its package is for.
  `earlierSettings` says that its target is set up differently now.
- `setup` is null unless the person owns the repository and the operator allowed its owners to set up
  builds. It lists the platforms a target can be added for (`addable`), the targets that can be changed
  (`editable`) and the installed `engineVersions`. A change sends the `version` of the `setup` it was made
  from. Every setting is replaced: a `projectDir` left out is the repository's root, a `preset` left out
  is none. Any other field, such as a branch or a time limit, is refused by name.
- `changes.state` is `found` (`revisions` are proven to lie in between, `count` says how many),
  `not_in_history`, `unknown` (the history could not be followed far enough) or `none`.
- An answer names no builder, path or token. In `summary` and the log, `<hidden path>` stands for an
  absolute path and the rest of its line, also in records from before an upgrade ([Logs](builds.md#logs)).

## Errors

`{ "error": { "code": string, "message": string } }`

| HTTP | Code |
|---|---|
| 400 | `bad_request`: invalid hash, cursor, limit, path or repeated parameter; malformed request. `invalid_name`: a repository name LoreHub or Lore refuses (S2) |
| 401 | `unauthenticated`: no valid Access token (cloudflare-access mode) |
| 403 | `forbidden`: may not create repositories on this server (S2); `forbidden_host`; `forbidden_origin`: a state-changing request that is not JSON, lacks `X-LoreHub-Request: 1`, or has another `Origin` than `auth.publicOrigin` (or none is configured); `downloads_off`: build packages can't be downloaded on this LoreHub; `setup_not_allowed`: the operator hasn't allowed this repository's owners to set up this build target |
| 404 | `not_found` (no such endpoint or method), `unknown_server`, `repository_not_found`, `branch_not_found`, `branch_empty` (the branch has no revisions yet), `revision_not_found`, `path_not_found`, `principal_not_found` (nobody has signed in with that identity), `grant_not_found`, `build_not_found` (no such build or build target in this repository), `package_unavailable` (it was removed, or its file is missing) |
| 409 | `not_a_directory`, `not_a_file`, `ambiguous_revision` (a shortened id that fits more than one revision), `ambiguous_email`, `owner_change_admin_only` (collaborator routes never change an owner), `name_taken` (the server has a repository with this name), `provisioning_pending` (a request for this name is in progress), `build_active` (only an ended build can be built again), `revision_not_trusted` (the revision was not found on the branch that the target builds), `setup_changed` (the targets, or what owners may set up, are no longer as in the `setup` that was sent), `engine_unavailable` (no connected builder for this repository has this engine version) |
| 429 | `quota_exceeded`: a creation limit (S2); the hourly rate with `Retry-After` |
| 413 | `too_large` (folder entries or file size over the limits; `reason: "downloadable"` for a file `/download` gives) |
| 500 | `internal_error`: a bug, logged with details |
| 502 | `lore_unavailable` (Lore code 28), `lore_error` (any other Lore failure) |
| 503 | `busy`, with `Retry-After: 1`: the Lore queue or the report-read queue is full, too many downloads are running, or the server is shutting down; `identity_unavailable`, with `Retry-After: 1`: the Access signing keys could not be fetched |
| 504 | `timeout` |

`not_found` and `internal_error` were added to the proposal's list. The
proposal had no code for an unknown route or for an unexpected failure.

## Structure

| File | Role |
|---|---|
| `packages/api-types/src/index.ts` | The contract: types only. |
| `apps/api/src/config.ts` | Loading and validating the configuration. |
| `apps/api/src/server.ts` | `buildServer`: the `RepositoryBrowser` interface, loopback checks, routes, input checks, error mapping, headers. |
| `apps/api/src/reports.ts`, `report-projection.ts` | Stored semantic reports ([report-api.md](report-api.md)). |
| `apps/api/src/builds/pages.ts`, `first-parents.ts` | Game builds for the browser; following a line of history ([builds.md](builds.md#builds-in-the-browser)). |
| `apps/api/src/main.ts` | `startApi` (load the web app, open, listen, verify the bound address, `stop()`) and `main` (configuration, signals). |
| `apps/api/src/web.ts` | The built web app: read into memory at startup, served by exact path, index.html for app routes, its CSP. |

The API reaches Lore only through `RepositoryBrowser`, which `LoreBrowser`
implements; it never imports the SDK. Input is checked in the API and again in
lore-client.

## Tests

- **`config.test.ts`:**
  - defaults, and the example file;
  - only loopback listen hosts;
  - unknown keys, invalid values and explicit nulls;
  - `webDir` and the reserved server ids;
  - `main` exits with 2 or 1 before creating a data directory, also for a
    configured web app that can't be read.
- **`server.test.ts`:** through Fastify's `inject` with a fake browser:
  - the peer address and Host checks (unknown routes too), and a real socket
    with a foreign Host header;
  - each endpoint's call, and `no-store` on every response;
  - blob headers, and RFC 8187 file name encoding;
  - downloads: headers, a file larger than what sockets buffer, a reader that leaves or stalls,
    shutdown, and a repository that may no longer be read;
  - 400 before any browser call;
  - every error code's status, `no-store` and `Retry-After`;
  - 500 and 404 handling.

  With a real `LoreBrowser` over fake Lore calls: a stalled call gives 504,
  then 503 `busy` while it holds its slot, then health returns to zero; and
  Lore messages carrying local paths never reach a response.
- **`main.test.ts`:**
  - a real listen;
  - a second instance on the same data directory refused;
  - an idempotent `stop()` releasing the lock;
  - a failure while building the server releasing the lock, then a successful
    start;
  - a port in use failing startup and releasing the lock.
- **`web.test.ts`:** the built web app: files by exact path only (source maps
  and unknown types not served), index.html with its CSP for app routes, a
  missing asset 404 rather than HTML, traversal attempts never reaching a file
  outside the build, links in the build refused, API paths keeping JSON
  errors, the loopback checks, and API-only operation without a build.
- **`report-*.test.ts`:** stored semantic reports ([report-api.md](report-api.md)).
- **`cleanup.test.ts`:** the test cleanup helper runs every step and rethrows.
- **`api-live.test.ts`**, with `LOREHUB_LORE_URL`: navigation from repository
  list to branch, history pages, folder listing, file bytes and revision
  details, and error codes from a real server (including an unreachable one).

## Known limitations

- Managed sign-in (Cloudflare Access) is tested with synthetic tokens only; see
  [access-control.md](access-control.md#limitations-and-risks).
- Not run on Linux (T004).
