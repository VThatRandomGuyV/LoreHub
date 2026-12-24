# Lore integration (spike)

`lorehub-lore report` turns one Lore revision into a JSON commit report: every
changed file, how it changed, and, for files a handler accepts, a structured
diff. Today the only handler is the `.uasset` differ. This page lists the Lore
APIs it uses, what was verified against a real server, the version assumptions
and the limitations.

```
npm run lore -- report --url lore://127.0.0.1:41337/lorehub-test --revision main@2
npm run lore -- report --instance C:/path/to/a/lore/working-tree            # current revision
```

The report goes to stdout. Exit code 0 means status `ok` or `partial`, 1 means
`error` (the revision's changes could not be listed), 2 means a usage error.

With `--store`, the report is generated in a separate worker process, with
processing budgets, and published to a report store instead: see
[report-generator.md](report-generator.md).

## Packages

| Package | Role | Depends on |
|---|---|---|
| `packages/core` | Contracts: `FileChange`, `FileHandler`, `CommitReport`, and `buildCommitReport`, which dispatches each changed file to the first handler that accepts it. Knows no VCS and no file format. | nothing |
| `packages/lore-client` | Reads a Lore revision as `FileChange`s through the official SDK. The only code that knows Lore. | core (types), `@lore-vcs/sdk` |
| `packages/uasset-diff` | The `.uasset` differ, plus `uassetHandler`, its adapter to the `FileHandler` contract. | core (types only, erased at run time) |
| `packages/report-store` | The stored semantic report contract (store layout, trust checks, bounded reads, lock, publication, validation), shared by the generator and the future API. | core |
| `apps/cli` | `lorehub-diff` (unchanged) and `lorehub-lore`, which wires lore-client, core and the uasset handler together (and, with `--store`, report-store). | all four |

The differ does not depend on Lore: `lorehub-diff`, `diffFiles` and
`diffBytes` work with no SDK installed.

## Lore APIs used

All calls go through [`@lore-vcs/sdk`](https://github.com/EpicGames/lore-js),
Epic's JavaScript binding of the Lore C API (`lore-capi/lore.h`), pinned to
exactly **0.16.0** (0.15.0 before; see [lore-0.16.md](lore-0.16.md) and [lore-0.15.md](lore-0.15.md)). Each call is collected with `collectAsync()` and checked
against its `LORE_EVENT_COMPLETE` status. A failure becomes a `LoreCallError`
carrying Lore's error code and message (`packages/lore-client/src/sdk.ts`).

| SDK call (C function) | Arguments used | Events read | Purpose |
|---|---|---|---|
| `repositoryClone` (`lore_repository_clone`) | `repositoryUrl`, `bare: true` | `COMPLETE` | With `--url`: a temporary bare instance in the OS temp folder, removed after the run (best effort: on Windows the removal can race Lore's index write; a folder that is left is named on stderr). A bare clone fetches no file content. |
| `repositoryInfo` (`lore_repository_info`) | none | `REPOSITORY_DATA` | Repository id, name, server URL, default branch. |
| `revisionInfo` (`lore_revision_info`) | `revision`, `delta: false` | `REVISION_INFO` | Resolve the revision specifier to a hash, number and parents. |
| `revisionInfo` | `revision`, `delta: true` | `REVISION_INFO_DELTA` | First revision only: its entries (path, action, file flag). |
| `revisionDiff` (`lore_revision_diff`) | `revisionSource` = first parent, `revisionTarget` = the revision | `REVISION_DIFF_FILE` | Every entry that differs: path, action, file flags for both sides, both content addresses, source path of a move or copy. |
| `fileWrite` (`lore_file_write`) | `address`, `output` | `COMPLETE` | A file's content by content address, written to a temp file and read back. Done only when a handler takes the file. |
| `fileWrite` | `path`, `revision`, `output` | `COMPLETE` | The same for a first revision, whose delta has no addresses. |

Every call passes `repositoryPath` (the instance) and `workingDirectory` (the
same path). Without `workingDirectory`, Lore resolves relative paths against
the calling process's directory.

`scripts/seed-lore-test-repo.ts` also uses `fileStage`, `revisionCommit` and
`branchPush`, only to create the test repository.

**Not used:** the CLI's `--json` flag. It is a hidden flag
(`#[clap(hide = true)]` in `lore-client/src/cli/cli.rs`), and its output is the
serde form of internal event structs. It is not a supported interface.

## How a revision becomes file changes

Lore's `lore_file_action_t` describes what happened to a **path**: `KEEP`,
`ADD`, `DELETE`, `MOVE`, `COPY`. There is no `MODIFY` action, and the
diff event carries no content flag. LoreHub classifies each entry as follows
(`packages/lore-client/src/classify.ts`):

| Lore entry | LoreHub `kind` | `contentChanged` |
|---|---|---|
| `KEEP`, file on both sides | `modified` | old hash ≠ new hash |
| `ADD`, new side a file | `added` | true |
| `DELETE`, old side a file | `removed` | true |
| `MOVE` / `COPY` with a source path, file on both sides | `moved` / `copied` (`previousPath` = Lore's `from_path`) | old hash ≠ new hash |
| A file in a folder listed as `MOVE` (only the letter case of its name changed): `KEEP`, or not listed at all when its content is the same | `moved` (`previousPath` under the folder's `from_path`); the files that are not listed are read from the revision's tree ([lore-sdk-browsing.md](lore-sdk-browsing.md#folder-case)) | old hash ≠ new hash; false when not listed |
| Neither side a file (a directory, or a linked repository whose "addresses" are revisions of another repository) | not a file change: a line in `warnings` | |
| A file replaced by a directory, or the reverse | the file side: `removed` or `added` | true |
| Unknown action, or a move or copy without a source path | not processed: a line in `warnings`, report status `partial` | |

Checked against the source and against a live server:

- Lore's own CLI prints a `KEEP` diff entry as `M` (`FileAction::Keep => "M"`
  in `lore-revision/src/change.rs`): the diff only lists entries that changed.
  On the test server, every file edited in revision 2 came back as `KEEP` with
  a different hash. `revisionInfo` with `delta` independently set
  `flagModify` on exactly those files.
- A content address is `<hash>-<context>` (`Address`'s `Display`/`FromStr` in
  `lore-base/src/types/mod.rs`). The context differs per path, so content
  equality compares the hash only.
- Link pin changes are sent as `KEEP` entries with both file flags 0
  (`lore-revision/src/revision/diff.rs`), so they are never read as files.
- Content read back by address from a bare clone is byte-identical to the
  committed file (live test).

## The commit report

Types are in `packages/core/src/index.ts` (`CommitReport`, schema
`lorehub.commit-report/v1`).

- `source`: `system: "lore"`, the SDK version, the server URL, and whether a
  local instance or a temporary bare clone was used.
- `repository`: id, name, URL, default branch.
- `revision`: hash (`id`), number, `parents` (non-zero only), `base` (the first
  parent, or null for a first revision), and `requested` (the specifier given).
- `files`, sorted by path: `path`, `previousPath`, `kind`, `contentChanged`, the
  `before`/`after` paths with their content ids (Lore content addresses), and
  `processing`:
  - `diffed`: a handler compared the two versions. Its `output` holds a summary
    line per change and the handler's result; for `.uasset` files that is the
    differ's `DiffResult` with typed change events.
  - `skipped`: nothing to compare. The file was added or removed, or its content
    is unchanged (for example, a pure move).
  - `unsupported`: no handler takes this file type, or the handler can't read
    this content (for example, a material asset).
  - `error`: content could not be read, or the handler failed. `reason` says
    which.

  Every outcome except `diffed` also has a `code` (additive in v1; see
  `ProcessingCode` in core): `added`, `removed`, `unchanged`, `no_handler`,
  `handler_unsupported`, `no_content`, `read_failed`, `file_limit`,
  `size_limit`, `size_unknown`, `download_limit`, `handler_threw`, `handler_error`.
  The limit codes appear only when budgets are given (`--store`, the runner;
  `download_limit` is PD-10's per-job download budget, docs/operations.md).
- `status`: `ok`; `partial` (any file with status `error`, a handler result
  that is itself partial, or an entry Lore reported that LoreHub could not
  classify); or `error` (the changes could not be listed: unknown revision or
  repository, server unreachable). An error report has no files and an
  `error` message with Lore's code.
- `warnings`: entries that are not files (directories, linked repositories) and
  other notes, such as "merge revision: changes are listed against the first
  parent".

## Version assumptions

| Component | Version tested | Assumption |
|---|---|---|
| `@lore-vcs/sdk` | 0.16.0 (pinned exactly); 0.15.0 and 0.14.0 before | The arguments and event fields above. Lore is pre-1.0: "APIs and protocols may still evolve before we reach a 1.0 stable release" ([FAQ](https://github.com/EpicGames/lore/blob/main/docs/faq.md)). Upgrade the SDK together with the server and re-run the live tests. |
| Lore server (`loreserver`) | 0.14.0, local demo mode (self-signed certificate, no authentication); 0.14.0+2389 on a Linux LAN host, systemd service with a persistent store (self-signed certificate, no authentication). Stage 3.5: SDK 0.15.0 also tested against local disposable 0.15.0 servers and the 0.14.0 servers above (read-only on the persistent one) | Tested combinations only: SDK 0.16 with 0.15 and 0.16 servers and SDK 0.15 with a 0.16 server ([lore-0.16.md](lore-0.16.md)); SDK 0.15 with 0.14 and 0.15 servers; SDK 0.14 with both in probes ([lore-0.15.md](lore-0.15.md)). The SDK accepted the self-signed certificate on all of them without configuration. |
| Lore C library | the prebuilt `lorelib` shipped in `@lore-vcs/sdk-<platform>` 0.16.0 | Prebuilt for Windows x64, Linux x64/arm64 and macOS arm64 only, per the SDK's optional dependencies. |
| `koffi` (the SDK's FFI layer) | 2.16.2 | Installed with `--ignore-scripts`: its install script is not needed, and its bundled prebuilt binary loads. |
| Node.js | 22.12 | 22.13 or newer since stage 3 (`node:sqlite` in the job store, PD-2); `--experimental-strip-types` needs 22.6. The live tests here were run with 22.12. |

## Limitations

- **Moves are reported only when Lore reports them.** A file moved on disk and
  staged as a deletion plus an addition is listed as `removed` + `added`, as in
  the test repository. LoreHub does not infer a move from equal content hashes.
  In the same test revision, a new Blueprint has exactly the same bytes as the
  old version of another one. A move staged with `lore file stage move` comes
  through as `MOVE` and is listed as `moved` with `previousPath`; this was
  verified live (`lore` CLI 0.14.0+2389). A plain move has `contentChanged:
  false` and is skipped. A move followed by an edit, committed together, has a
  new content hash and is diffed. `lore file stage move <from> <to>` does not
  move the file itself: the file must already be at `<to>` on disk. After it,
  `lore stage <to>` printed "No changes staged" for the edit, but the commit
  still recorded the edited content.
- **Merge revisions** are listed against their first parent only.
- **First revisions** are read through the revision delta, which has no content
  addresses. That doesn't matter today (added files are not diffed), but any
  content read goes by path and revision.
- **Directories and linked repositories** are listed in `warnings`, not
  processed. Changes inside a linked repository are not followed.
- **`--url` makes a fresh temporary bare clone on every run.** That's simple
  and leaves nothing behind, but nothing is cached. For a large repository, run
  against an existing instance with `--instance`.
- **Authentication** is Lore's own: the SDK uses whatever Lore's token store or
  `LORE_IDENTITY_TOKEN` / `LORE_ACCESS_TOKEN` provide. LoreHub adds no
  authentication of its own. Only servers without authentication have been
  tested (a local demo server and a remote LAN server); a server that requires
  login has not.
- **Contents are read whole into memory**, one file at a time, through a temp
  file, with no streaming. Without `--store` there is no size limit; with it,
  files over the size limit are not downloaded (see
  [report-generator.md](report-generator.md)).
- **No retries.** A Lore failure is reported once, with Lore's error code and
  message.
- **Handlers are chosen by path** (`.uasset`/`.umap` today). Everything else is
  `unsupported` with "no handler for this file type".

## Tests

- **Unit tests** (always run): `packages/core/test` (dispatch, statuses, report
  status, no content read unless a handler needs it), `packages/lore-client/test`
  (classification, using entries the live server returned), and the
  `uassetHandler` tests in `packages/uasset-diff/test`.
- **Live tests** (`apps/cli/test/lore.test.ts`) run when `LOREHUB_LORE_URL`
  points at a repository seeded by `scripts/seed-lore-test-repo.ts`:

  ```
  node --experimental-strip-types scripts/seed-lore-test-repo.ts lore://127.0.0.1:41337/lorehub-test C:/path/to/empty/dir
  LOREHUB_LORE_URL=lore://127.0.0.1:41337/lorehub-test npm test
  ```

  The seed script refuses a repository that already has revisions. It commits
  revision 1 (seven files) and revision 2, which has one change of every kind:
  two Unreal assets with readable diffs, a material, a removed file, a file
  moved on disk, an added file, a corrupted asset and an edited text file.
- **Browsing tests** (`packages/lore-client/test/browse-live.test.ts`) use the
  same `LOREHUB_LORE_URL`, plus optional `LOREHUB_LORE_MOVE_URL` and
  `LOREHUB_LORE_SCRATCH_URL` (the latter pushes). See
  `docs/lore-browser-client.md`.

## Sources

[EpicGames/lore](https://github.com/EpicGames/lore) at `bc7f984` (`README.md`,
`docs/faq.md`, `docs/how-to/deploy-local-lore-server.md`,
`docs/reference/lore-cli-commands.md`, `lore-capi/lore.h`,
`lore-revision/src/revision/diff.rs`, `lore-revision/src/change.rs`,
`lore-base/src/types/mod.rs`, `lore-client/src/cli/cli.rs`,
`docs/developing/decisions/00009-lore-library-js-bindings.md`), and
[EpicGames/lore-js](https://github.com/EpicGames/lore-js) at `20b5971` with the
published `@lore-vcs/sdk@0.14.0` type declarations.
