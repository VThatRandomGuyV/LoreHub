# Automatic revision discovery (stage 7a)

With discovery on, a developer pushes to Lore and the report for each new revision of a monitored branch appears on its revision page. Nobody opens LoreHub or starts a job. Discovery follows the configured targets below and, since self-service S3, the repositories created through LoreHub ([Enrolled repositories](#enrolled-repositories)). Discovery runs in the API process (`apps/api/src/processing/discovery.ts`). It enqueues jobs in the existing SQLite job store, and the existing runner, publisher and revision page do the rest ([processing.md](processing.md), [runner.md](runner.md)).

## Turning it on

Add `discovery` to the `processing` section of the API's configuration:

```json
"processing": {
  "runner": { "port": 4301, "supervise": { "config": "runner.config.json" } },
  "admin": { "port": 4302 },
  "discovery": {
    "intervalSeconds": 60,
    "revisionsPerPass": 20,
    "historyLimit": 1000,
    "targets": [
      { "server": "local", "repository": "my-game", "branches": ["main", "release"] }
    ]
  }
}
```

| Key | Default | Range | Meaning |
|---|---|---|---|
| `intervalSeconds` | 60 | 5–3600 | Pause between the end of one pass and the start of the next. The first pass runs at start-up. |
| `revisionsPerPass` | 20 | 1–100 | The most jobs one pass enqueues for one branch. The rest are enqueued by later passes. |
| `historyLimit` | 1000 | 10–100000 | How many revisions a pass reads back from a branch's head looking for its checkpoint. |
| `targets` | `[]` | 0–100 | Each entry names a configured `server` id, a `repository` name and 1–50 `branches`. Each repository is listed once, and each branch once within it (Lore compares branch names regardless of case). Configured targets and enrolled repositories share the limit of 100. With no targets, discovery follows enrolled repositories only. |

Without `discovery`, nothing changes: jobs are enqueued by hand (`lorehub-admin enqueue`), as before. The admin commands (enqueue, retry, cancel, replace) keep working with discovery on, for recovery and debugging.

## How a pass works

For each target, in order, through the API's own LoreBrowser (its concurrency limit and deadlines):

1. **Identity.** A fresh repository listing gives the repository's id for its name. For each branch, an authoritative single-branch lookup (`resolveBranch`) gives its head. Every answer, including each history page, must carry the same repository id. If one doesn't, the repository changed under its name during the pass: that target is skipped and retried on the next pass.
2. **Checkpoint.** Each branch has a checkpoint in the job store (migration 3), keyed by (server key, repository id, branch): the newest revision of that branch whose job discovery has enqueued.
   - **No checkpoint** (first pass on the branch, or a repository newly created under the name): only the head is enqueued. There is no historical backfill.
   - **Checkpoint = head:** nothing to do.
   - **Otherwise** history is read back from the head, up to 100 revisions per call, until the checkpoint appears. The revisions before it are new. The oldest `revisionsPerPass` of them are enqueued, and the checkpoint moves to the newest of those, in **one** transaction. The rest wait for the next pass, which reads back to the moved checkpoint. A limit therefore delays revisions but never drops them.
3. **Jobs.** Each job's key is the existing immutable job key: server key, repository id, revision, `first-parent:<parent>` (or `root`) from the revision's own parents, and the processor version. Enqueue is idempotent by key, so a repeated pass, a pass after a crash, a revision on two monitored branches, or one already enqueued by hand never gets a second job. Existing jobs keep their state: a failed or cancelled job is not retried automatically (`lorehub-admin retry`).

After a pass that created jobs, waiting runners are woken at once.

### Failures and restarts

- **A temporary failure** (Lore unreachable, a timeout, the browser busy) changes no checkpoint. The branch shows `failed` with the code, and the next pass starts from the same place. If the failure concerns the repository or the server, the rest of that target waits for the next pass. A missing or empty branch affects only that branch.
- **An API restart** loses nothing. Checkpoints are durable (SQLite, `synchronous=FULL`), and the first pass after the start reads back to them, so revisions pushed while LoreHub was down are enqueued then.
- **A repository replaced under the same name** has a new id, so it has no checkpoint: its head is enqueued as on first sight. The old repository's checkpoint and jobs are left alone. Its queued jobs fail on the runner's repository identity check (SD-12); they are never reused for the new id.
- **A branch recreated or reset** so that its history no longer contains the checkpoint: the read reaches the start of the history without finding it. Discovery continues from the current head (head only, no backfill) and logs a warning.
- **More than `historyLimit` new revisions** (the checkpoint is not found within the limit): the branch is **stalled**. Nothing is enqueued for it, the API logs a warning every pass, `admin status` shows `stalled`, and `lorehub-admin status` says so on stderr. Raise `historyLimit` and restart the API to let it continue. Nothing is skipped silently.

### Status

`lorehub-admin status` has a `discovery` section: the settings, the number of passes, the last pass's start and end, and for each branch:

| Field | Meaning |
|---|---|
| `state` | `current` (every revision up to the head has a job), `behind` (`waiting` revisions are left for later passes), `stalled`, `failed`, `empty` (an enrolled repository before its first push), or null before the first check |
| `code` | for `failed`: a browse error code (`lore_unavailable`, `timeout`, `branch_not_found`, `branch_empty`, `repository_not_found`, …), `identity_changed`, `unknown_server` or `internal_error` |
| `repositoryId`, `head`, `checkpoint` | as seen in the last check |
| `waiting` | new revisions found but not yet enqueued |
| `enqueued` | jobs this branch has created since the API started |

The branches are grouped by target. Each target has a `source` (`configuration` or `enrollment`), `server`, `repository` (its name), `repositoryId` and `skipped` (`configured`, `over_limit` or null; see below). `capacity` counts the shared limit: `limit`, `configured`, `enrolled`, `coveredByConfiguration`, `free`, `notEnrolled`, `unenrolled`, `undecided` (created through LoreHub, no decision yet), `overLimit`, and `resolved` (every configured target has been listed, see below).

## Enrolled repositories

Self-service S3 ([design](design/self-service-repositories.md), §7.2). A repository created through LoreHub ([repository-provisioning.md](repository-provisioning.md)) is followed by discovery without a configuration change or a restart: its **enrollment** is a row in the job store (migration 7), keyed by server key and repository **id**.

### What is followed

- The repository's **default branch**, as Lore reports it on each pass (`repositoryInfo`). A new repository has `main`. Before its first push the branch has no revisions: the state is `empty`, and nothing is logged.
- The repository is found by id in a fresh listing on each pass, so a **renamed** repository stays followed under its new name. **A repository created under an enrolled repository's old name has another id and is not followed**: it would need its own decision. An enrolled id that is no longer listed shows `failed` / `repository_not_found` with a warning each pass, until it is unenrolled.
- **First sight.** A repository enrolled when LoreHub created it was empty then, so every revision of its first push is enqueued (up to `historyLimit`; beyond it only the head, with a warning). So is one whose creation decision was deferred (below) while this API process ran. A repository enrolled later otherwise, by the administrator or by the backlog decision below, gets its head only on first sight, as a configured target does.
- Discovery reads with the API's browsing credential, as for configured targets. The provisioning credential is never used for discovery. **Enrollment grants no access** and changes no owner: it only decides whether reports are made automatically. Who can read the repository and its reports is decided by the grants alone ([access-control.md](access-control.md)). Native Lore access is not isolated by LoreHub under Tier 1.

### Decisions

| `state` | `decidedBy` | Meaning |
|---|---|---|
| `enrolled` | `creation`, `backlog`, `admin` | Followed each pass. |
| `not_enrolled` | `creation`, `backlog` | Created when the limit was reached. Not followed. **Not enrolled automatically when room frees up**: the administrator enrolls it. |
| `unenrolled` | `admin` | Turned off by the administrator. Kept across restarts, recovery and later passes; never changed automatically. |

- **On creation.** When a creation completes, the same transaction records `enrolled` if there is room, else `not_enrolled`. The creation succeeds either way. The API logs a warning for `not_enrolled`, and the owner is told in the browser (`automaticReports: "at_limit"`, [browser-api.md](browser-api.md)). With discovery off, nothing is recorded. **Deferred:** while not every configured target has been listed (`resolved: false`, for example before the first pass after a start), an enrollment a configured target follows may not have its credit yet, so the count may be too high. A decision that finds no room then records nothing; the owner sees `pending`, and a later pass decides.
- **Backlog.** Each pass, after the configured targets, decides the repositories created through LoreHub that have no decision (created before migration 7, while discovery was off, or deferred), oldest first: `enrolled` while there is room, then `not_enrolled`, but `not_enrolled` only once every configured target has been listed. The result is logged (a warning if any did not fit). An administrator's decision, `unenrolled` included, is never overridden. Starting the API never waits for Lore: the first pass runs in the background.
- **Administrator.** `lorehub-admin discovery enroll <server> --repository-id <id>` enrolls any repository the server lists under that id (not only those created through LoreHub). It is refused with `discovery_full` (nothing written) when there is no room. `lorehub-admin discovery unenroll <server> --repository-id <id>` records `unenrolled`; it works with discovery off and for an id Lore no longer lists (no Lore call). For an enrollment on a server since removed from the configuration, which still takes a slot (`failed` / `unknown_server`), give the server key that `status` and `discovery list` show: `lorehub-admin discovery unenroll <server key> --repository-id <id>`. A key is accepted only together with the exact id of an existing enrollment. `lorehub-admin discovery list [--state <state>]` lists the decisions and the capacity. Ids only: an enrollment never names a repository by its name. Re-enrolling continues from the repository's checkpoint, so revisions pushed while it was unenrolled are enqueued then (up to `historyLimit`).

Each decision takes effect at the next pass. No restart is needed.

### The shared limit

Configured targets and enrolled repositories share `MAX_DISCOVERY_TARGETS` = 100.

- An enrolled repository that a configured target also follows (by the id the target last resolved to) counts **once**, as the configured target, and the **configured branches** are followed instead of the default branch (`skipped: "configured"`). The credit is the id of the target's latest successful listing. When a successful listing no longer lists the configured name exactly once (the repository was renamed or deleted, or the name is ambiguous), the target covers nothing: a renamed enrolled repository is then counted and followed as an enrollment under its new name, by id, if it fits. When a listing fails, the last credit is kept and `resolved` is false until the target is listed again. Before a target's first listing, nothing gets its credit, so the count errs on the full side; no-room decisions wait meanwhile (above).
- Every decision that takes a slot (creation, backlog, administrator) checks the count in the same SQLite transaction as its write, so concurrent decisions never exceed the limit.
- If the configuration grows (or a configured name now names another repository) so that configured and enrolled together exceed 100, the newest enrollments are left out of each pass (`skipped: "over_limit"`, a warning each pass, `overLimit` in `capacity`, `at_limit` for their owners) until the configuration shrinks or the administrator unenrolls some. Their decisions are kept.

`lorehub-admin status` says on stderr when repositories created through LoreHub are `not_enrolled`, and names any `over_limit` enrollment.

### Deleting a repository, and restore

Enrollments are keyed by id, like grants, so the rules for deleted repositories and reused ids apply to them ([repository-provisioning.md](repository-provisioning.md#deleted-repositories-id-reuse-and-stale-grants)). **Unenroll a repository before deleting it in Lore, whether discovery is on or off**: a repository created through LoreHub with no decision would otherwise be decided by the backlog when discovery runs, and an enrollment left on a deleted id would follow a later repository created with that id. `access stale` lists enrollments whose id is no longer listed, but, as for grants, it can't find one on a reused id.

Enrollments are in the job store, so a backup and restore keep them ([operations.md](operations.md)). A restored store holds the decisions **as of the backup**. **Discovery stays off until they are reconciled**, following [repository-provisioning.md](repository-provisioning.md#reconciling-discovery-decisions-after-a-restore), which has a worked example:

1. Start the restored API without `processing.discovery`.
2. Reduce the history since the backup to **one final decision per server key and repository id**. Sort its enrollments, unenrollments and automatic decisions by time; the last one wins. An id deleted since the backup, or whose record or identity is uncertain, is suppressed until verified, whatever came after.
3. With discovery still off, unenroll every identity whose final decision is `unenrolled` or suppressed.
4. Reconcile the configured targets before putting `discovery` back. The configuration takes precedence over an unenrollment: a target follows its name whatever the enrollment says. Remove the targets that name a repository that must stay off, was deleted, or whose name may now name another one.
5. Check that the targets and the final enrollments fit the limit.
6. Restart with discovery and wait for its first pass. Then enroll **only the final eligible enrollments**: don't replay the history event by event.
7. Verify `discovery list`, `capacity` and `status` against the final decisions. A `discovery_full` refusal is resolved by a deliberate choice, never by retrying.

A backup from before migration 7 is migrated on start, and the backlog decides its repositories when discovery runs.

## Why polling

Lore 0.15's SDK can subscribe to repository notifications (`notificationSubscribe`). A probe against a local 0.15 server showed a long-running call that delivered `NOTIFICATION_BRANCH_PUSHED` (revision hash, branch id) within about half a second of a push. Notifications are not stored, though: a push made while the API is down, or while a subscription is reconnecting, is never delivered. A pass that reads from a stored checkpoint is needed in any case, and with it a notification only shortens the wait. Discovery therefore polls only. A notification could later trigger an early pass; that would change latency, not correctness. The subscription's behaviour on server restart and disconnect, and with authentication, has not been examined.

## Cost

Per branch and pass: one repository listing per target, one branch lookup, and, when the head moved, history calls of up to 100 revisions until the checkpoint (usually one call). All of these go through the browser's limiter, one at a time, so a pass uses at most one of its slots. A failing server costs up to the browser's request timeout (default 30 s) per target and pass.

## Limitations

- **Merges.** Lore's history follows first parents ([lore-sdk-browsing.md](lore-sdk-browsing.md#merges)), so a revision that reaches a monitored branch only through a merge gets no job (tested on Lore 0.16.0, 2026-12-23: a person's own commits merged by `lore sync`, and the commits of a feature branch). What it changed is in the merge's own report, which compares the merge with its first parent (D006, T014). For a report of its own, monitor the branch it was pushed to, or enqueue it by hand (`lorehub-admin enqueue`); commits merged by `lore sync` were never a branch's head, so for them only the second way works. The checkpoint is not affected: a merge made by `lore sync` or `lore branch merge` has the branch's previous head as its first parent.
- **Latency** is up to `intervalSeconds` plus the runner's work.
- **Order.** Revisions are enqueued oldest first, and runners claim jobs in that order. A large backlog delays the newest revision.
- **Enrollment follows the default branch only.** Other branches of a repository created through LoreHub need a configured target.
- **`not_enrolled` is not retried** when room frees up (see above).
- **No automatic backfill** of history older than the first sight (an operator can enqueue it in bounded batches with `lorehub-admin enqueue-revisions`, docs/git-import.md), and **no automatic retention** (stage 7b).
- **Stalled branches** need an operator to raise `historyLimit`. There is no reset command.
- **Stale checkpoints and enrollments** of repositories removed from the configuration, replaced, or deleted in Lore stay in the job store. `lorehub-admin access stale` lists enrollments whose id is no longer listed; unenroll them. They are a few bytes each and are never used again.
