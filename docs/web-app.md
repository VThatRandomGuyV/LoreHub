# LoreHub web app (`apps/web`)

Step 4 of the repository browser milestone (`docs/design/repository-browser.md`,
sections 6 and 9): a read-only web interface over the browser API
(`docs/browser-api.md`). It lists repositories, browses branches and folders,
shows files, history and what a revision changed. The revision page also shows
semantic reports and text diffs ([revision-report.md](revision-report.md)). The
app has no database, runner, authentication or report generation.

Stack, as approved: React 19, Vite 8, Tailwind CSS 4, TanStack Query 5 and
React Router 7. React Router 8 needs Node 22.22, and this repository supports
22.13 (22.6 before the job store), so version 7 is pinned. Vite 8 needs Node 22.12 to build.

## Running

Production (one process, decision B-5): build once, then the API serves the app.

```sh
npm run web:build                                  # apps/web/dist (git-ignored)
LOREHUB_CONFIG=lorehub.config.json npm run api     # http://127.0.0.1:4300/
```

Development: run the API as above, then the Vite dev server, which proxies
`/api` to it.

```sh
npm run web:dev                                    # http://127.0.0.1:5173/
LOREHUB_API_URL=http://127.0.0.1:4400 npm run web:dev   # if the API listens elsewhere
```

## Loopback only

There is no authentication, so both servers serve this machine only:

- **The API:** see `docs/browser-api.md`, Security. Its loopback and Host
  checks apply to the app's HTML and assets too.
- **The Vite dev and preview servers:**
  - They bind `127.0.0.1` with a fixed port (`strictPort`).
  - A plugin (`dev-loopback.ts`) refuses to start them if the host resolves to
    anything else, including `vite --host` and `--host 0.0.0.0`.
  - The `/api` proxy target (`LOREHUB_API_URL`) must be `http://` on
    `127.0.0.1`, `localhost` or `[::1]`, with no path or credentials.
  - The proxy sets the API's own Host header (`changeOrigin`), which the API
    requires.
  - Vite's own Host check refuses other host names (DNS rebinding).

## Routes

| Route | Page | API calls |
|---|---|---|
| `/` | Servers and their repositories | `/servers`, `/servers/{s}/repositories` per server |
| `/{server}/{repo}?branch=&path=` | Files of a branch (default branch when none) | `/repos/…`, `/branches`, `/tree/{hash}`, the README's `/blob/{hash}` at the root |
| `/{server}/{repo}/tree/{rev}?path=&branch=` | Files pinned to a revision | `/branches` (for the selector), `/tree/{rev}`, the root README |
| `/{server}/{repo}/blob/{rev}?path=&branch=` | One file | `/blob/{rev}` |
| `/{server}/{repo}/history/{rev}?cursor=&branch=` | History from `rev`, newest first | `/history/{rev}?cursor=` |
| `/{server}/{repo}/revision/{rev}?branch=` | A revision, its changed paths and its semantic report | `/revisions/{rev}`, `/revisions/{rev}/report`; `/blob` twice per opened text diff |

The `/tree/{rev}` route is an addition to the design's table. It keeps folder
navigation pinned: without it, a link to a subfolder would have to name the
branch again.

## Immutable revision navigation and branch freshness

`src/lib/query-core.ts` separates two kinds of data (changed in review, F011):

- **Revision data** never changes: listings, files, history pages and revisions,
  all read by hash. Its queries never go stale and are shared between pages.
- **Mutable metadata** can change on the server: branch heads, repository
  details such as the default branch, and repository lists.
  - Branch resolutions, branch lists and repository details are keyed by a
    *visit*: the router's location key, which is new for every navigation.
  - Within a visit the result is fixed. Nothing refetches it on focus,
    reconnect or a timer, and there is no polling. The one exception (stage 5)
    is a report job's status, polled while the job is active
    ([revision-report.md](revision-report.md#the-reports-job-stage-5)); never
    branch heads or repository data.
  - These queries are dropped as soon as no page uses them, so a later visit,
    back and forward included, asks the server again.
  - Repository lists are fetched each time a list is shown.
  - Semantic reports belong here too, because a report can be replaced. They are
    keyed by the *entry* to the page, so every entry asks again.

What this means for navigation:

- **Entering a branch view** resolves the branch's current remote head:
  through a link, the repository title, "latest on <branch>" or the branch
  selector. It reads the head from `/resolve`, a single-branch lookup on the
  server, one request for the branch on screen (F051).
- **Branch enumeration is not branch resolution (F051).** `/branches` fills
  the branch selector only. A Lore 0.15 server may answer that list from a
  read up to about a second old, so its `latestRevision` values are never used
  as a head, and a branch the list doesn't show yet still opens (the selector
  then offers it beside the listed ones).
- **An open view never changes by itself.** Its head stays fixed until the
  user chooses "Check for newer revisions", the only explicit refresh. It
  resolves the branch again (and refreshes the selector's list beside it).
- **Every link the view renders carries the resolved hash:** folders, files,
  history, the revision, and the Files/History tabs. So navigation from a
  branch view stays revision-pinned.
- **Pinned pages.** Every other page is addressed by a full 64-character
  hash. A `branch` parameter on those pages is only context ("reached from
  branch main", "latest on main"); nothing is read by it. The pinned files
  view fetches the branch list for its selector only.
- **History pages.** Each page is fetched by hash. "Older" follows the API's
  `nextCursor`, which goes into the URL, so a page of history is itself a
  stable address.
- **Invalid addresses.** A hash, cursor or path that isn't valid is reported
  before any request is made.

## Repository identity

Every API response about one repository carries its Lore repository id. The
client (`src/lib/identity.ts`, `src/lib/api.ts`) records the first id it sees
for each (server, name) pair in the browser tab. Every later response is
checked against it: repository lists, details, branch lists, listings,
history, revisions, and the `X-LoreHub-Repository-Id` header on file bytes.

**Validation first (F014).** An id is recorded or compared only after the
response passed every other check:

- its shape;
- for file bytes, the `application/octet-stream` content type;
- that it answers the request: the revision, folder, history anchor and first
  revision of a page must be the ones asked for.

A refused response therefore never establishes an identity. Malformed
responses become an error state rather than a crash.

**A changed id (F012):**

- **Recorded for the whole repository.** The first response with a different
  id records a conflict for that repository, whichever query saw it, auxiliary
  ones included (such as the branch selector on a pinned view).
- **Every response refused.** While the conflict stands, every response about
  that repository is refused with the same error, even one from the old
  repository.
- **Every view replaced.** `RepoGuard` wraps every repository route and
  subscribes to the registry. On a conflict it replaces the page with "The
  repository changed while you were browsing", including pages whose data is
  cached. The repository list does the same for its server.
- **Two ways out:**
  - *Start over with the current repository:* forget the recorded id and the
    conflict, cancel requests in flight, and drop every cached response about
    that repository and the server's repository list.
  - *Back to the repository list:* the same for the whole server.

**Late responses.** Each request takes a ticket, the server's epoch, before it
starts, and starting over advances the epoch. A response that arrives after a
start-over, even one that wasn't cancelled in time, is refused as superseded.
It can never re-establish the previous id. A query still on screen asks again
once.

## States

Every page has loading, empty and error states.

- **Error titles** come from the API's error codes, plus the client's own:
  `network` when the API is unreachable, `invalid_response`, and
  `identity_mismatch`.
- **Recovery links:**
  - "Open it as a file" for `not_a_directory`;
  - "Open it as a folder" for `not_a_file`;
  - "Open the containing folder" for `path_not_found` on a file;
  - "Open the default branch" (when a branch was named) and "Check again" for
    an unknown branch (it may have been created a moment ago). Only the lookup
    decides that a branch is missing; the branch list, even an empty one, may
    be stale and is not consulted (F052);
  - "Check again" for a branch with no revisions yet (`branch_empty`).
- **Try again** is offered for transient failures (`busy`, `timeout`,
  `lore_unavailable`, `lore_error`, `network`). Only `busy` (503 with
  `Retry-After: 1`) is retried automatically, at most twice. A `timeout` may
  leave Lore work running, so it is not retried automatically.
- **Empty states:** no servers configured, no repositories, a branch with no
  revisions yet, an empty folder, an empty file, and a revision without changed paths.

## Untrusted repository content

Names, paths, branch names, messages and file content come from the
repository and are handled as untrusted data:

- **Text only.** Everything is rendered as React text nodes. Nothing uses
  `dangerouslySetInnerHTML`, Markdown or HTML rendering. The README is shown as
  plain text (B-4 allows plain text for the first cut), so it can't load
  images or run anything.
- **Invisible characters made visible.** Control, zero-width and
  bidirectional characters in names, paths, branch names and messages are
  shown as `‹U+XXXX›` (`visibleName`, `visibleMessage`), so a name can't
  disguise itself.
- **Bidi warning.** File content isn't altered. A file or README that
  contains bidirectional control characters gets a warning above it.
- **Text or binary.** A file is shown as text only if it has no NUL byte and
  decodes as strict UTF-8. Otherwise the page shows its size and a download
  link.
- **Downloads.** A download uses a `blob:` URL made from the bytes already
  fetched and identity-checked, with `application/octet-stream`
  (`src/lib/download.ts`, F013).
  - A link records the exact bytes and file name it was made for, and is
    shown only while both match what is on screen. After navigating to another
    file, even a cached one, the previous file's link is never offered.
  - The component is also keyed by revision and path.
  - A link is revoked when replaced or unmounted.
- **Size limits.** The API refuses files over `maxBlobBytes` (5 MiB) before
  reading them. A README over 512 KiB is linked rather than fetched.
- **Strict CSP.** The API serves the app's HTML under a strict Content
  Security Policy: `default-src 'none'`, with scripts, styles and fetches from
  its own origin only. It also sends `frame-ancestors 'none'`,
  `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. The build has no
  inline script or style (`assetsInlineLimit: 0`, no module-preload
  polyfill), so it needs no `unsafe-inline`.
- **No other origins.** Requests go to the same origin only (`/api`), with
  `cache: "no-store"`, and redirects are refused.

## Serving the build (B-5)

`apps/api/src/web.ts` reads `apps/web/dist` into memory at startup, or the
configured `webDir`.

- **Startup checks.** Links in the build are refused, and the build is
  bounded to 200 files and 20 MiB. Only known file types are served, so
  source maps are not.
- **Exact lookup.** A request is answered by looking up its exact URL path in
  that map. No request path ever becomes a filesystem path.
- **Fallbacks.** Any other GET outside `/api` gets `index.html`, so app routes
  survive a reload. A miss under `/assets/` gets a 404, never HTML. `/api/*`
  keeps its JSON errors.
- **Reserved server ids.** `api` and `assets` are refused as server ids,
  because the app's URLs start with the server id.
- **No build.** Without a build, the API serves only `/api` and says so at
  startup.

## Structure

| File | Role |
|---|---|
| `src/main.tsx` | Creates the services over the browser's `fetch` and mounts the app under a `BrowserRouter`. |
| `src/App.tsx` | The routes inside the page frame (`AppRoutes`), shared by `main.tsx` and the component tests. |
| `src/queries.ts` | `createServices` (identity registry, API client, query client, the polling clock) and `ServicesProvider`; React hooks over the query options; the visit key; identity-conflict subscriptions; "start over"; `useProcessingStatus` (stage 5). |
| `src/lib/processing.ts` | Stage 5: the report job's polling policy and wording. |
| `src/lib/query-core.ts` | Query options and cache policy (revision data vs mutable metadata), `forgetRepository` / `forgetServer`. |
| `src/lib/download.ts` | Download links bound to their bytes and file name. |
| `src/components/RepoGuard.tsx` | Replaces every repository page with the identity conflict once one is recorded. |
| `src/lib/api.ts` | The API client: URLs, response shape checks, answer checks, identity checks, error mapping. |
| `src/lib/identity.ts` | `RepositoryIdentities` (expected ids, conflicts, epochs, subscriptions), `IdentityMismatchError`, `SupersededError`. |
| `src/lib/text.ts` | UTF-8 or binary decisions, line splitting, invisible-character display, bidi detection. |
| `src/lib/routes.ts` | The app's URLs and the API's path rules. |
| `src/lib/format.ts` | Sizes, times, short hashes. |
| `src/components/` | Layout, repository header and tabs, breadcrumbs, states, file text, and the revision page's parts ([revision-report.md](revision-report.md)). |
| `src/pages/` | Home, Files (branch and pinned), Blob, History, Revision. |
| `dev-loopback.ts`, `vite.config.ts` | Loopback enforcement and the dev proxy. |

`src/lib` has no React or DOM dependency, so `node --test` can test it.

## Known UI issues (sandbox pilot, 2026-12-06)

The web app was restyled after GitHub/GitLab conventions during the sandbox
pilot, at the owner's direction, as an interim look; a design that fits game
development may follow. Open issues:

- **The Commits tab stays on the revision it was opened from.** Every page is
  pinned to a revision hash (see below), and the tab links to the history from
  the page's own revision. Opened from an older revision page, it lists history
  from that revision, and a reload reads from the same hash again, so newer
  pushes don't appear until "latest on <branch>" is followed. Users expect it
  to follow the branch head, as GitHub's does. A fix needs a branch-based
  history route resolved through `/resolve`, like the Files view.
- **Large commits bury the compared files**: an engine re-save of 253 assets
  listed 197 "not supported" files before and around the 53 compared ones.
- **Level edits show World Partition external actor file names**
  (`__ExternalActors__/…/<random>.uasset`), not the actor and level.

## Tests

**The component tests are switched off for now.** The owner deferred frontend
tests until the UI settles: `npm test` runs `test:node` only. `npm run
test:web` still runs Vitest, but `test/ui` still expects the layout before the
pilot restyle and fails on it; update or replace it once the UI is settled.

The suites, both reproducible from the repository with no server or browser:

- `npm run test:node`: `node --test` over every package, including
  `apps/web/test/*.test.ts`, the web app's `src/lib` without a DOM.
- `npm run test:web`: Vitest with React Testing Library in jsdom
  (`apps/web/vitest.config.ts`), over `apps/web/test/ui/*.test.tsx`. These
  render the real routes and pages (`AppRoutes`), with the real query cache,
  identity registry and API client, over `test/ui/fake-api.ts`. That is a
  stateful fake of the API at the `fetch` level. A test can push to a branch,
  recreate a repository under a new id, and hold responses to release them late
  or out of order. The router is a `MemoryRouter`, the in-memory twin of the
  app's `BrowserRouter`.

Vitest, React Testing Library and jsdom were approved by the owner (D018).
jsdom is pinned to 28, the last major that supports Node 22.12.

### Library tests (`node --test`)

- **`api.test.ts`:**
  - URL encoding;
  - request options (same origin, no store, no redirects);
  - identity checks across every response type, including blob headers and
    the repository list, and forgetting a repository or a server;
  - responses that answer a different question, including a `/resolve`
    answer for another branch (names compare regardless of case) or without a
    revision hash, and `branch_not_found` / `branch_empty`;
  - malformed responses;
  - API error codes, non-LoreHub error bodies and network failures;
  - cancelled requests;
  - byte-exact file content;
  - F014: no refused response (wrong content type, wrong revision, anchor,
    repository or server) establishes an identity;
  - F016: a repository list requested before starting over is refused as
    superseded, an empty one included.
- **`query-core.test.ts`:** a real TanStack `QueryClient`, with
  `QueryObserver`s standing in for mounted pages:
  - every navigation gets a new location key, including to the same URL;
  - a new visit sees a pushed head, while an open view keeps its snapshot
    through focus and reconnect events. The client is mounted, as
    `QueryClientProvider` mounts it, so the events reach it (F017). A control
    query that does refetch on them proves they arrived;
  - the explicit refresh works, and unused branch queries are dropped;
  - branch resolution and the branch list are separate queries: refreshing
    the list doesn't move the head (F051);
  - revision data is fetched once, and repository lists on every showing;
  - a mismatch seen by the auxiliary branch query is recorded and announced,
    and refuses later responses, old-repository ones included;
  - starting over cancels the request in flight and drops the cache, and the
    late old response does not re-establish the identity;
  - a superseded response is retried once.
- **`download.test.ts`:** navigating A, then B, then A between two cached
  files. Each render offers only the displayed file's bytes and name, read
  back from the real `blob:` URL, and previous links are revoked. Also covers
  matching by bytes and name, and the octet-stream type.
- **`text-routes.test.ts`:**
  - text or binary decisions (NUL, invalid UTF-8, UTF-16);
  - line splitting;
  - invisible-character display, including bidi overrides, zero-width
    characters, C0/C1 controls and line separators;
  - app URLs;
  - React Router matching names that need encoding (spaces, `/`, `%`, `?`,
    `#`, non-ASCII, and a repository named `tree`);
  - path rules;
  - formatting;
  - the dev server's loopback and proxy rules.

### Component tests (Vitest, `test/ui`)

- **`branch-freshness.test.tsx`** (F011, F017, F051):
  - with the fake's branch list frozen at an earlier state (a stale shared
    read), entering, refreshing and navigating a branch view use `/resolve`'s
    head, never the listed one;
  - a branch missing from a stale list opens, and the selector offers it;
  - names resolve regardless of case, links carry the server's spelling;
  - a missing branch (with "Open the default branch"), a branch that appears
    later ("Check again"), a branch without revisions;
  - F052: with an empty branch list frozen, a missing branch still shows its
    recovery actions, and once created it opens through "Check again" while
    the list stays empty;
  - a `/resolve` answer from a recreated repository replaces the view;
  - an open branch view keeps its snapshot through focus and reconnect events
    (a control query proves they reach the mounted client);
  - only "Check for newer revisions" refetches;
  - links in a branch view carry the resolved hash;
  - entering the view again, back and forward included, resolves the current
    head, while a pinned history page stays pinned;
  - the branch selector enters a new visit, from a branch view and from a
    pinned view.
- **`identity.test.tsx`** (F012, F016):
  - a changed id seen only by the pinned view's auxiliary branch list
    replaces that view although its listing is cached;
  - it also replaces every other page of the repository, without requests,
    and the server's repository list;
  - "Start over with the current repository" drops cached data and shows the
    current repository;
  - "Back to the repository list" starts over with the whole server;
  - a conflict seen by the repository list, and recovery from it;
  - an empty repository list answered before starting over, and delayed, is
    discarded and asked again.
- **`downloads.test.tsx`** (F013), in StrictMode:
  - navigating between two files, uncached, then back and forward cached;
  - at every React commit (a `Profiler` reads the DOM in the commit phase),
    the Download link offers only the displayed file's bytes under its name;
  - replaced links are revoked, and only the link on screen stays live;
  - jsdom has no `blob:` URLs, so `URL.createObjectURL` is replaced by a
    registry that keeps each `Blob` to read back.
- **`history.test.tsx`:** rapid history navigation. Slow pages that arrive
  after the user moved on, back or forward, never replace the page on screen,
  and each page lists exactly its own revisions.

- **`report-panel.test.tsx`, `text-diff.test.tsx`, `processing.test.tsx`:** the
  revision page's report, text diffs and the report's job
  ([revision-report.md](revision-report.md)). `harness.tsx`'s `ManualClock`
  drives the job polling.

Each component test was checked against its defect: with the defect put back
(no `RepoGuard`, branch lists not keyed by visit, download links neither bound
nor keyed, history keeping the previous page while loading, no F016 check),
the test fails.

Tests render without StrictMode by default, so request counts are those of a
production build. In development StrictMode mounts each component twice, and
the first mount's requests are cancelled and asked again.

`npm run typecheck` checks the app and its component tests
(`apps/web/tsconfig.json`, DOM and JSX) and the Vite and Vitest configuration
(`tsconfig.node.json`). `npm run web:build` builds it.

## Known limitations

- **No authentication.** Loopback only.
- **No Markdown.** The README is plain text; Markdown rendering (B-4) is
  deferred.
- **One wasted request after "Start over".** React Router applies the
  navigation in a transition, after the identity registry's synchronous update.
  The page the conflict was shown on therefore renders once more, with its cache
  already dropped. Its requests go to the current repository and are cancelled
  when it unmounts. Nothing stale is shown, but there are one or two redundant
  requests and a brief loading state.
- **Identity across reloads.** Identity is checked within a browser tab only (one
  registry per tab).
  After a reload, the first response sets the expected id again. A pinned URL
  opened later is read from whichever repository has that name then (by
  hash, so it shows that repository's content for that hash, or
  `revision_not_found`).
- **No syntax highlighting,** in files or in diffs.
- **Large files.** Text files up to the API's 5 MiB limit are rendered whole,
  in one text block.
- **No time zone or author.** Times use the browser's locale and time zone,
  and Lore provides no author ("Author not recorded by Lore").
- **Dev server CSP.** The Vite dev server sends no CSP (its hot reload uses
  inline scripts); the production build served by the API does.
- **Not tested on Linux** (T004) or against an authenticated Lore server
  (T003).
