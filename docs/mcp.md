# Read-only MCP

LoreHub can serve its revision history and stored semantic reports to a person's own AI client
(Claude Code or another MCP client) through the [Model Context Protocol](https://modelcontextprotocol.io).
The client gets six read-only tools. The most important are `search_changes`, a deterministic
search over the stored semantic changes of one revision or many, and `search_text`, a literal
search of the added and removed lines of changed text files (source code) across revisions.

The adapter is optional and **off by default**. It only reads what the web app already shows: the
history the browser API lists, the reports the generator already made
([report-api.md](report-api.md)), and the bounded text diff the revision page shows. It does not
write, start jobs, run commands, parse assets, browse source files, keep a search index or call
any model.

## Contents

- [Enable it](#enable-it)
- [Connect Claude Code](#connect-claude-code)
- [Tools](#tools)
- [Search](#search)
- [Text search](#text-search)
- [Merges imported from Git](#merges-imported-from-git)
- [Merges made in Lore](#merges-made-in-lore)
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

Then run `claude mcp list`: `lorehub` should be connected and show six tools. In development mode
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

All six have `readOnlyHint: true`, accept only the arguments listed (any other argument is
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
`author` (as recorded by Lore), first line of `message`, and `link` (the LoreHub page). A merge
also has `merge`: how many commits it brought in, and whose. The list follows first parents, so
those commits are not on it: see [Merges made in Lore](#merges-made-in-lore) and
[Merges imported from Git](#merges-imported-from-git).

| Argument | |
|---|---|
| `revision` | Start here instead of the branch head. |
| `limit` | 1–100, default 20. |

### `get_revision`

One revision's overview, without the semantic rows themselves: metadata and link, changed files
by kind, the report's state (`available`, or `unavailable` with the reason: missing or unusable), file coverage counts, rows per
handler, the busiest files, and a page of files with each file's change kind, handler, coverage,
row count and limitations. With no report, it still lists the changed paths. For a merge, `merge`
lists the merged commits, and says when the merge left the files as they were
([below](#merges-made-in-lore)). In one imported from Git, each file also has an `origin`
([below](#merges-imported-from-git)).

| Argument | |
|---|---|
| `path` | Only files whose path contains this text (case-insensitive). |
| `files_limit` | 0–500, default 50. `0` returns the overview alone: no file list and no cursor. |

### `get_semantic_diff`

The stored semantic rows of a revision, file by file in report order. Each row has `op`, `kind`,
`object` (section labels, outermost first), `ids` (the exact ids the engine matched on),
`property` (field path joined with `.`), `before`, `after`, `text` (the row as the page shows it)
and, for Unreal graphs, `graph`. Long values are cut and the row says which fields in `cut`; the two
sides of a change are cut around their first difference, and may differ in more places (#73).

| Argument | |
|---|---|
| `path` | Only files whose path or previous path contains this text. |
| `limit` | Rows per page, 1–200, default 50. |

### `get_file_diff`

The evidence for one changed file: its semantic rows, and/or a bounded line diff of its text (the
same diff the revision page shows, in hunks of `+`, `-` and ` ` lines). `semantic.state` says
whether rows are `available`, `incomplete` (partial comparison), `unsupported`, `not_compared` or
`unavailable`. An `unsupported` file says why in `unreadable`, here and wherever a file is listed: a
typed code for each version that could not be read, such as `unity_binary` or `godot_3` (#77,
[report-api.md](report-api.md#why-a-file-was-not-compared)).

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

### `search_text`

See [Text search](#text-search).

### Errors

A refused call is a tool result with `isError: true`. Arguments that don't fit a tool's schema
(an unknown argument, a value out of range, a malformed revision) are refused by the MCP layer with
a validation message, before anything is read. Every other refusal is JSON,
`{ "error": { "code": "...", "message": "..." } }`, with a code from the browser API
([browser-api.md](browser-api.md)) or one of:

| Code | Meaning |
|---|---|
| `bad_request` | Arguments that conflict (for example `revision` with a range, or a `from_revision` newer than `to_revision`), or a cursor that is refused. |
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

Filters combine with AND; at least one is required. `path` and `engine` select files; the other
filters are tested on each row of a selected file.

| Argument | Matches |
|---|---|
| `query` | Case-insensitive substring of a row's text, operation, kind, object labels and ids, property path, before/after values or graph name, **or** of the row's file path (see below). |
| `path` | Case-insensitive substring of the file's path or previous path. |
| `object` | Case-insensitive substring of an object, node, component, actor, section or graph name or id. A renamed object matches by either name, and a link, or an Unreal input that was linked or unlinked, by each node its row names. |
| `property` | Case-insensitive substring of the property path (fields joined with `.`). A list position can be written `items[2]`, as rows show it, or `items.[2]`. |
| `operation` | Exact operation: `added`, `removed`, `changed`, `renamed`, `rewired`, … |
| `kind` | Exact change kind: `property`, `node`, `connection`, `variable`, `setting`, … |
| `engine` | `unity`, `godot` or `unreal`: only files of that engine's handlers. A file that wasn't compared (an added one, for example) belongs to the engine whose handler takes its path. |

How matches are counted:

- Only `path` and/or `engine`: each selected file is one `file` match, with its coverage and row count.
- `query` with no `object`, `property`, `operation` or `kind`: a file whose path contains the
  query is one `path` match (its rows aren't listed: every one of them would match); in other files,
  each row containing the query is a match.
- With `object`, `property`, `operation` or `kind`: only rows match, and each must pass all of
  them. A `query` is then satisfied by the row's fields or by its file's path. For example,
  `query: "player.tscn", property: "size"` finds the size rows of `Player.tscn`, and nothing when
  no row of it has a size property.

**Rows the evidence can't decide.** A row is *undetermined* when a filter needs a field the row's
evidence doesn't have or has only shortened, or could match something the row doesn't list:

- `no_record`: the report has no structured record for the row (its text is all there is), so
  `property` can't be tested, nor `operation` or `kind` without the event fields an Unreal row
  carries; `object` and `query` can match what the row shows, but not rule out the rest;
- `cut`: the field the filter looks at (property path, any name of the object, a value or the row
  text for `query`) was shortened, and the text may be in the part left out;
- `not_itemized`: the row stands for more than it lists. A node, object, component, variable, graph
  or animation curve that was added or removed is **one row, without its properties**, so
  `property: "volume_db"` can't be answered from the row of a new sound node. The same goes for a
  row that only counts what a display limit left out ("50 of 60 listed"), and for a value with
  parts of its own (a dictionary, or an Unreal struct written as text, `(Name="A",X=1)`) whose text
  contains the property.

An undetermined row is neither a match nor a non-match. It is counted in `rowsUndetermined` and
reported on its file in `partlySearched`, and a search with no matches over such rows answers
`no_matches_partial`. A filter that the row definitely fails (for example `operation: "removed"`
on a row whose operation is `changed`, or another `object` than the added node) decides it whatever
the other filters can't. For the properties of an added or removed object in a text scene or prefab,
use `search_text`, or `get_file_diff` with `representation: "text"`.

**Files without rows.** A selected file that was added, removed, unsupported, too large or failed has
no rows to test, so it makes the answer partial too, unless the filters rule it out: a file added as
a whole holds nothing that was removed, and one that was only moved holds no change at all.

### Range

| Arguments | Searches |
|---|---|
| `revision` | That one revision. Not combined with the others. |
| `to_revision` | The newest revision of the range. Default: the head of `branch`. |
| `from_revision` | The oldest revision of the range, included (by hash or number). It must not be newer than `to_revision` (`bad_request`), and a hash must exist (`revision_not_found`). |
| `last_revisions` | Revisions counting back from `to_revision`, 1–1000. Default 20 when `from_revision` isn't given. With `from_revision`, the range ends at whichever comes first. |

The history is pinned when the first call starts: revisions pushed later never shift the pages.
It follows first parents: a merge is searched as one change against its first parent, and the
commits it brought in are not revisions of the range ([below](#merges-made-in-lore)).

When the range ends (the last page), `rangeEnded` says how and `rangeComplete` whether that is
what was asked:

| `rangeEnded` | `rangeComplete` | Meaning |
|---|---|---|
| `from_revision` | true | `from_revision` was reached and searched. |
| `revision_count` | true | `last_revisions` (or the default 20) revisions were searched. |
| `first_revision` | true | The history's first revision was searched (no `from_revision`). |
| `from_revision_not_reached` | false | The search went past where `from_revision` would be (or reached the first revision) without meeting it: it isn't on this branch's history. |
| `range_limit` | false | The range limit (`searchRangeRevisions`, 1000) ended the search before `from_revision`, or before the requested `last_revisions`. |

Both are `null` while `next_cursor` is present. A search with no matches over a range that didn't
end as asked answers `no_matches_partial`.

### Answer

```jsonc
{
  "outcome": "matches",            // see below
  "revisions": [                    // newest first; only revisions with matches
    { "revision": "…", "number": 42, "base": "…", "timestamp": "…", "author": "…", "message": "…", "link": "https://…",
      "files": [ { "entry": 3, "path": "…", "change": "modified", "handler": "godot-diff", "coverage": "complete", "rows": 18,
                   "match": "rows",                // or "file" / "path" (see Filters)
                   "rows_matched": [ { "row": 7, "op": "changed", "kind": "property", "object": "…", "property": "…", "before": "…", "after": "…" } ] } ] }
  ],
  "matchesReturned": 1,
  "coverage": { … },
  "stopped": null,                 // or match_limit, answer_size, revision_limit, row_limit, report_bytes, busy
  "rangeEnded": "revision_count",  // how the range ended, on its last page (see Range)
  "rangeComplete": true,           // whether it ended as asked
  "moreHistory": true,             // whether the history has revisions older than the ones searched
  "next_cursor": null              // present while the range isn't finished
}
```

`outcome` is one of:

| `outcome` | Meaning |
|---|---|
| `matches` | At least one match is in this answer. |
| `no_matches_complete` | Nothing matched, and nothing that could hold a match was left out: every row was decided, every selected file was compared or ruled out, and the range ended as asked. |
| `no_matches_partial` | Nothing matched, but some evidence was partial, unsupported, missing, limited or undetermined (see `coverage`), or the range didn't end as asked (see `rangeEnded`). This is **not** proof that nothing changed. |
| `no_matches_stopped` | Nothing matched so far; a limit stopped the call. Continue with `next_cursor`. |
| `evidence_unavailable` | No report could be searched (all missing or invalid). |

The answer never claims a total match count: `matchesReturned`, `outcome` and `coverage` speak for
this call only, and a search over a range is finished only when `next_cursor` is absent. A search
that took several calls found nothing for certain only if each of them says so.

`moreHistory` is true when the history goes on below the revisions searched: inside the range
(continue with `next_cursor`) or beyond it (ask for a larger `last_revisions`, or an older
`to_revision`). It is false once the history's first revision was searched.

`coverage` counts what this call examined (a file continued from the previous call is counted, and
its gaps listed, again): `revisionsExamined`, `reportsSearched`,
`reportsMissing`, `reportsInvalid`, `reportsIncomplete`, `filesSearched`, `filesPartial`,
`filesWithoutSemanticRows` (by reason: `not_compared`, `unsupported`, `limited`, `error`,
`partial_empty`), `rowsExamined`, `rowsWithoutRecords`, `rowsUndetermined` (see Filters), `rowsNotSearched` (rows the projection
left out), `changesNotStored` (changes the handler found but didn't store), and two lists:

- `unsearched`: revisions whose report is missing or invalid (`{revision, number, reason}`, up to 20; the rest counted in `unsearchedNotListed`).
- `partlySearched`: revisions with at least one file that wasn't fully searched, with up to 5 such files each (path, coverage, code, rows not searched, changes not stored, and `rowsUndetermined` by reason), or with `changedFilesIncomplete` when some of the revision's changed entries couldn't be classified, so files may be missing from its report. Up to 20 revisions; the rest counted.

### Pagination and cursors

A call stops at the first of: `limit` matches (1–100, default 25), the answer size, or the
per-call revision, row and report-byte limits. Its `next_cursor` resumes exactly where it stopped,
inside a revision and file if need be. If a report was regenerated between calls, that revision
is searched again from its start.

Every page makes progress. The per-call limits are checked between revisions, so each call
searches at least one revision. The first match of an answer is always returned: if it alone is
larger than the answer budget (a very long path, for example), it is returned in a compact form
(paths and texts cut to 120 characters and marked in `cut`; rows marked `compact`, without
`ids`), and the cursor moves past it. `get_semantic_diff`, with the shortened path (without its
final `…`) as its `path` filter, returns the full rows and path.

Cursors are signed by the API process (HMAC-SHA256) and bound to the tool, server, repository id
and all other arguments. A cursor is refused (`bad_request`) if any argument changes, if it was
edited, if the repository was replaced by another with the same name, or after the API restarts.
Access is checked again on every page: a revoked grant stops the next page.

## Text search

`search_text` (owner walkthrough W4) finds a literal text in the **added and/or removed lines** of
changed text files, across one revision or many: "when was `using UnityEditor;` added to a runtime
script, and when was it removed?" It answers with text evidence (`evidence: "text"`), kept apart
from `search_changes`' semantic rows.

| Argument | Meaning |
|---|---|
| `query` | Required. A literal substring, 1–200 characters; no patterns. |
| `match_case` | `true` to match case exactly. Default `false`. |
| `direction` | `added`, `removed` or `both` (default). |
| `path` | Only files whose path or previous path contains this text (case-insensitive). Give it whenever you can: every selected file is read from the server. |
| `context` | Lines of context around each match, 0–3 (default 1). |
| `revision`, `to_revision`, `from_revision`, `last_revisions`, `branch` | The same [range](#range) as `search_changes`. |
| `limit` | Matches per answer, 1–100, default 25. |

How it works, per revision, newest first: the revision's changed paths come from Lore (the same
call as the revision page), files whose content changed are taken in path order, both sides of
each are read through the browser API's bounded blob read, one file at a time, and compared with
the revision page's own line diff (`apps/web/src/lib/textdiff.ts`). An added file is all added
lines, a removed file all removed lines. Nothing is indexed, cached or parsed.

The answer lists revisions (as `search_changes` does: number, base, time, recorded author, message
and link, plus `merge` for a merge), their matching files (path, previous path,
change kind, and `origin` in an imported Git merge) and the matches: `direction`, `line` (in the new version for
an added line, the old one for a removed line), `text` (up to 500 characters; `cutChars` counts the
rest), and `before`/`after` context lines.

**Coverage.** A file that is not searched, or not whole, is counted in
`coverage.filesNotSearched` by why, and listed (first 5 per revision) in `partlySearched`:

| Reason | |
|---|---|
| `binary_type` | A known binary extension (images, audio, Unreal packages, …): not read. |
| `binary_content` | Not UTF-8 text, or contains a NUL byte. |
| `too_large` | Over the blob read limit (5 MiB) or the diff's size limits (2 MiB or 50,000 lines per side). |
| `too_complex` | Over the diff's line, edit or time limits (for example more than 2,000 changed lines in a modified file). |
| `unreadable` | Lore did not give one of the sides. |
| `lines_cut` | Lines over 20,000 characters were searched only in their first 20,000. |

A revision whose changed paths couldn't be read is listed in `unsearched`. Unchanged moves and
copies have no changed lines and are skipped.

**Pages and outcome.** `coverage` counts this call only. A file that a match or answer-size limit
splits between calls is counted (selected, searched or not) by the call that finishes it. `search`
adds up the whole search so far, the earlier calls of the cursor included: `matches`, `gaps` (files
and revisions not searched whole) and `complete` (the whole range searched whole; `null` until the
range ends). `outcome` is:

| Outcome | Meaning |
|---|---|
| `matches` | This call returned matches. |
| `no_matches_stopped` | None in this call, which a limit stopped: continue with `next_cursor`. |
| `no_more_matches` | The range ended with no match in this call, but earlier calls of this search found some. |
| `no_matches_complete` | The range ended as asked and nothing matched, with every selected file of every revision searched whole, in this call and every earlier one. |
| `no_matches_partial` | Nothing matched, but some file or revision, in this call or an earlier one, was not searched whole, or the range didn't end as asked. **Not** proof the text was never there. |

**Limits per call**: `searchRevisionsPerCall` revisions, `textSearchFilesPerCall` files diffed,
`textSearchBytesPerCall` bytes read, `textSearchMsPerCall` milliseconds, `limit` matches and
`answerBytes`. The file and byte limits are checked between files, so a file is never split by
them; the time limit between files and before each history page and revision, once the call has
diffed a file or finished a revision, so revisions whose files are all filtered out count against
it too, and every call moves forward. A read already under way finishes first, so a call can run
past the limit by one read. `stopped` says which limit ended the call (`match_limit`,
`answer_size`, `revision_limit`, `file_limit`, `read_bytes`, `time_limit` or `busy`); the cursor
continues at the exact revision, file and diff line, and carries the earlier calls' matches and
gaps. Each file
is read from Lore, so the first call over a history the API hasn't read yet is the slowest: on the
Unity replay, 50 revisions with 136 selected files (0.2 MiB) took about 60 s on a cold API before
this budget existed, and the following 10 revisions (35 files) 4 s.

## Merges imported from Git

The [Git importer](git-import.md#merges) flattens a Git merge into **one revision** against its
first parent, recorded under the name of **whoever made the merge**. Its changes usually come from
the merged branch's commits, by other people. Owner walkthrough W1 found that an agent attributed a
teammate's build fix to the merger this way. So for an imported merge the answers keep the merger
apart from the merged commits' authors, and say what Git shows about each file. That is about whole
file versions: a commit that produced a version did not necessarily write each of its lines (trace
a line with `search_text`).


- `list_revisions`, `search_changes` and `search_text` revisions have `merge`: `mergedCommits` (a
  count) and `authorsOfMergedCommits` (names and commit counts), with a `note` that making the merge
  does not show its author wrote its changes. `authorsKnownFor` appears when only the first merged
  commits were recorded.
- `get_revision` has `merge` with the merged commits (Git id, author, time, subject, `mergeOnBranch`
  for a merge on the merged branch; first 50, the rest counted), and every file an `origin`:
  - `merged_branch`: the merge kept the merged branch's version. `fileVersion.producedBy` is the
    merged commit that produced that exact version (Git id and author) when exactly one did and
    every merged commit is recorded; otherwise it is `null`, and `fileVersion.note` says why
    (several merged commits produced it, as when a version is reintroduced; no merged commit
    changed the file, so the merge kept the branch's older version over the first parent's; or
    not every merged commit is recorded). `changedOnBranchBy` lists the merged commits that changed
    the file (the last 10; `changedOnBranchByNotShown` counts the rest).
  - `combined_in_merge`: the merge's version is none of its parents' versions. Git may have
    combined both sides' edits to the file automatically, or the merge resolved a conflict or edited
    it: the record does not tell these apart, nor who wrote the result, so no author is given, and
    the merger is not one. `changedOnBranchBy` as above.
  - `not_recorded`: no record for this file.
- `get_file_diff` and `search_text` give the same `origin` for their file.
- **Older imports** recorded only the merge's Git parents. Their merges answer
  `mergedCommits: "not_recorded"`, with a note that `author` made the merge and who wrote the
  merged changes is unknown. Nothing is inferred, and nothing is reimported.

The names are what Git recorded, written into Lore by the importer: claims, not verified accounts.
The first-parent comparison itself is unchanged: the revision still shows the whole merged change.

## Merges made in Lore

`lore sync` makes a merge when both sides have new commits. It is also **one revision** against its
first parent, under the name of whoever made it, and usually has no message. Its merged commits are
revisions of the repository, but `list_revisions` and the searches' ranges follow first parents and
leave them out: what they changed is found in the merge, under the merger's name (issue #79).

- `list_revisions` has `merge` with `mergedCommits` and `authorsOfMergedCommits`, as above.
- `get_revision` lists the merged commits, highest number first, in `merge.commits`: `revision`, `number`,
  `author`, `timestamp`, the first line of `message`, `link`, and `mergeOnBranch` for a merge among
  them. At most 50; `commitsNotShown` counts the rest. Which of them a file's version came from is
  not worked out: `get_revision` or `get_file_diff` with a commit's hash shows what it changed.
- `search_changes` and `search_text` only say that the revision is a merge
  (`mergedCommits: "not_counted"`).
- LoreHub finds the merged commits by walking the history, within limits
  ([browser-api.md](browser-api.md#merges)). When it stopped at a limit, the count is
  `mergedCommitsAtLeast` instead of `mergedCommits`. When it found none before that, or Lore did not
  answer, `mergedCommits` is `"not_counted"`, and `note` says that who wrote the changes is unknown.

For a merge of either kind, `get_revision` has `leftFilesAsTheyWere: true` when the merge's files are
proven to be the same as its first parent's: what the merged commits changed was there already or was
not kept. Without it nothing is claimed; `changes` says what the merge changed.

## Recommended workflow

The server sends this to the client as its instructions:

1. `list_revisions` to find revisions.
2. `get_revision` for one revision's scope and coverage.
3. `search_changes` to narrow semantic evidence, or `search_text` to find a literal text in the
   changed lines of source files, within one revision or across many, instead of fetching whole
   reports or diffs.
4. `get_semantic_diff` or `get_file_diff` for the specific files.
5. Cite each finding with the revision's `link`, so a person can check it on the page.

The instructions also tell the client to read `merge` and each file's `origin` before saying who
changed something, to look up a merge's commits with `get_revision`, and to say "unknown" for a merge
whose commits were not recorded or could not be counted.

Example questions:

- "What changed in the latest revision of `game`? Which files had the most changes, and were any
  only partly compared?"
- "When did the Player's collision shape size last change? Give the old and new values and the
  revision link."
- "Which revisions in the last 100 touched `scenes/main.tscn`?"
- "In revision 812, did any Blueprint graph get rewired? Only search Unreal files."
- "Find every change to `MaxWalkSpeed` since revision 700."
- "When was `using UnityEditor;` added to a script under `Assets/Scripts`, and was it removed later?
  Who wrote each change?"

## Limits

The defaults are the maximum; `mcp.limits` can lower each one.

| Limit | Default | What it bounds |
|---|---|---|
| `searchRevisionsPerCall` | 50 | Revisions one search call examines. |
| `searchRangeRevisions` | 1000 | The largest range one search may cover, over all its calls. |
| `searchRowsPerCall` | 200000 | Rows one search call examines (checked between revisions). |
| `searchReportBytesPerCall` | 268435456 (256 MiB) | Bytes of projected reports one search call reads (checked between revisions). |
| `textSearchFilesPerCall` | 200 | Changed files one `search_text` call diffs (checked between files). |
| `textSearchBytesPerCall` | 67108864 (64 MiB) | Bytes of file content one `search_text` call reads (checked between files). |
| `textSearchMsPerCall` | 20000 (20 s) | Time one `search_text` call spends reading and diffing before it stops with a cursor (checked between files and before each history page and revision, once the call has moved forward). |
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
  model. The only Lore reads are history, revision details and the two sides of changed text files
  (one file for `get_file_diff`, the selected files of each revision in range for `search_text`),
  all bounded.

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
authors (including the authors and subjects of merged commits), paths, object names, values
and matching source lines from the repositories the person can read are then
processed outside the installation, under that provider's terms. Enable the adapter only where that
is acceptable for the projects concerned, and only connect clients the person is allowed to use
with that content.

## Scope and limitations

- Evidence is what the reports store. A revision without a report, a partial comparison, an
  unsupported asset or a handler's own limits show up in `coverage`; the search can't see inside
  them. An agent must not read "no matches" over partial evidence as "no change".
- An added or removed object's properties are not stored, so a `property` search over such rows is
  often `no_matches_partial`: that is the honest answer, and `search_text` settles it for text files.
- Searching reads reports, so it is as fast as the report cache. On a real three-engine history
  (about 50–60 revisions per engine), one search call over 50 revisions took about 0.2–0.7 s from
  a cold start and well under 0.2 s warm; answers were 95–99.9% smaller than the full reports they
  searched.
- No file contents or source browsing (`get_file`), no summaries. `search_text` searches what
  changed (added and removed lines), not whole files, and only within its range and limits: it is
  not an index. Each call reads files from the server, so a wide range without a `path` filter is
  slow on a large repository.
- Attribution in an imported Git merge is only as good as the import's record: older imports have
  none (`not_recorded`), and a record lists at most 150 merged commits and the files that fit in
  48 KiB. For a merge made in Lore, no file has an `origin`.
- Revision numbers are found by walking back from a branch head, at most `numberWalk` revisions;
  older revisions need their hash.
- Cursors don't survive an API restart: start the search again.
- Unverified: the Cloudflare token header for remote clients (above).
