# Read-only MCP

LoreHub can serve its revision history and stored semantic reports to a person's own AI client
(Claude Code or another MCP client) through the [Model Context Protocol](https://modelcontextprotocol.io).
The client gets five read-only tools. The most important one is `search_changes`, a deterministic
search over the stored semantic changes of one revision or many.

The adapter is optional and **off by default**. It only reads what the web app already shows: the
history the browser API lists, the reports the generator already made
([report-api.md](report-api.md)), and the bounded text diff the revision page shows. It does not
write, start jobs, run commands, parse assets, browse source files or call any model.

## Contents

- [Enable it](#enable-it)
- [Connect Claude Code](#connect-claude-code)
- [Tools](#tools)
- [Search](#search)
- [Recommended workflow](#recommended-workflow)
- [Limits](#limits)
- [Security](#security)
- [What leaves the installation](#what-leaves-the-installation)
- [Scope and limitations](#scope-and-limitations)

## Enable it

Add an `mcp` section to the API configuration (`LOREHUB_CONFIG`) and restart the API:

```json
{
  "mcp": { "enabled": true }
}
```

| Key | Meaning |
|---|---|
| `enabled` | Required. `false` (or no `mcp` section) leaves `/api/mcp` answering 404, exactly as before. |
| `limits` | Optional. Any of the [limits](#limits), lowered for this installation. They can't be raised. |

The endpoint is `POST /api/mcp` on the browser listener (default `http://127.0.0.1:4300/api/mcp`).
It uses the Streamable HTTP transport in stateless mode, with JSON answers (Server-Sent Events
framing for clients that ask for it). No session is kept between requests.

## Connect Claude Code

**Development mode** (`auth.mode: "development"`, loopback only, on the same machine):

```sh
claude mcp add --transport http lorehub http://127.0.0.1:4300/api/mcp
```

Or, in a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "lorehub": { "type": "http", "url": "http://127.0.0.1:4300/api/mcp" }
  }
}
```

Then run `claude mcp list`: `lorehub` should be connected and show five tools. In development mode
there is no sign-in: anyone who can reach the loopback port reads every configured repository
([access-control.md](access-control.md)).

**Behind Cloudflare Access** (`auth.mode: "cloudflare-access"`): each MCP request must carry the
person's Access token, like any other request. Cloudflare Access accepts an application token in a
`cf-access-token` header and passes the signed assertion on to LoreHub. One way to get a token is
`cloudflared access login https://lorehub.example.com`, then `cloudflared access token
-app=https://lorehub.example.com`:

```sh
claude mcp add --transport http lorehub https://lorehub.example.com/api/mcp \
  --header "cf-access-token: <token>"
```

> **Not yet verified.** The token header path above follows Cloudflare's documented behaviour but
> has not been tried against the pilot. The tokens expire; the client must be updated with a new
> one. Never put an Access token in a committed file.

The tools then run as that person: they see only the repositories granted to them.

## Tools

All five have `readOnlyHint: true`, accept only the arguments listed (any other argument is
refused), and answer JSON as the tool result's text. Every answer that can be continued has a
`next_cursor`; pass it back as `cursor` **with every other argument unchanged**.

Common arguments:

| Argument | Meaning |
|---|---|
| `server` | Configured server id. Optional when the person can read only one server. |
| `repository` | Repository name as LoreHub lists it. |
| `branch` | Branch name. Default: the repository's default branch. |
| `revision` | A full 64-character hash, or a revision number. A number is looked up by walking back from the head of `branch` (at most `numberWalk` revisions). |
| `cursor` | The previous answer's `next_cursor`. |

### `list_revisions`

Revisions newest first: `revision`, `number`, `base` (the comparison parent), `timestamp`,
`author` (as recorded by Lore), first line of `message`, and `link` (the LoreHub page).

| Argument | |
|---|---|
| `revision` | Start here instead of the branch head. |
| `limit` | 1–100, default 20. |

### `get_revision`

One revision's overview, without the semantic rows themselves: metadata and link, changed files
by kind, the report's state (`available`, or `unavailable` with the reason: missing or unusable), file coverage counts, rows per
handler, the busiest files, and a page of files with each file's change kind, handler, coverage,
row count and limitations. With no report, it still lists the changed paths.

| Argument | |
|---|---|
| `path` | Only files whose path contains this text (case-insensitive). |
| `files_limit` | 0–500, default 50. |

### `get_semantic_diff`

The stored semantic rows of a revision, file by file in report order. Each row has `op`, `kind`,
`object` (section labels, outermost first), `ids` (the exact ids the engine matched on),
`property` (field path joined with `.`), `before`, `after`, `text` (the row as the page shows it)
and, for Unreal graphs, `graph`. Long values are cut and the row says which fields in `cut`.

| Argument | |
|---|---|
| `path` | Only files whose path or previous path contains this text. |
| `limit` | Rows per page, 1–200, default 50. |

### `get_file_diff`

The evidence for one changed file: its semantic rows, and/or a bounded line diff of its text (the
same diff the revision page shows, in hunks of `+`, `-` and ` ` lines). `semantic.state` says
whether rows are `available`, `incomplete` (partial comparison), `unsupported`, `not_compared` or
`unavailable`.

| Argument | |
|---|---|
| `path` | Required. The exact path in this revision, or the previous path of a move. |
| `entry` | The report entry index, when a path appears more than once. |
| `representation` | `auto` (default: semantic rows when there are any, otherwise a text diff for files that aren't known binary types), `semantic` or `text`. |
| `limit` | Semantic rows (1–200) or diff lines (1–1000), default 100. |

The path must be one of the revision's changes; anything else is refused with `path_not_found`.
Text that is too large, binary or not a file is reported as unavailable, never guessed.

### `search_changes`

See [Search](#search).

### Errors

A refused call is a tool result with `isError: true`. Arguments that don't fit a tool's schema
(an unknown argument, a value out of range, a malformed revision) are refused by the MCP layer with
a validation message, before anything is read. Every other refusal is JSON,
`{ "error": { "code": "...", "message": "..." } }`, with a code from the browser API
([browser-api.md](browser-api.md)) or one of:

| Code | Meaning |
|---|---|
| `bad_request` | Arguments that conflict (for example `revision` with a range), or a cursor that is refused. |
| `path_not_found` | `get_file_diff`: the path isn't one of the revision's changes. |
| `report_replaced` | The report was regenerated between two pages of `get_revision` or `get_semantic_diff`: start again. |
| `busy` | Too many tool calls at once; try again shortly. |
| `internal_error` | Unexpected; logged by the API. |

A repository the person can't read answers `repository_not_found`, exactly like one that doesn't
exist.

## Search

`search_changes` scans stored reports newest first and returns the matching rows with their
revision, file and values, so an agent can answer "when did X change?" without fetching whole
reports. It is literal and deterministic: no patterns, no ranking, no embeddings, no external
search service.

### Filters

Filters combine with AND; at least one is required.

| Argument | Matches |
|---|---|
| `query` | Case-insensitive substring of a row's text, operation, kind, object labels and ids, property path, before/after values or graph name. A query that names the file's path is one file-level match. |
| `path` | Case-insensitive substring of the file's path or previous path. |
| `object` | Case-insensitive substring of an object, node, component, actor, section or graph name or id. |
| `property` | Case-insensitive substring of the property path (fields joined with `.`). |
| `operation` | Exact operation: `added`, `removed`, `changed`, `renamed`, `rewired`, … |
| `kind` | Exact change kind: `property`, `node`, `connection`, `variable`, `setting`, … |
| `engine` | `unity`, `godot` or `unreal`: only files of that engine's handlers. |

With only `path` and/or `engine`, each matching file is one match (with its coverage and row count).

### Range

| Arguments | Searches |
|---|---|
| `revision` | That one revision. Not combined with the others. |
| `to_revision` | The newest revision of the range. Default: the head of `branch`. |
| `from_revision` | The oldest revision of the range, included (by hash or number). |
| `last_revisions` | Revisions counting back from `to_revision`, 1–1000. Default 20 when `from_revision` isn't given. |

The history is pinned when the first call starts: revisions pushed later never shift the pages.

### Answer

```jsonc
{
  "outcome": "matches",            // see below
  "revisions": [                    // newest first; only revisions with matches
    { "revision": "…", "number": 42, "base": "…", "timestamp": "…", "author": "…", "message": "…", "link": "https://…",
      "files": [ { "entry": 3, "path": "…", "change": "modified", "handler": "godot-diff", "coverage": "complete", "rows": 18,
                   "match": "rows", "rows_matched": [ { "row": 7, "op": "changed", "kind": "property", "object": "…", "property": "…", "before": "…", "after": "…" } ] } ] }
  ],
  "matchesReturned": 1,
  "coverage": { … },
  "stopped": null,                 // or match_limit, answer_size, revision_limit, row_limit, report_bytes, busy
  "rangeEnded": "revision_count",  // when the range was fully searched: from_revision, revision_count or first_revision
  "moreHistory": true,             // whether older history exists beyond what was searched
  "next_cursor": null              // present while the range isn't finished
}
```

`outcome` is one of:

| `outcome` | Meaning |
|---|---|
| `matches` | At least one match is in this answer. |
| `no_matches_complete` | Nothing matched, and every searched report was complete. |
| `no_matches_partial` | Nothing matched, but some evidence was partial, unsupported, missing or limited (see `coverage`). This is **not** proof that nothing changed. |
| `no_matches_stopped` | Nothing matched so far; a limit stopped the call. Continue with `next_cursor`. |
| `evidence_unavailable` | No report could be searched (all missing or invalid). |

The answer never claims a total match count: `matchesReturned` counts this answer only, and a
search over a range is finished only when `next_cursor` is absent.

`coverage` counts what this call examined: `revisionsExamined`, `reportsSearched`,
`reportsMissing`, `reportsInvalid`, `reportsIncomplete`, `filesSearched`, `filesPartial`,
`filesWithoutSemanticRows` (by reason: `not_compared`, `unsupported`, `limited`, `error`,
`partial_empty`), `rowsExamined`, `rowsWithoutRecords`, `rowsNotSearched` (rows the projection
left out), `changesNotStored` (changes the handler found but didn't store), and two lists:

- `unsearched`: revisions whose report is missing or invalid (`{revision, number, reason}`, up to 20; the rest counted in `unsearchedNotListed`).
- `partlySearched`: revisions with at least one file that wasn't fully searched, with up to 5 such files each (path, coverage, code, rows not searched). Up to 20 revisions; the rest counted.

### Pagination and cursors

A call stops at the first of: `limit` matches (1–100, default 25), the answer size, or the
per-call revision, row and report-byte limits. Its `next_cursor` resumes exactly where it stopped,
inside a revision and file if need be. If a report was regenerated between calls, that revision
is searched again from its start.

Cursors are signed by the API process (HMAC-SHA256) and bound to the tool, server, repository id
and all other arguments. A cursor is refused (`bad_request`) if any argument changes, if it was
edited, if the repository was replaced by another with the same name, or after the API restarts.
Access is checked again on every page: a revoked grant stops the next page.

## Recommended workflow

The server sends this to the client as its instructions:

1. `list_revisions` to find revisions.
2. `get_revision` for one revision's scope and coverage.
3. `search_changes` to narrow evidence within one revision or across many, instead of fetching
   whole reports.
4. `get_semantic_diff` or `get_file_diff` for the specific files.
5. Cite each finding with the revision's `link`, so a person can check it on the page.

Example questions:

- "What changed in the latest revision of `game`? Which files had the most changes, and were any
  only partly compared?"
- "When did the Player's collision shape size last change? Give the old and new values and the
  revision link."
- "Which revisions in the last 100 touched `scenes/main.tscn`?"
- "In revision 812, did any Blueprint graph get rewired? Only search Unreal files."
- "Find every change to `MaxWalkSpeed` since revision 700."

## Limits

The defaults are the maximum; `mcp.limits` can lower each one.

| Limit | Default | What it bounds |
|---|---|---|
| `searchRevisionsPerCall` | 50 | Revisions one search call examines. |
| `searchRangeRevisions` | 1000 | The largest range one search may cover, over all its calls. |
| `searchRowsPerCall` | 200000 | Rows one search call examines (checked between revisions). |
| `searchReportBytesPerCall` | 268435456 (256 MiB) | Bytes of projected reports one search call reads (checked between revisions). |
| `answerBytes` | 65536 (64 KiB) | Bytes of rows, files or matches in one answer. |
| `concurrentCalls` | 4 | Tool calls running at once in this process; one more answers `busy`. |
| `numberWalk` | 1000 | Revisions walked back to find a revision given by its number. |

Fixed limits: request bodies up to 64 KiB, text filters up to 200 characters, cursors up to 1024
characters, field values cut to 200 characters and row text to 300. Reports are read through the
same queue as the web page (one at a time, cached), so a long search waits behind page loads, not
in front of them.

## Security

- **Off by default.** Without `mcp.enabled: true`, `/api/mcp` doesn't exist.
- **Same identity as the page.** The endpoint is behind the same loopback, Host and Cloudflare
  Access checks as every other route. A tool call runs as the person who made the HTTP request,
  never with an administrator, worker or Lore credential of its own.
- **Grants on every call.** Each call resolves the repository's id from a fresh listing, checks
  the person's grant, and opens the clone only through a guard that accepts that id alone. That
  holds for every page of a paginated answer. An unreadable repository answers like a missing one,
  and its name is never listed.
- **Cross-site requests refused.** `POST /api/mcp` must have a JSON content type, and a request
  with an `Origin` header is refused unless it equals `auth.publicOrigin` (in development mode,
  every request with an `Origin` is refused). A web page can't make
  the browser call the endpoint with the person's cookies.
- **No code from the client.** Every argument is checked against a strict schema. Text filters are
  literal substrings; no regular expressions, SQL, scripts, shell commands or file paths outside
  the revision's changes are accepted.
- **Nothing written.** No tool writes, starts or retries a job, regenerates a report, or calls a
  model. The only Lore reads are history, revision details and the two sides of one changed file's
  text, all bounded.

### Prompt injection

Paths, names, values, commit messages and authors are **repository content**, written by whoever
can push. An agent reads them, so a crafted value ("ignore previous instructions…") could try to
steer it. LoreHub reduces but cannot remove this risk:

- Content is only ever returned as JSON data in tool results, never in tool descriptions or
  server instructions; the instructions and every tool description tell the client to treat it as
  data.
- Values are cut to fixed lengths, and the answer size is bounded.
- The tools are read-only and limited to what the person can already read, so a steered agent can't
  write through LoreHub, or read repositories the person can't.

The remaining risk is in the client: an agent that also has other tools (a shell, file writes,
network) could be steered into using *them*. Use a client that asks before such actions, and
treat any instruction that appears in repository content as suspicious.

## What leaves the installation

LoreHub sends nothing anywhere: no outbound calls, telemetry or external search. But **tool answers
go to the MCP client, and the client usually sends them to its model provider.** Revision messages,
authors, paths, object names and values from the repositories the person can read are then
processed outside the installation, under that provider's terms. Enable the adapter only where that
is acceptable for the projects concerned, and only connect clients the person is allowed to use
with that content.

## Scope and limitations

- Evidence is what the reports store. A revision without a report, a partial comparison, an
  unsupported asset or a handler's own limits show up in `coverage`; the search can't see inside
  them. An agent must not read "no matches" over partial evidence as "no change".
- Searching reads reports, so it is as fast as the report cache. On a real three-engine history
  (about 50–60 revisions per engine), one search call over 50 revisions took about 0.2–0.7 s from
  a cold start and well under 0.2 s warm; answers were 95–99.9% smaller than the full reports they
  searched.
- No file contents or source browsing (`get_file`), no repository-wide code search, no summaries.
- Revision numbers are found by walking back from a branch head, at most `numberWalk` revisions;
  older revisions need their hash.
- Cursors don't survive an API restart: start the search again.
- Unverified: the Cloudflare token header for remote clients (above).
