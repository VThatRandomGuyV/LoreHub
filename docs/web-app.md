# LoreHub web app (`apps/web`)

Step 4 of the repository browser milestone (`docs/design/repository-browser.md`,
sections 6 and 9): a read-only web interface over the browser API
(`docs/browser-api.md`). It lists repositories, browses branches and folders,
shows files, history and the paths a revision changed. It has no database,
runner, authentication, report generation or semantic diffs.

Stack, as approved: React 19, Vite 8, Tailwind CSS 4, TanStack Query 5 and
React Router 7. React Router 8 needs Node 22.22, and this repository supports
22.6, so version 7 is pinned. Vite 8 needs Node 22.12 to build.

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
| `/{server}/{repo}/revision/{rev}?branch=` | A revision and its changed paths | `/revisions/{rev}` |

The `/tree/{rev}` route is an addition to the design's table. It keeps folder
navigation pinned: without it, a link to a subfolder would have to name the
branch again.

## Immutable revision navigation

- **Resolving a branch.** Only the files page takes a branch name. It reads
  the branch's head hash from `/branches` (the server's branch list) once per
  page load. Every link it renders carries that hash: folders, files,
  history, the revision, and the Files/History tabs.
- **Pinned pages.** Every other page is addressed by a full 64-character
  hash. A `branch` parameter on those pages is only context ("reached from
  branch main", "latest on main"); nothing is read by it.
- **Consistent snapshots.** Data for a hash never changes, so queries never go
  stale on their own and nothing refetches on focus or reconnect. A user keeps
  the same snapshot while someone pushes. "Check for newer revisions"
  refetches the branch list explicitly, and a reload starts over.
- **History pages.** Each page is fetched by hash. "Older" follows the API's
  `nextCursor`, which goes into the URL, so a page of history is itself a
  stable address.
- **Invalid addresses.** A hash, cursor or path that isn't valid is reported
  before any request is made.

## Repository identity

Every API response about one repository carries its Lore repository id. The
client (`src/lib/identity.ts`, `src/lib/api.ts`) records the first id it sees
for each (server, name) pair in the browser tab. It checks every later
response against it: repository lists, details, branch lists, listings,
history, revisions, and the `X-LoreHub-Repository-Id` header on file bytes.

When a response's id differs, the repository was replaced under the same
name. The page then shows "The repository changed while you were browsing"
instead of mixing the new repository's content into what was already shown.
It offers two ways out:

- **Start over with the current repository:** forget the recorded id and drop
  every cached response about that repository.
- **Back to the repository list:** do the same for the whole server.

Responses are also checked to answer the request: the revision, folder,
history anchor and first revision of a page must be the ones asked for.
Malformed responses become an error state rather than a crash.

## States

Every page has loading, empty and error states.

- **Error titles** come from the API's error codes, plus the client's own:
  `network` when the API is unreachable, `invalid_response`, and
  `identity_mismatch`.
- **Recovery links:**
  - "Open it as a file" for `not_a_directory`;
  - "Open it as a folder" for `not_a_file`;
  - "Open the containing folder" for `path_not_found` on a file;
  - "Open the default branch" for an unknown branch.
- **Try again** is offered for transient failures (`busy`, `timeout`,
  `lore_unavailable`, `lore_error`, `network`). Only `busy` (503 with
  `Retry-After: 1`) is retried automatically, at most twice. A `timeout` may
  leave Lore work running, so it is not retried automatically.
- **Empty states:** no servers configured, no repositories, no branches, an
  empty folder, an empty file, and a revision without changed paths.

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
  fetched and identity-checked, with `application/octet-stream`. It is
  revoked when the page unmounts.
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
| `src/main.tsx` | Routes and providers. |
| `src/queries.ts` | TanStack Query hooks and cache policy, the "start over" helpers. |
| `src/lib/api.ts` | The API client: URLs, response shape checks, answer checks, identity checks, error mapping. |
| `src/lib/identity.ts` | `RepositoryIdentities`, `IdentityMismatchError`. |
| `src/lib/text.ts` | UTF-8 or binary decisions, line splitting, invisible-character display, bidi detection. |
| `src/lib/routes.ts` | The app's URLs and the API's path rules. |
| `src/lib/format.ts` | Sizes, times, short hashes. |
| `src/components/` | Layout, repository header and tabs, breadcrumbs, states, file text. |
| `src/pages/` | Home, Files (branch and pinned), Blob, History, Revision. |
| `dev-loopback.ts`, `vite.config.ts` | Loopback enforcement and the dev proxy. |

`src/lib` has no React or DOM dependency, so `node --test` can test it.

## Tests

`npm test` runs `apps/web/test/*.test.ts` with the other suites. They use no
DOM or server.

- **`api.test.ts`:**
  - URL encoding;
  - request options (same origin, no store, no redirects);
  - identity checks across every response type, including blob headers and
    the repository list, and forgetting a repository or a server;
  - responses that answer a different question;
  - malformed responses;
  - API error codes, non-LoreHub error bodies and network failures;
  - cancelled requests;
  - byte-exact file content.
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

`npm run typecheck` checks the app (`apps/web/tsconfig.json`, DOM and JSX) and
the Vite configuration (`tsconfig.node.json`). `npm run web:build` builds it.
There are no component or browser tests in the suite: adding Vitest, Testing
Library or a browser runner is the owner's decision (design, section 8).
Rendering was checked by hand in headless Chrome against the sandbox server
(PR description).

## Known limitations

- **No authentication.** Loopback only.
- **No Markdown.** The README is plain text; Markdown rendering (B-4) is
  deferred.
- **Identity across reloads.** Identity is checked within a browser tab only.
  After a reload, the first response sets the expected id again. A pinned URL
  opened later is read from whichever repository has that name then (by
  hash, so it shows that repository's content for that hash, or
  `revision_not_found`).
- **No syntax highlighting or diffs.** Text files have no highlighting, and
  commit pages list changed paths only (B-3).
- **Large files.** Text files up to the API's 5 MiB limit are rendered whole,
  in one text block.
- **No time zone or author.** Times use the browser's locale and time zone,
  and Lore provides no author ("Author not recorded by Lore").
- **Dev server CSP.** The Vite dev server sends no CSP (its hot reload uses
  inline scripts); the production build served by the API does.
- **Not tested on Linux** (T004) or against an authenticated Lore server
  (T003).
