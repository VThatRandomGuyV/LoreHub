# `@lorehub/jobs-sqlite`: the job store on SQLite (stage 3)

Stage 3 of [design/report-processing-pipeline.md](design/report-processing-pipeline.md)
(cited as **§n**): the `JobStore` of [`@lorehub/jobs`](jobs.md) on SQLite through Node's built-in
`node:sqlite` (PD-1, PD-2), with schema, forward-only migrations, WAL with `synchronous=FULL`
(PD-18), and a `VACUUM INTO` backup command. It stores **job metadata only**: jobs, attempts and
their history. Reports stay in the existing file report store.

Nothing in the API, runner or web app opens a job store yet; that is stage 4. Not here: the
runner and admin listeners, the protocol, the publisher thread, the actual recovery of files on
disk (§10.3), upload admission and spool files, page status, discovery and retention.

## Requirements

- **Node 22.13 or newer.** `node:sqlite` is unflagged from 22.13.0 (PD-2); the root
  `package.json` and this package's `engines` say `>=22.13`. The module is still marked
  experimental and prints an `ExperimentalWarning` when loaded (the npm scripts pass
  `--no-warnings`). The latest 22.x patch release is recommended. Tested with 22.13.0 (SQLite
  3.47.2) and 22.23.5 (SQLite 3.54.1), on Windows and Linux.
- `node:sqlite` is loaded lazily with `process.getBuiltinModule`, after a version check: on an
  older Node, opening a store throws `UnsupportedRuntimeError` saying why, instead of failing at
  import. The SQLite library must be 3.37 or newer (STRICT tables); every connection checks it.
- **A local disk** (Q8). SQLite's locking and WAL are not reliable on network file systems.
- No new npm dependency. `@lorehub/jobs` and `@lorehub/builds` (the pure rules of game builds)
  are the only dependencies; the package imports
  `node:crypto`, `node:fs`, `node:path` and `node:sqlite` (types; loaded lazily). A test checks it.

## Use

```ts
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { systemClock } from "@lorehub/jobs";

const store = new SqliteJobStore({ path: "/var/lib/lorehub/jobs.db", clock: systemClock });
// … the JobStore methods of @lorehub/jobs …
store.close();
```

Options: `path` (a file; `":memory:"` only for tests), `clock`, `random` (injectable for
deterministic tests), `busyTimeoutMs` (how long a transaction waits for another connection's
lock; default 5,000 ms). It is set before the connection's first statement, so opening a
store also waits while another process briefly holds the file (opening it, or checkpointing as
it closes); past the timeout, opening fails with SQLite's busy error and changes nothing. A missing file is created, with mode 0600 on POSIX (SQLite gives the
`-wal` and `-shm` files the same mode). The directory must exist.

## How it works

- **One transaction per method**, on one synchronous `DatabaseSync` connection (§10.4 relies on
  the commit returning on the main thread with no await).
  - Writes begin with `BEGIN IMMEDIATE`: the write lock is taken first, then `now` is read once.
    So the times of transactions follow their commit order, also across processes.
  - The jobs the method needs are loaded, then the **pure functions of `@lorehub/jobs`** compute
    every result: `createJob`, `transition` (rule E included), `expireAll`, `claimLoop`,
    `planStartup`, `completePublicationRecovery`, `admitResult`, `observe`. The SQLite store
    implements no lifecycle rule; it only loads and saves.
  - Each result is written: the job row, the attempt records (`attemptRecordsOf`), the history
    rows. Any throw (from the lifecycle, a callback such as `lockExists`, the clock, or SQLite)
    rolls back the whole transaction.
  - Reads (`get`, `getByKey`, `list`, `history`, `attempts`, `admitResult`) run in a read
    transaction (one snapshot), apply rule E to the copy they return and write nothing.
- **Compare-and-set.** Each job update is `… WHERE id = ? AND row_version = ?`. Under
  `BEGIN IMMEDIATE` no other writer can change the row; a changed row would mean something
  bypassed the store, and it aborts the transaction (`ConcurrentUpdateError`) instead of
  overwriting.
- **Re-entrancy.** A callback that calls back into the store (for example `lockExists` reading a
  job) is refused: it would nest a transaction on the same connection. The transaction rolls back.
- **The claim** (§7): rule E is applied to the `running` jobs and written first; the `queued`
  jobs that are due are then read through the state index, and `claimLoop` decides: claimable
  (state, time, the runner's scope and processor version), ordered by `availableAt` then creation,
  a held key lock deferring a job (T15) and moving on. The design's single
  `UPDATE … WHERE id = (SELECT … LIMIT 1) RETURNING` would have put T3's guards in SQL; the
  owner's constraint for this stage is one implementation of the transition logic, so the
  claim is the same load, decide and save as every other method. Its atomicity comes from the
  write transaction.
- **Several processes** may open the same file. SQLite's locks serialize the writers; readers
  never block in WAL mode. Opening a store that is already up to date only reads (no write
  lock). The design's deployment still has one writer, the API; the multi-process tests check
  that nothing breaks if more connections exist.

## Schema (version 10)

| Table | Holds | Notes |
|---|---|---|
| `jobs` | one row per job key (§6.2) | `UNIQUE` on the five key fields. The current attempt's lease fields (`attempt_id`, `token_hash`, `lease_expires_at`, `cancel_requested`) live here and are null together; the rest of the attempt is its `job_attempts` row (deferred foreign key). `row_version` for the compare-and-set. Index `(state, available_at, id)` for the claim and the sweep. |
| `job_attempts` | one row per attempt (§6.7) | Never the token or its hash. `UNIQUE (job_id, attempt_id)`; a generation is unique across all attempts (it names the API's own files, §5). An attempt's identity (job, id, cycle, runner, generation, claim time) can't change (trigger). |
| `job_events` | the history, one row per transition or stale call (§6.7) | Append-only (triggers refuse `UPDATE` and `DELETE`). Never a token or a hash. |
| `schema_migrations` | applied migrations | Version, name, SHA-256 of the SQL, time. |
| `runners` (migration 2, stage 4a) | one row per runner (§12) | A random 32-hex id, a unique name, the token's SHA-256 only (`UNIQUE`), the scope: `servers` (a JSON array of server keys) and `repositories` (a JSON array of repository ids, or null for all). Never deleted; a trigger allows only one change, setting `revoked_at` once. Migration 8 adds `kind`: `reports` (every older record) or `builds`; each works only on its own listener. |
| `job_hints` (migration 2) | the repository name a job was last enqueued with | A hint the runner clones by (§5); never part of the identity. One row per job, written in the enqueue's transaction. |
| `discovery_checkpoints` (migration 3, stage 7a) | per monitored branch, the newest revision discovery enqueued | Keyed by server key, repository id and branch ([discovery.md](discovery.md)). |
| `principals` (migration 4, item 4) | verified identities | `UNIQUE (issuer, subject)`; `email` is display only; `last_seen_at` refreshed at most hourly. |
| `repository_grants` (migration 4) | who may read which repository | Keyed by principal, server key and repository id, never the name (`repository_name` is the name when granted, for display). Revoking deletes the row. Migration 5 (self-service S1) adds `role` (`read` or `owner`, default `read`, so every older grant is `read`) and the partial index `repository_grants_owners` on owner rows. The store never lowers a role on upsert and keeps a repository's last owner unless the administrator orphans it explicitly ([access-control.md](access-control.md#owners-and-collaborators)). |
| `community_repositories` (migration 4) | repositories every signed-in principal may read when `auth.community` is on | Keyed by server key and repository id. See [access-control.md](access-control.md). |
| `repository_creators` (migration 6, self-service S2) | who may create repositories on which server | Keyed by principal and server key. Allowing grants no read access; denying deletes the row and leaves admitted intents pending. |
| `repository_provisioning` (migration 6) | one creation intent per LoreHub-chosen repository id | `pending`, `complete`, `failed` (with `failure`: `name_taken`, `invalid_name`, `refused`, `id_taken`, `retries_exhausted`) or `abandoned`; `listed_name` when complete; `creates` counts native create calls; `next_attempt_at` for backoff. Partial unique index on `(server, name)` while pending. Never deleted; the identity (id, server, name, description, requester, request time) never changes, and an ended intent never changes again (triggers). Completing writes the requester's owner grant in the same transaction. See [repository-provisioning.md](repository-provisioning.md). |
| `discovery_enrollments` (migration 7, self-service S3) | whether discovery follows a repository | Keyed by server key and repository id, never the name (`repository_name` is the name when decided, for display). `state` `enrolled`, `not_enrolled` or `unenrolled`; `decided_by` `creation`, `backlog` or `admin` (only the administrator unenrolls, and never records `not_enrolled`); `first_sight` `all` (enrolled empty, at creation) or `head`. Completing an intent with discovery on decides in the same transaction; every decision that takes a slot checks the shared limit of 100 in its transaction. Never deleted. See [discovery.md](discovery.md#enrolled-repositories). |
| `build_configurations` (migration 8, game builds) | the opt-in: one fixed recipe for one repository | Keyed by server key and repository id, never the name. A unique name per repository among the rows that aren't removed. `removed_at` is set once; the row stays, because its builds point at it. Migration 9 adds `automatic` (0 for every older row), `last_successful_id`, the build whose package is always kept (for an older row the one that finished last), and `last_successful_head`, its place among the observed heads. See [builds.md](builds.md). |
| `builds` (migration 8) | one row per run of a build, with its own copy of the recipe | At most one queued or running row per identity (server key, repository id, revision, recipe key). The claim (`builder_id`, the lease token's hash, `lease_expires_at`) stays after the end, so a repeated result gets the same answer. An ended row never changes, except that `package_removed_at` is set once. Migration 9 adds `skippable`: only discovery asked for the build, so a newer head may skip it while it waits (0 for every older row); and `withdrawn`: stopped only because its configuration was removed. |
| `build_heads` (migration 9, automatic builds) | one row each time discovery saw a configuration's trusted branch at another revision than before | The id is the order of observation; a branch that returns to a revision gets another row. `build_id` is the build that answers for the head, written in the same transaction; only a requeue changes it. Never deleted. |
| `build_permissions` (migration 10, owners set up builds) | the repositories whose owners may add and change build targets | Keyed by server key and repository id, never the name (`repository_name` is the name when given, for display). The trusted branch, engine, platforms (a JSON array of names, so a platform added later isn't allowed by it), time limit, and whether new targets build automatically. Empty after the migration. Withdrawing a permission deletes the row and changes no configuration. An owner's change is checked against it in the transaction that writes. See [builds.md](builds.md#letting-owners-set-up-builds). |

- All tables are `STRICT`. Constraints check formats (hex ids, the key patterns, states,
  booleans), non-negative counters and times, and that a `running` or `publishing` job has its
  attempt. They are defence in depth; the lifecycle rules are only in `@lorehub/jobs`.
- No job data is deleted (triggers on `jobs` and `job_attempts` too); only a revoked grant, an
  unmarked community repository row (migration 4), a denied creator (migration 6) or a withdrawn build
  permission (migration 10) is. Provisioning
  intents are never deleted. Retention (§17, stage 7) will
  need a migration that drops those triggers. Builds and build configurations are kept too.
- Values read back are validated: an unknown state, code or outcome, or a malformed key, throws
  `CorruptRowError` instead of being guessed at.

## Migrations

- `PRAGMA application_id` marks the file (0x4C484A42). Only a file with **no schema object of
  any kind** (table, view, index or trigger), no application id and no `user_version` counts as
  new. Anything else must be a complete LoreHub job store, or the store refuses it **before
  writing anything** (switching to WAL changes the header) (F048):
  - no LoreHub id: any schema object (a view-only database included) or a `user_version`;
  - another application id;
  - a LoreHub file without its migration record, or with an empty one;
  - a version this code does not know (a newer LoreHub: there is no downgrade);
  - a recorded migration whose SQL checksum differs from the code's (released migrations are
    never edited);
  - a schema that differs from the one its recorded migrations create: the migrations are
    replayed once in an in-memory database and the two `sqlite_schema` listings compared, so an
    added, dropped or changed table, view, index or trigger is refused. Only the statistics
    tables `ANALYZE` creates are ignored, by exact name (`sqlite_stat1` to `sqlite_stat4`); a
    pattern such as `LIKE 'sqlite_stat%'` would also hide user tables like `sqliteXstat_payload`,
    since `_` is a wildcard (F048).
- Each pending migration runs in its own `BEGIN IMMEDIATE` transaction together with its
  record, after re-reading the version under the lock (so two processes opening a new file don't
  both migrate). A failing or interrupted migration leaves the previous version intact (tested
  with an error and with a process killed inside the migration).
- To add a migration: append `{ version: n + 1, name, sql }` to `MIGRATIONS` in `schema.ts`.
  Never change an existing entry.

## Durability

- `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = FULL` are set on every connection and
  read back; a store that can't get them refuses to open. With FULL, each commit syncs the WAL
  before it returns. [A, SQLite's documentation; PD-18]: a committed transaction survives a
  power loss. What the tests verify is narrower: a **killed process** loses no committed change
  and leaves no partial transaction (see Tests). Power loss is not tested.
- The job store and the report store are two files without a shared transaction; the API
  reconciles them at each start and every 10 minutes ([processing.md](processing.md#start-up-sequence)).

## Backup and restore

```sh
npm run jobs -- backup --db /var/lib/lorehub/jobs.db --out /backups/jobs-2026-12-05.db
```

`lorehub-jobs backup` (`backupJobStore`, or `store.backup(target)` from an open store) makes an
online, consistent copy with `VACUUM INTO` (§14.2). It is safe while the API runs: `VACUUM INTO`
reads one snapshot and WAL readers do not block the writer.

1. The target must not exist; an existing file, even an empty one, is refused and left alone.
2. A private staging directory `<target>.tmp-<random>/` is created exclusively in the target's
   directory (0700 on POSIX), and in it `backup.db`, exclusively and empty, with mode 0600 (set
   with `fchmod`, so the umask can't widen it), **before** `VACUUM INTO` writes to it. The backup
   holds the same job metadata as the 0600 store; without this, `VACUUM INTO` creates its file
   with the umask's mode (0644 under umask 0022) (F046). A descriptor stays open on `backup.db`
   until the end: its inode is the backup's identity, and cannot be reused meanwhile (F050).
3. `VACUUM INTO` fills it. It is fsynced, then opened and checked: `integrity_check`,
   `foreign_key_check`, the complete LoreHub schema (as in Migrations) and the same schema
   version as the source.
4. **Publication, the commit point** (F047): right after checking that the staged name still
   refers to the verified inode, the file is hard-linked to the target name. The link is atomic
   and never replaces an existing name (a name that appeared meanwhile is refused and left
   alone). Right after the link, the target name is checked to refer to the verified inode
   (F050). File systems without hard links (FAT, some network shares) are refused rather than
   renamed over.
5. The staged name and the staging directory are removed, and on POSIX the target's directory is
   fsynced.

**Trust assumptions** (F050). Not a defence against a hostile file system:

- The target's directory must be writable only by trusted principals: the account that makes
  backups, and root or the administrators (as for any backup destination).
- Other accounts cannot change the staging directory's entries (0700). A file put at the staged
  name after verification is refused before the link, and nothing is published.
- Only a principal that can write the staging directory or rename it (a trusted one) could swap
  the file in the instant between that check and `link(2)`; the check after the link detects
  it, and the backup fails with the name left for the operator, never deleted.
- Identity is the inode number: this needs a file system with stable inode numbers (local POSIX
  file systems, NTFS). On Windows the staging directory inherits the target directory's ACL
  (there is no 0700), and an open descriptor already prevents renaming another file over the
  staged one.

What a failure means depends on which side of the commit point it happens (F047):

- **Before publication** the backup throws, nothing is at the target, and the staged file is
  removed — only while it is still the file this backup created (same inode) — and then the
  staging directory if it is empty; a name that now points to another file is left alone, and
  the error says so.
- **A swap during publication** (the target name does not refer to the verified inode after the
  link): the backup throws, and nothing is removed; the operator inspects the name.
- **After publication** the backup exists under its name and is never removed again: nothing
  after the link deletes a target, so another process's file is never touched. A later failure
  does not throw. It is returned in `problems`: the staged name or the staging directory could not
  be removed (the staged name is a second name of the same backup), or the directory sync failed, which sets `durability` to
  `"unconfirmed"` (the file's contents were synced before the link, but its name might not
  survive a power loss). Windows has no directory sync; there the name relies on NTFS's metadata
  journal and `durability` is `"synced"` once the file was synced and linked.

The source is not migrated, and a missing source is refused (not created). The command prints
one JSON line exactly when the backup was published: path, bytes, schema version, row counts,
`durability` and `problems`. Exit codes, as the report generator's: 0 published and synced,
1 failed (the backup was not published; in the swap case above the message says what is at the
target), 2 usage, 4 published with problems (printed as warnings; the
backup is valid).

**Restore**, with the API stopped: move the database file and its `-wal` and `-shm` files
away, copy the backup to the database's path, start the API. The report store is not in the job
store's backup: back up both, and expect them to diverge a little (§10.3). After a restore,
start-up recovery (R0) ends every lease the backup held, so no restored token is ever current,
and stage 4's reconciliation repairs the rest. A cancel committed after the backup was taken is
lost (disclosed in §21, F034).

## Tests

`packages/jobs-sqlite/test`, run by `npm test`. The stage 2 files are reused unchanged in their
assertions; they get their store from `packages/jobs/test/harness.ts` (default: in memory).

| File | Covers |
|---|---|
| `stage2-pure.sqlite.test.ts` | A33.9 for A33.1, A33.4–A33.8, A34.1, A34.12, A34.14: imports `transitions`, `idempotency` and `recovery.test.ts` with the SQLite harness. Every transition and admission those tests compute through `step()` and `admit()` is also run through a fresh SQLite store seeded with the test's job, and must give the same result (job, row, answer, history, or the same error) and the same stored job, history and attempt records. The few inputs a store can't receive (an invalid time, a malformed generation or token hash the store draws itself, test ids that are not row ids, R0 on a publishing job without disk observations) are skipped by name, and a test checks that only those are. |
| `stage2-store.sqlite.test.ts` | The JobStore contract tests (`store.test.ts`) on SQLite: enqueue, claim order and scope, T15, atomicity, rule E on reads and in the sweep, history, read-only admission, start-up and the F044 recovery protocol against the mock disk. |
| `stage2-property.sqlite.test.ts` | A33.2 (10,000 random sequences) and A33.3 (3,000 + 1,000) on SQLite; each A33.2 sequence is also run on the in-memory store and the two traces (every answer; each job's final state, history and attempt records) must be equal. Takes about 5 minutes on the Windows test machine; `JOBS_PROPERTY_SEQUENCES` and `JOBS_DETERMINISM_SEQUENCES` change the counts. |
| `races.test.ts` | A33.9 under competing transactions (F049): for 14 scenarios, two processes make conflicting calls on one file at the same instant, and the answers and the whole final state must equal the in-memory reference in one of the two serial orders. Scenarios: cancel vs result commit, the same result twice, two digests for one attempt, heartbeat vs cancel, claim vs cancel, two claims of one job, the same key and two keys enqueued, the old runner's result vs the reclaim, stale vs current token after a reclaim, heartbeat vs sweep at `leaseExpiresAt`, heartbeat vs a claim 1 ms before it, result vs a claim at it, admission vs cancel. Each runs 20 rounds (`JOBS_SQLITE_RACE_ROUNDS`) with the racers' start staggered by up to ±0.5 ms and their roles swapped, plus once in each forced order; the file checks that calls overlapped and that each order won some rounds. |
| `multiprocess.test.ts` | On a database file, with child processes: opening a store and taking a backup while another process holds the file exclusively (they wait; past the timeout they fail and change nothing); A33.9's "two processes": 600 calls alternated between two processes, every answer and the state every 25 calls equal to the in-memory reference; concurrent claims (4 claimers and a canceller on 240 jobs: no job claimed twice, every job ends once, histories are chains); a process killed inside the claim transaction after rule E wrote (nothing remains, and a process waiting for the lock goes on); a process killed inside a migration; and `JOBS_SQLITE_KILLS` (default 12) processes killed at random points of a 5,000-call stream, where the file must equal the reference state after the last acknowledged call or after the call in flight (or, for a restart in flight, after R0 and any number of its R2 completions, each its own transaction). |
| `schema.test.ts` | Pragmas, the application id, migration records and checksums, refusals (another database, a view-only database, a `user_version`-only file, another id, not a database, a marked file with an empty or deleted migration record, a newer version, an edited migration, a schema with an object added, dropped or changed; all but the other-id, newer-version and edited-migration cases are checked byte-for-byte unchanged, and the F048 cases also check that no WAL was created), statistics tables tolerated, rollback of a failing migration, constraints and triggers, indexes used by the claim and the sweep (query plans), the compare-and-set, re-entrancy, a throwing clock, corrupt rows, ids, the busy timeout, the Node floor and the package boundary. |
| `runners.test.ts` | Migration 2 (stage 4a): runner records (add, list, unique names, the token only as its hash, revocation once, invalid input refused before any write, rows never deleted or re-keyed), the repository-name hint (written with the enqueue, updated by a later one, never part of the key), and a version 1 file migrated to 2 in place, then working as a store. |
| `backup.test.ts` | A copy equal to the source and usable as a store; `store.backup()`; refusals (existing target, missing or foreign source, missing directory) leaving nothing behind; a consistent copy taken while another process writes; R0 on a restored copy; the CLI's output and exit codes. F046 (POSIX, umask 0022): the temporary file is empty and 0600 before `VACUUM INTO`, and backups by all three entry points are 0600. F047, with a test-only fault hook (`setBackupFault`): a failure at each step before the link throws and leaves nothing; another process's file appearing at the target or replacing the staged file is left untouched; failures after the link return a valid published backup with its problems. F050: a job store put at the staged name just before the link, without failing the step, is refused and nothing is published; a swap between the identity check and the link is detected after it, with nothing deleted; a clean backup publishes the staged inode and leaves no staging directory. `apps/cli/test/jobs-backup.test.ts`: exit 4 and the JSON line for a backup published with problems. |

Kills are `SIGKILL` on POSIX and `TerminateProcess` on Windows; no cleanup runs in the child.

## Limitations

- **Power loss** and OS crashes are not tested; FULL's guarantee there is SQLite's documented
  behaviour [A]. Killing a process is what the tests do.
- **Clock.** Times come from the API host's clock (§6.3). A clock that goes backwards is not
  handled specially (Q7); the store doesn't check that `now` is monotonic.
- **Claim cost** grows with the number of `queued` jobs that are due (they are read and filtered
  in JavaScript by the shared `claimable`), which is fine at this volume (W9) and revisited with
  discovery (stage 7), when priority (I11) also comes.
- **Lock fairness.** SQLite's locks are not fair: a process that loops on short write
  transactions re-takes the lock at once while a waiting connection backs off (1, 2, 5, 10 ms …),
  and can wait until its `busy_timeout`. With one writer (the API) this does not arise; a second
  writer that loops without pausing could starve it. Seen on Linux in the concurrent-claims test,
  whose claimers now pause about 1 ms between calls.
- **Windows file locking**: a store must be closed before its files can be removed.
- `node:sqlite` is experimental (Q2): its API may change between Node releases. The store uses
  `DatabaseSync`, `prepare`, `exec`, `get`, `all`, `run` and `function` (tests only), all present
  in 22.13.0.
