# LoreHub web app (`apps/web`)

Step 4 of the repository browser milestone (`docs/design/repository-browser.md`,
sections 6 and 9): a read-only web interface over the browser API
(`docs/browser-api.md`). It lists repositories, browses branches and folders,
shows files, history and what a revision changed. The revision page also shows
semantic reports and text diffs ([revision-report.md](revision-report.md)). The
app has no database, runner, authentication or report generation.

Stack, as approved: React 19, Vite 8, Tailwind CSS 4, TanStack Query 5 and
React Router 7. The look is GitHub's Primer design system, chosen by the owner
(2026-12-06): `@primer/react` components, `@primer/primitives` design tokens and
`@primer/octicons-react` icons, all MIT-licensed, which AGPL-3.0 LoreHub can
include. Tailwind remains for layout; its colour names point at Primer's tokens
(`src/index.css`). Where Primer has no component, the page follows GitLab: the
revision page's changed-files tree is modelled on GitLab's commit view. React Router 8 needs Node 22.22, and this repository supports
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
| `/` | Servers and their repositories; "New repository" on servers where the person may create (S2) | `/servers`, `/servers/{s}/repositories` per server |
| `/new?server=` | Create a repository (S2, [repository-provisioning.md](repository-provisioning.md)): name, optional description; while it is still being created, polls every 3 s. Once created, says whether reports are automatic (S3: a warning when discovery is at its limit or turned off) | `/servers`, `POST /servers/{s}/repositories`, `/provisioning/{id}` |
| `/{server}/{repo}?branch=&path=` | Files of a branch (default branch when none) | `/repos/…`, `/branches`, `/tree/{hash}`, the README's `/blob/{hash}` at the root |
| `/{server}/{repo}/tree/{rev}?path=&branch=` | Files pinned to a revision | `/branches` (for the selector), `/tree/{rev}`, the root README; with `branch`, `/resolve` (ref state) and `/history/{rev}` (revision number) |
| `/{server}/{repo}/blob/{rev}?path=&branch=` | One file | `/blob/{rev}`, `/branches`; with `branch`, as above |
| `/{server}/{repo}/history?branch=` | Commits of a branch (default branch when none), from its current head | `/repos/…`, `/resolve`, `/branches`, `/history/{hash}` |
| `/{server}/{repo}/history/{rev}?cursor=&branch=` | History from `rev`, newest first | `/history/{rev}?cursor=`, `/branches`; with `branch`, `/resolve` |
| `/{server}/{repo}/revision/{rev}?branch=` | A revision, its changed paths and its semantic report | `/revisions/{rev}`, `/revisions/{rev}/report`; `/blob` twice per opened text diff |
| `/{server}/{repo}/collaborators` | An owner's repository: its collaborators (S1) and, since S3, a warning when its reports are not automatic | `/servers/{s}/repositories/{id}/collaborators` |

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
  history, the revision, and the Code tab. So navigation from a branch view
  stays revision-pinned. The exception is the **Commits tab**: from any page
  with branch context it opens `/history?branch=`, which resolves the branch's
  current head on arrival, even when the page shows an older snapshot (item 3a).
  Without branch context it opens the pinned revision's history.
- **Pinned pages.** Every other page is addressed by a full 64-character
  hash. A `branch` parameter on those pages is only context ("reached from
  branch main", "latest on main"); nothing is read by it. Pinned Code and
  Commits pages fetch the branch list for the selector only.
- **Ref state (item 3a, `src/lib/refstate.ts`, `src/components/RefBar.tsx`).**
  The selector button on Code and Commits pages says what the page shows. Only
  a branch route shows the branch icon and name. A hash-pinned route always
  shows the commit icon with the short hash and revision number, even when the
  hash is the branch's current head (F080): its address keeps reading that hash
  after the branch moves. On a pinned page with branch context, the branch is
  resolved once per visit (`/resolve`): if its head is another revision, a
  warning banner says "You're viewing r3 (…), not the latest on main" with
  **View latest** (the branch's Files or Commits route); if it is the revision
  shown, there is no banner. Without branch context, or while the head is
  unknown (resolving, or the lookup failed), the page shows the pinned
  identity only: no banner, no claim about the branch. The revision
  number comes from the revision's first history page (revision data, shared
  with the Commits page). Choosing a branch in the selector opens its latest
  Files (on Code pages) or Commits (on Commits pages).
- **History pages.** Each page is fetched by hash. "Older" follows the API's
  `nextCursor`, which goes into the URL, so a page of history is itself a
  stable address. On the branch Commits route the first page is read at the
  head resolved on that visit, and Newer/Older link to the pinned
  `/history/{head}?cursor=` route, so a push can't shift the pages being read.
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
| `src/lib/refstate.ts` | Branch-following versus pinned ref state, the historical banner text, the Commits tab and history page links (item 3a). |
| `src/lib/format.ts` | Sizes, times, short hashes. |
| `src/lib/filetree.ts` | The changed-files tree of the revision page. |
| `src/index.css` | Primer tokens and Tailwind; the CSS layer order (see "Look and known UI issues"). |
| `src/components/` | Layout, repository header and tabs, breadcrumbs, states, file text, and the revision page's parts ([revision-report.md](revision-report.md)). |
| `src/pages/` | Home, Files (branch and pinned), Blob, History (branch and pinned), Revision. |
| `dev-loopback.ts`, `vite.config.ts` | Loopback enforcement and the dev proxy. |

`src/lib` has no React or DOM dependency, so `node --test` can test it.

## Look and known UI issues (2026-12-06)

At the owner's direction the app follows GitHub/GitLab conventions rather than
an invented design. It started as a hand-made GitHub look in the sandbox pilot
and now uses Primer itself. A design that fits game development may follow.

Primer notes:

- **CSS layers.** Primer's CSS is unlayered, so Tailwind's utilities are
  imported unlayered too (theme and preflight stay layered). Otherwise
  Primer's BaseStyles would beat every utility, colouring every link blue.
- **Tokens live on ThemeProvider's element**, not `:root`, so the Tailwind
  theme is `@theme inline`. A plain `@theme` would resolve the tokens on
  `:root`, where they don't exist.
- **Content Security Policy.** The build still has no inline style or script,
  and the app ran under the API's CSP (`style-src 'self'`) with no violation
  on every page. Primer sets inline styles only through the DOM, which the
  CSP allows. Its popover polyfill adds a `<style>` element only in browsers
  without native popovers, where the CSP would block it.
- **Bundle size.** About 900 KB of JS (217 KB gzipped) and 260 KB of CSS, up
  from 390 KB of JS: Primer and the full token set. Well within the API's
  20 MiB build bound; code splitting can come later if it matters.

The revision page lists its changed files in a folder tree beside the file
boxes, with each file's semantic change count, after GitLab's commit view.
Choosing a file scrolls to its box and opens it. "With semantic changes" shows
only files whose report entry has changes, and says how many are hidden.
"Collapse all" and "Expand all" act on every box. The list keeps the
revision's order.

Open issues:

- **Resolved (item 3a): the Commits tab now follows the branch head** when the
  page has branch context; see "Immutable revision navigation and branch
  freshness".
- **Large commits still list every file**: an engine re-save of 253 assets
  lists 197 "not supported" files around the 53 compared ones. The file tree
  and the "With semantic changes" filter (32 files for that commit) make this
  manageable, but the default view is still the full list.
- **Level edits show World Partition external actor file names**
  (`__ExternalActors__/…/<random>.uasset`), not the actor and level.

## Tests

**The component tests are switched off for now.** The owner deferred frontend
tests until the UI settles: `npm test` runs `test:node` only. `npm run
test:web` still runs Vitest, but `test/ui` still expects the layout before the
pilot restyle (and a `<select>` for branches, now a Primer menu) and fails on
it. With the UI on Primer, it is the next thing to update. `vitest.config.ts`
already lets Vite process `@primer/react` (its JS imports CSS). On 2026-12-06 the
suite loaded and failed 116 of 117 tests, mostly with `window.matchMedia is not
a function`: jsdom needs stubs for the browser APIs Primer uses, then the tests
need the new markup.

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
- **`provisioning.test.ts`** (S2): the name check matches the API's rule; what each request
  state and failure tells the person; what each `automaticReports` value tells the owner (S3).
- **`filetree.test.ts`:** the revision page's changed-files tree: folders and
  files from paths, single-folder chains as one step, folders first.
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
