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
| `/{server}/{repo}/blob/{rev}?path=&branch=` | One file; one too large to show has a download (#83) | `/blob/{rev}`, `/branches`; with `branch`, as above; `/download/{rev}` on a click |
| `/{server}/{repo}/history?branch=` | Commits of a branch (default branch when none), from its current head | `/repos/…`, `/resolve`, `/branches`, `/history/{hash}`; `/merges/{hash}` when a merge made in Lore is listed |
| `/{server}/{repo}/file-history/{rev}?path=&from=&at=&branch=` | The revisions up to `rev` that changed one file (W6), or anything in one folder (#83) | `/file-history/{rev}?path=`, `/branches`; with `branch`, `/resolve` and `/history/{rev}` |
| `/{server}/{repo}/history/{rev}?cursor=&branch=` | History from `rev`, newest first | `/history/{rev}?cursor=`, `/branches`; with `branch`, `/resolve`; `/merges/{hash}` as above |
| `/{server}/{repo}/revision/{rev}?branch=&file=` | A revision, its game builds, its changed paths and its semantic report; `file` opens that changed path (W6) | `/revisions/{rev}`, `/revisions/{rev}/report`, `/revisions/{rev}/builds`; `/builds/{build}/changes` for a failed one; `/merges/{rev}` for a merge made in Lore; `/blob` twice per opened text diff |
| `/{server}/{repo}/revision/{rev}/graph?entry=&path=&graph=&branch=` | Stage 3: the stored Blueprint graph views of one report entry, drawn read-only before and after (see "Graph views") | `/revisions/{rev}/report`, then `/report/graphs?generation=&entry=` and `/report/graphs/{graphId}?generation=&entry=` |
| `/{server}/{repo}/builds?before=` | Game builds: each target's last successful package, then every build ([builds.md](builds.md#builds-in-the-browser)). The tab appears on every page of a repository that has targets or builds, and for an owner who may set some up ([builds.md](builds.md#letting-owners-set-up-builds)) | `/repos/…`, `/builds`; `/history/{hash}` for the revisions' titles |
| `/{server}/{repo}/collaborators` | An owner's repository: its collaborators (S1) and, since S3, a warning when its reports are not automatic | `/servers/{s}/repositories/{id}/collaborators` |

The `/tree/{rev}` route is an addition to the design's table. It keeps folder
navigation pinned: without it, a link to a subfolder would have to name the
branch again.

**Shortened ids (#83).** The pages show the first 12 characters of a revision's id, so an address may
have these in place of `{rev}`. `FullRevision` (`src/components/FullRevision.tsx`) stands around
every `{rev}` route: it asks `/resolve?revision=` and goes on to the same address with the full id,
which every page reads by. An id that fits two revisions or none is said to, with a link to the
commits. When LoreHub couldn't search all revisions (more than 5,000, or many branches), the reader is
asked first, since another one could start the same way
([browser-api.md](browser-api.md#shortened-revision-ids)).

**Titles (#83).** The browser tab names what the page shows, the most specific part first, as a tab
cuts the end: `big.bin at 9a52571cb14e · lab · LoreHub` (`src/lib/title.ts`; every page passes its
parts to `RepoHeader` or `useTitle`). Names are shown as on the page, invisible characters included.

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
  hash (a shortened one leads there, above). A `branch` parameter on those pages is only
  context ("reached from branch main", "latest on main"); nothing is read by it. Pinned Code and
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
  "Newer" goes back one page, also on a page opened from a link: its address is the API's
  `previousCursor` (#83, `historyPager`). Where the API can't tell it (more than 2,000 revisions
  back, or a cursor of another line of history), the button reads "Newest" and goes to the first page.
- **Merges (issue #79).** The Commits list follows first parents. Under each merge made in Lore it
  says how many commits the merge brought in and whose, with links to three of them, and a note
  under the list says that these are not entries of their own. This is a second request
  ([browser-api.md](browser-api.md#merges)), made only when such a merge is listed: the list never
  waits for it, and if it fails the page says so and offers to try again. A count that stopped at a
  limit reads "at least N". A merge without a message gets a title from LoreHub ("Merge of 1
  commit") in the style of "No message", because nobody wrote it; a message is never replaced.
- **File history (W6).** `/file-history/{hash}?path=` lists the revisions up to that hash that
  changed one file, or anything in one folder (#83). It opens from **History** on a file's page, on a
  folder below the root and on each file of a revision. The page's words follow what the path is
  (`pathKind`). A folder's entry opens its revision; a file's opens it with `?file=`: that file is
  opened, scrolled to and kept in place while the page loads, until the reader scrolls, clicks or
  types. If the revision doesn't list the path, a note says so and nothing is opened. "Older" puts the API's `next` in the URL (`from`, `at`).
  The page states each gap where it occurs: an earlier file at the same path, what a merge leaves
  out (different for Lore merges and imported Git merges), and why the list ends
  ([browser-api.md](browser-api.md)). The earlier one may have been a folder where the later one is a
  file, or the other way round, so its entries say "file or folder" and have no link of their own to
  it, only to the revision. A folder can also be listed in a revision in which nothing below it
  changed: Lore itself does that, seen in the first commit made with the Lore command line after a
  Git import. "View file" shows on every page only when the first page's
  newest entry says that the path is a file at `{hash}`; for a removed or moved file the page says
  so instead. It doesn't detect reverts or
  infer authors.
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
  `identity_mismatch`. The API's own message follows the title when it says what to do or
  names what is missing. One that is for whoever runs the servers (Lore's errors, a malformed
  response) is under "Show details" (`TECHNICAL` in `src/components/States.tsx`).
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
  disguise itself. The change view's values and change lines also keep the
  spaces HTML would collapse and name tabs and other spaces (`showSpaces`).
- **Bidi warning.** File content isn't altered. A file or README that
  contains bidirectional control characters gets a warning above it.
- **Text or binary.** A file is shown as text only if it has no NUL byte and
  decodes as strict UTF-8. Otherwise the page shows its size and a download
  link.
- **Downloads.** The download of a file the page shows uses a `blob:` URL made from the bytes already
  fetched and identity-checked, with `application/octet-stream`
  (`src/lib/download.ts`, F013).
  - A link records the exact bytes and file name it was made for, and is
    shown only while both match what is on screen. After navigating to another
    file, even a cached one, the previous file's link is never offered.
  - The component is also keyed by revision and path.
  - A link is revoked when replaced or unmounted.
- **Size limits.** The API refuses files over `maxBlobBytes` (5 MiB) before
  reading them. The page then says so and links to the API's `/download/{rev}` for a file within
  `maxDownloadBytes` (1 GiB, #83): the browser itself saves it, as an attachment, so the bytes never
  pass through the page. An error there (too many downloads at once, for example) shows as a failed
  download in the browser. A README over 512 KiB is linked rather than fetched.
- **Strict CSP.** The API serves the app's HTML under a strict Content
  Security Policy: `default-src 'none'`, with scripts, styles and fetches from
  its own origin only. It also sends `frame-ancestors 'none'`,
  `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`. The build has no
  inline script or style (`assetsInlineLimit: 0`, no module-preload
  polyfill), so it needs no `unsafe-inline`.
- **Graph views.** Graph text is repository content too. The renderer gets it as Unreal
  clipboard text that LoreHub writes (`src/lib/t3d.ts`), never as HTML:
  - free text is only written inside quoted strings, escaped as the renderer unescapes it;
  - unquoted positions hold only constants, numbers, stored-form GUIDs and plain class paths;
  - object names are synthetic (`LoreHubNode_<i>`).

  The renderer draws strings with Lit text bindings. See "Graph views" for the read-only
  mode and the checks.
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
| `src/lib/filehistory.ts` | W6: what the file history page says about gaps and the end of its list, for a file or a folder; which changed file a `?file=` link opens. |
| `src/lib/merge.ts` | What the pages say about merges, made in Lore or imported from Git: titles, counts, authors. |
| `src/lib/builds.ts` | Game builds: what a state, a missing package or a line of history is called. |
| `src/components/Builds.tsx`, `src/components/RevisionBuilds.tsx` | A build's state, package, log and owner's buttons; the builds of one revision. |
| `src/components/TargetForm.tsx` | An owner's form to add or change a build target. |
| `src/lib/title.ts` | The browser tab's title. |
| `src/components/FullRevision.tsx` | Shortened revision ids in an address. |
| `src/lib/format.ts` | Sizes, times, short hashes. |
| `src/lib/filetree.ts` | The changed-files tree of the revision page. |
| `src/lib/changeview.ts`, `src/lib/valueformat.ts`, `src/lib/sidecars.ts`, `src/lib/authors.ts` | G1.5: the change view's sections, folds, wording and values; sidecars and text diff headlines; recorded names and times ([revision-report.md](revision-report.md)). |
| `src/pages/Graph.tsx` | Stage 3: the graph page (loaded only when a graph is opened): graph list, breadcrumb, coverage, sides, change list. |
| `src/graph/renderer.ts`, `src/graph/graph.css` | The renderer chunk (loaded only when a side is drawn): mounts the vendored ueblueprint read-only and applies the route's marks. |
| `src/lib/graph.ts`, `src/lib/t3d.ts` | Pure: the render cap R, layout and focus windows, coverage wording, breadcrumbs; a stored side as clipboard text for the renderer. |
| `vendor/ueblueprint/` | The vendored renderer at `841b3ae` with its licence, `NOTICE.md`, `PATCHES.md` and `lorehub.patch`. |
| `public/third-party-notices.txt` | The renderer's licence notices, served as `/third-party-notices.txt`. |
| `src/index.css` | Primer tokens and Tailwind; the CSS layer order (see "Look and known UI issues"). |
| `src/components/` | Layout, repository header and tabs, breadcrumbs, states, file text, and the revision page's parts ([revision-report.md](revision-report.md)). |
| `src/pages/` | Home, Files (branch and pinned), Blob, History (branch and pinned), FileHistory, Revision, Builds. |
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
- **Tokens live on the elements with `data-color-mode`** (`<html>` and
  ThemeProvider's own), not on `:root` as such, so the Tailwind theme is
  `@theme inline`: a utility reads Primer's token where it applies.
- **Light and dark (#83)** follow the reader's system setting; there is no switch
  in LoreHub. Primer's own dark theme (`dark.css`) applies through the media
  query `prefers-color-scheme`, by attributes that `index.html` already has, so
  the first paint has the right colours without a script, and an open page
  follows a change of the setting. Rules for new work: use Primer's components and
  the colour names of `src/index.css`, never a fixed colour. `test/theme.test.ts`
  fails for a Tailwind palette colour that isn't mapped to a token there. Two
  places keep their own colours: the graph canvas is dark in both modes, like
  Unreal's editor (vendored renderer), and a see-through colour swatch stands on a
  chequered ground, so that it reads the same in both.
- **Content Security Policy.** The build still has no inline style or script,
  and the app ran under the API's CSP (`style-src 'self'`) with no violation
  on every page. Primer sets inline styles only through the DOM, which the
  CSP allows. Its popover polyfill adds a `<style>` element only in browsers
  without native popovers, where the CSP would block it.
- **Bundle size** (2026-12-06). About 900 KB of JS (217 KB gzipped) and 260 KB of CSS, up
  from 390 KB of JS: Primer and the full token set. The dark theme (#83) brings
  the CSS to 395 KB (60 KB gzipped). Well within the API's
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
- **`graph.test.ts`** (Stage 3):
  - the T3D adapter keeps hostile names, titles, comments, defaults and paths inside quoted
    strings (HTML, quotes, `"'`, `End Object`, newlines and tabs);
  - unsafe class paths fall back to a generic class, and only links to drawn nodes are written;
  - ambiguous GUIDs are never node GUIDs or link targets; size and pin flags are written;
  - a friendly name saved as an FText format is filled in as Unreal shows it, or left out when it
    needs more than that (a format modifier, a missing argument);
  - layout (side by side or one side, the first R), focus windows, highlights from the route,
    first change, row targets;
  - navigation keeps both ends of a rewire beyond R, with their windows, keeps a window that
    already holds the target, and reports a target that is not stored;
  - what a mount must draw (nodes and changed connections; hidden and collapsed pins apart);
  - coverage, omission and event wording, breadcrumbs;
  - the API client refuses a graph view with a bad target, a wire mark naming no stored pin,
    another graph, generation or path, or inconsistent counts, and a graph index for another
    path.
- **`merge.test.ts`:** the wording for both kinds of merge: a message is never replaced, a count
  that stopped at a limit, authors against the merger, and when "left the files as they were" is said.
- **`filetree.test.ts`:** the revision page's changed-files tree: folders and
  files from paths, single-folder chains as one step, folders first.
- **`changeview.test.ts`, `signals.test.ts`** (G1.5): the change view's grouping, folding,
  wording, flat reasons and row accounting; completeness and confidence signals; recorded
  names, Git and Lore times; sidecars and text diff headlines
  ([revision-report.md](revision-report.md)).
- **`filetypes.test.ts`** (PR #63): file types from paths, exact report asset classes
  and handlers, and the file header's named change counts and their fallbacks
  ([revision-report.md](revision-report.md#file-types-and-compact-headers-pr-63)).
- **`filefilter.test.ts`** (PR #64): search over paths and previous paths, exact
  extensions, type and coverage filters combined, their counts, and the header label
  of a line-ending or byte-order-mark-only text diff
  ([revision-report.md](revision-report.md#finding-files-search-type-filters-and-the-tree-pr-64)).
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
- **`build-setup.test.tsx`:** an owner's form for a build target. Refreshing the engine versions keeps
  the draft and the chosen version while builders come and go, and when the first target appears.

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

## Graph views (Stage 3)

The design is [design/blueprint-graph-visualization.md](design/blueprint-graph-visualization.md)
(Stage 3). The revision page's semantic box offers "View graphs" for an entry whose stored
report has graph views. That opens `/{server}/{repo}/revision/{rev}/graph?entry=&path=&graph=`.

**Loading.** The page (`Graph-*.js`) is a lazy route. The renderer (`renderer-*.js`, ueblueprint
and lit, about 270 KB, plus 28 KB of CSS) loads only when a side is drawn. The revision page
loads neither, and a listed state machine loads no renderer.

**Data.** The page looks up the report on every entry (as the revision page does). It binds
every graph request to that report's generation and the entry's index, and checks that the
entry's path is still the one in the address. The API client also refuses a graph index or a
graph view whose `path` is not that entry's path. A `409 report_replaced` looks the report up
again, once per generation, and says so. Graphs are chosen by GUID from the entry's index. A
nested graph's label is its breadcrumb, with links to ancestor views that are stored.
Highlights, row targets and `located` come from the route; the page compares nothing itself.

**Read-only** (vendored patch 1):
- The renderer's only inputs are panning (drag with either mouse button) and wheel zoom.
- No selection, drag, delete, copy, cut, paste, duplicate, undo or keyboard shortcut input
  exists.
- The node and link layers are `inert`, so no pin default can be focused or typed into.
- The renderer zooms out from 1:1 but not further in (upstream behaviour).
- A node's advanced-pin arrow does not open (it is inert).

**Positions** (vendored patch 4). Nodes keep their saved positions relative to one another.
ueblueprint's paste snaps each node to its 16-unit grid separately, which changes those
offsets. In read-only mode every node instead moves by the same whole-unit offset and none is
snapped. Editing in ueblueprint keeps upstream's snapping.

**Sizes.** Nodes placed close together only fit when they are as high as in the Unreal editor, so
`src/graph/graph.css` gives the rows of a node Unreal's heights. They were measured in Unreal 5.8: a
small editor module built 127 common nodes, wrote down the size the editor gave each and where its
pins were, and the renderer drew the same nodes from their clipboard text. 117 are within 1 px of
Unreal's height, one is 1.3 px higher and nine are lower, mostly because the renderer has no asset
picker for an unlinked object or class pin and no "Add pin" for some nodes. Widths are not matched: they depend on the system's font. Nodes that overlap in the
Unreal editor also overlap here, for example two variables placed 32 units apart, each 38 high.

**Compact nodes** (vendored patch 5). Comparisons, array functions and similar nodes have no header in
Unreal and none here.

**What is drawn:**
- **Side by side** when both sides together have at most R nodes.
- **Otherwise one side**: after first, or before for a removed graph, with a Before/After
  toggle when both exist. A side with more than R stored nodes draws its first R in stored
  (rank) order, the changes first, and says so.
- **Rows.** A row sets a target on each side that has one (the route's `target.before` and
  `target.after`; for a rewire these are the two ends). On each such side:
  - a target among the first R is centred in the first R;
  - a target outside them opens a **focused window**: that node and its one-hop neighbours by
    GUID ascending, at most R. It is announced as "Focused on this change: n of N stored
    nodes", with a way back to the first R. A window that already contains the target is kept.

  The side without a target goes back to its first R. When only one side is drawn, the
  Before/After toggle shows the other side's end of the same change, with its window. The page
  switches sides when only the other side has a target. Rows that can't be located explain why
  instead of navigating.
- **Failures are stated.** The page names the side when a target is not among that side's
  stored nodes, when the renderer does not draw it, or when it can't be centred. A side whose
  drawing lacks a node or changed connection that it should have says so above the canvas.
  Changed connections on hidden or collapsed advanced pins are counted apart, as not drawn.
  Centring scrolls in steps, because the renderer extends its grid by a bounded amount per
  scroll.
- **Layout only.** Moves and resizes are listed apart, as "Layout only (not counted as
  changes)".
- **Coverage.** A side that shows the whole graph says nothing. One that doesn't says so in a few
  words ("2 changed nodes are not shown", `coverageNote`), and its details give the route's
  coverage (focused views, changed and layout-only counts, connections leading outside the view).
  The graph list says how many graphs can't be shown, with the reasons in its details.

**State machines are listed, not drawn.** ueblueprint has no state-machine shapes. Drawn as
Blueprint nodes, a machine's states and transitions overlap (checked on the
`ABP_ExpSM-StateMachine` sample). So a `state_machine` graph shows each side as a list of its
nodes: LoreHub's titles ("State Idle", "Transition Idle to Walk / Run", "Entry"), the route's
marks, and the change rows scrolling to an item. This is the design's list fallback
(criterion 6). State and transition-rule graphs inside a machine are ordinary graphs and are
drawn. Anim and Enhanced Input node classes the renderer cannot title get LoreHub's title.

**Fallback.** The change list is always shown. When a side fails to draw, or the renderer chunk
fails to load, the page says so and the list remains. The revision page's event list is
unchanged.

**CSP** (vendored patch 2). The page runs under the API's policy without `'unsafe-inline'`
styles. The renderer's style attributes are set through the CSSOM instead. The browser checks
record no CSP violation.

**Fonts** (vendored patch 3). ueblueprint's Roboto files are not shipped, because their licence
notice could not be verified (D4). The renderer uses the system's fonts.

### Render cap R (D10)

R is `RENDER_CAP` in `src/lib/graph.ts`: **400**. It was measured in headless Chrome on a
Windows 11 development machine. One side was drawn in a 1000×520 host, timed from `mountSide`
(T3D, paste, render, marks) through two animation frames, as the median of three runs. The
synthetic graphs are POC-style (`scripts/graph-poc/synth.mjs`): Print String-like calls fed by
variable getters, exec-chained.

| Nodes on one side | Median | Runs |
|---|---|---|
| 100 | 0.22 s | 0.22, 0.23, 0.19 |
| 200 | 0.45 s | 0.50, 0.45, 0.44 |
| 300 | 0.80 s | 0.80, 0.80, 0.78 |
| **400** | **1.25 s** | 1.28, 1.22, 1.25 |
| 600 | 2.80 s | 2.55, 2.83, 2.80 |
| 1,000 | 7.39 s | 7.37, 7.39, 7.53 |
| Densest sample side (`ABP_Unarmed-UE56` EventGraph, 42 nodes, 38 links) | 0.07 s | 0.11, 0.07, 0.07 |

400 is the largest measured size within 2 s.
- **Six runs at 400 nodes** (each a median of three):
  - on a quiet machine: 1.49, 1.23 and 1.25 s;
  - with other applications holding the CPU at about 70%: 2.02, 1.86 and 1.77 s.
- **300 nodes** stayed within 1.3 s in every run.

The timings vary with machine load. R = 300 would keep a margin under load; this is noted for
the owner.

### Browser checks (`scripts/graph-viewer`, development only)

`serve.ts` runs the real API (development access, loopback only, the built app under its real
CSP) over a temporary report store with one processor-version-3 report:
- the local `samples/` pairs, run through the uasset handler and the report generator's own
  sanitizing and graph-section steps;
- synthetic graphs:
  - `BP_0Hostile`: hostile strings;
  - `BP_0Rewire`: 1,000 nodes a side, with two rewires whose ends rank beyond the first 400 on
    both sides;
  - `BP_0OffGrid`: nodes saved off the 16-unit grid, some a few units apart;
  - `BP_Chain0100` to `BP_Chain1000`: 100 to 1,000 nodes.

  The report's view budget is spent in path order, so the checked fixtures are named `BP_0*`
  to keep their views. `BP_Chain1000` gets none, and the timings skip it.

`check.mjs` drives headless Chrome over the DevTools protocol. It writes `results.json` and
screenshots (screenshots of sample assets stay local) and checks:
- lazy loading, and no CSP violation;
- for every sample view: drawn marks equal the route's marks, node and wire counts, coverage
  text, and that every change row centres its target on the right side (the rewired
  before-side end included) or explains itself;
- layout-only rows apart;
- state machines listed with readable titles;
- read-only behaviour: dragging a node pans and moves nothing; Delete, Backspace, Ctrl+A, C,
  X, V, D, Z and Y, a paste event carrying a node, and typing into a pin default change no
  node, link or default; nothing is selected; zoom still works;
- hostile strings: no script runs, no element is made from asset text, every stored node is
  drawn and no other, and the title, comment and pin name show as literal text;
- hidden pins not drawn, friendly names shown;
- every mount reports no expected node or changed connection missing;
- rewires beyond R: rows and the side toggle centre each side's own end, in focused windows,
  with no CSP violation;
- off-grid positions: drawn offsets between nodes equal the saved offsets;
- the cap: 100 + 100 drawn side by side; 600 drawn as one side, the first 400, with the toggle;
- the timings above (`NO_TIMING=1` skips them).

```sh
npm run web:build
node --experimental-strip-types --no-warnings scripts/graph-viewer/serve.ts > serve.out &
node scripts/graph-viewer/check.mjs serve.out <out dir>   # CHROME=<path> if not found
```

The API serves the build it found at start, so restart `serve.ts` after rebuilding.

### Editor comparison

Remaining deferred display fields were checked against the editor where its read-only MCP
tools allow; no plugin was installed. The tools were `BlueprintTools.get_node_infos` and
`ObjectTools.get_properties`, on the test project's own Blueprints.
- **Visible pins and positions agree.** Over 118 nodes in three Blueprints, every node's
  visible pins equal the parser's pins without `bHidden` (50 hidden pins left out), and every
  position is equal.
- **Not verifiable:**
  - advanced pin flags (`bAdvancedView`) and `AdvancedPinDisplay`, friendly names, and comment
    sizes (`NodeWidth`/`NodeHeight`): the tools don't expose them;
  - comment, state and transition nodes: `get_node_infos` can't read them at all.

  These fields remain as decoded and as checked in Stage 2.
- **Found:** a friendly name saved as an FText format (Enhanced Input's split `ActionValue_X`)
  is stored by the parser as its unevaluated pattern and arguments (by design, see
  `readText`). `src/lib/t3d.ts` fills it in for display ("Action Value X"). Without it, the pins of
  a split Blueprint struct were named from their pin names, which end in a GUID.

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
- **Times and authors.** Lore times use the browser's locale and time zone. Git
  times of imported revisions are shown with their original offset and in local
  time. Recorded author names are claims, not verified accounts
  ([revision-report.md](revision-report.md), "The change view").
- **Dev server CSP.** The Vite dev server sends no CSP (its hot reload uses
  inline scripts); the production build served by the API does.
- **Graph views:**
  - the render cap is a fixed constant measured on one machine;
  - the advanced-pin expander is not interactive, so changed connections on collapsed
    advanced pins are only counted;
  - a target that the renderer can't centre (for example in an extremely spread-out layout) is
    reported, not centred;
  - zoom stops at 1:1;
  - the densest real sample available is small (42 nodes);
  - the renderer chunk is about 270 KB.
- **Not tested on Linux** (T004) or against an authenticated Lore server
  (T003).
