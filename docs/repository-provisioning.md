# Repository creation through LoreHub (self-service S2)

People the administrator allows can create Lore repositories from LoreHub. The person who asks
becomes the repository's only owner, so it is **private in LoreHub** until they share it
([access-control.md](access-control.md#owners-and-collaborators)). Design:
[design/self-service-repositories.md](design/self-service-repositories.md) §4.1–4.6 and §7, with
decisions SS-1 to SS-14.

What this does **not** change: Lore's own authorization. Under Lore 0.15.0 (Tier 1), every
Lore token can reach every repository on its server, and the team's `read,write` tokens can
also create repositories directly. LoreHub privacy controls who can view a repository **in
LoreHub** only ([operations.md](operations.md#lore-authentication), SS-2).

## Configuration

Creation is enabled per server, under `provisioning` in the API configuration. Without that
section, nobody can create, and the API behaves as before.

```json
"auth": { "mode": "cloudflare-access", "teamDomain": "...", "audience": "...", "publicOrigin": "https://lorehub.example.com" },
"loreAccessTokenFile": "/etc/lorehub/lore.token",
"provisioning": {
  "servers": { "main": { "loreAccessTokenFile": "/etc/lorehub/lore-provisioner.token" } },
  "limits": { "ownedPerPrincipal": 10, "pendingPerPrincipal": 2, "admissionsPerHour": 10, "perServer": 200, "pendingPerServer": 20 }
}
```

The API refuses to start if:
- `auth.mode` is not `cloudflare-access`. Development mode has no people to own anything.
- `auth.publicOrigin` is missing. Creation is a state-changing request, and those are refused
  without it.
- A server id is not configured.
- A provisioning token file is the browsing `loreAccessTokenFile`.
- A provisioning token **is the same token** as the browsing token, or as another enabled
  server's provisioning token, even in different files. The tokens are compared when they are
  read at start. The message names the configuration keys only, never the token.
- The server's URL isn't `lores://` or loopback, like every Lore token.
- A limit is unknown, or not an integer from 1 to 10000.

`limits` is optional; the values above are the defaults.

### The provisioning token

The provisioning token is a **separate Lore token per server**, with its own subject. It is
minted **read-only**, which is enough to create under Lore 0.15.0. As root, using the issuer
from [operations.md](operations.md#lore-authentication):

```sh
$M --subject lorehub-provisioner --actions read --days 365 \
  --out /etc/lorehub/lore-provisioner.token --owner "$(id -u lorehub):$(id -g lorehub)"
```

- The API reads the file at start, with the same checks as every token file: a regular file,
  not readable by others, and owned by the API user.
- It is sent **only** on create calls, per call. Listing and browsing keep using the read
  token, which is never sent on a create.
- It never reaches the runner, a worker or the browser. Logs are redacted of it.
- **No automatic escalation.** If a later Lore release needs more than `read` to create,
  creation fails with `refused`, and LoreHub never asks for more. The owner decides whether
  to mint a more privileged token, after reviewing what it allows on that release.
- Lore records `lorehub-provisioner` as the creator of every repository created through
  LoreHub. LoreHub's own record of who asked is the intent's requester and the owner grant.

## Who may create

Two conditions both apply:
- the server is enabled under `provisioning`;
- the administrator allowed the person on that server.

Allowing someone grants no read access. Having grants doesn't allow anyone to create.

```sh
lorehub-admin access creators allow main --email alice@example.com   # after alice has signed in once
lorehub-admin access creators allow main --subject <sub> [--issuer <url>]
lorehub-admin access creators list [main]
lorehub-admin access creators deny main --email alice@example.com
```

A person who may create sees the server on the home page with **New repository**, even when
they have no repository there yet. Their repository list is then empty, and LoreHub makes no
Lore call for it. `/api/me` lists the servers in `capabilities.createRepositoryOn`, and
`/api/servers` marks them `canCreate`.

Denying someone stops new requests at once. Requests already admitted stay pending and complete
as usual. `deny` lists those requests: abandon them if they are unwanted (below).

## What happens when someone creates a repository

1. **Admission.** One job store transaction checks that the person may create on the server,
   that no pending request in LoreHub holds the name, and the limits. It then chooses a random
   repository id and records a *provisioning intent* (`pending`). A refusal writes nothing.
2. **One attempt, by id first.** LoreHub lists the server fresh, then:
   - The intent's id is listed after LoreHub counted a create call for it: the intent
     completes. The requester's owner grant on exactly that id is written in the same
     transaction. If no create was counted, the listed repository can't come from LoreHub's
     call: the intent fails `id_taken`, with no grant. A counted create is not proof of
     provenance either ([below](#what-a-counted-create-proves)).
   - The id is absent but the name is listed under another id: the intent fails `name_taken`,
     with no grant. A name collision never grants access to the other repository.
   - Otherwise the create call is counted, then made with the provisioning token. LoreHub
     lists again and decides as above. If Lore refused definitively, the intent fails
     `invalid_name` (bad arguments) or `refused` (not authenticated or not authorized).
     Anything else stays pending with a backoff, including an unknown outcome or a timeout.
3. **The answer.** The request waits up to 10 seconds for the attempt:
   - created: 201;
   - still being created: 202, and the web page polls `GET /api/provisioning/{id}` every 3 s;
   - failed: 409 `name_taken`, 400 `invalid_name`, or 502 for the others.
4. **Automatic reports (S3).** With discovery on, the transaction that completes the intent
   also enrolls the repository in discovery if the shared limit of 100 has room, or records
   that it is not enrolled ([discovery.md](discovery.md#enrolled-repositories)). The creation
   succeeds either way. The 201 answer, the request's status and the collaborators page carry
   `automaticReports` (`on`, `at_limit`, `turned_off` or `unavailable`), and the web page tells
   the owner when reports are not automatic. At the limit the API logs a warning, and
   `lorehub-admin status` reports it. Enrollment grants no access and changes no owner.

Lore names are case-sensitive (verified): `Game` and `game` are different repositories.

### What a counted create proves

An intent's `creates` count records that LoreHub made a create call with that id, or was about
to make one: it is counted before the call. It is **not proof that the repository Lore lists
under that id came from LoreHub's call**. For example:
- the API stopped after counting and before calling, and the id was then created by another
  tool;
- the job store was restored from a backup older than the server's state.

LoreHub completes an intent when the id is listed after a counted create. That rests on an
assumption: the id is a random 128-bit value that LoreHub chose and nobody else creates with.
The operational rules below keep the assumption true. LoreHub does not check provenance in any
other way. Lore records `lorehub-provisioner` as the creator, but under Tier 1 that is not
authenticated per repository. Only the absence of a counted create proves something: the listed
repository is not from this intent (`id_taken`).

The intent's id is shown to its requester (the 202 answer) and to the administrator. Someone
holding a Lore token who creates a repository with that id directly, before LoreHub does, makes
LoreHub assign it to the requester.

### Guarantees

- **No duplicate repository.** Every create for an intent uses the same id and name. On Lore
  0.15.0 a repeated create with the same id and name returns the existing repository
  (verified). The confirming listing decides by id.
- **Single flight.** Within the API process, one attempt per intent runs at a time. A
  request, a recovery pass and an admin retry join the running attempt. An attempt keeps the
  intent until the native call has actually settled, even after its caller timed out.
  Meanwhile the intent can't be retried or abandoned (409 `provisioning_active`). One API
  process holds the data directory, so no other lock is needed.
- **End once.** Every transition out of `pending` is conditional. A database trigger refuses
  any change to an ended intent, so a late result can't revive an abandoned or failed intent,
  or grant anything after it.
- **Recovery without blocking startup.** A recovery pass runs every minute, once all listeners
  are up. Each pass takes at most 10 due intents, one at a time, and passes never overlap. A
  crash between counting a create and making it is finished by the next pass (verified on a
  disposable server).
- **Create budget, not a deadline.** An intent fails `retries_exhausted` after 5 counted create
  calls, or 24 hours after the request, checked before each create. Backoff: 1, 2, 5, 15 and
  30 minutes. While the server can't be listed at all, no create is counted, and the intent
  stays pending past 24 hours. It ends at the first attempt that can list again.
- **Disabled servers are left alone.** If a server is removed from `provisioning`, its pending
  intents are neither attempted nor retryable (409 `provisioning_disabled`). They can still be
  listed and abandoned.

### Limits

Limits are checked in the admission transaction, against intents and grants:

| Limit | Counts | Default |
|---|---|---|
| `ownedPerPrincipal` | repositories created through LoreHub on the server that the person owns now, plus their pending intents there | 10 |
| `pendingPerPrincipal` | the person's pending intents (all servers) | 2 |
| `admissionsPerHour` | the person's admitted requests in the last hour (all servers); answered 429 with `Retry-After` | 10 |
| `perServer` | repositories created through LoreHub on the server that still have an owner, plus pending intents there | 200 |
| `pendingPerServer` | pending intents on the server | 20 |

A refused limit is 429 `quota_exceeded`. Transferring ownership moves the count. Repositories
granted by the administrator, and failed or abandoned intents, count toward none of these limits,
except that every admitted request counts toward the hourly rate.

## Administrator commands

```sh
lorehub-admin provisioning list [--state pending|complete|failed|abandoned] [--limit <n>]
lorehub-admin provisioning retry <id>     # a pending intent of an enabled server, now (joins an active attempt)
lorehub-admin provisioning abandon <id>   # a pending intent with no attempt in flight: ends it, grants nothing
lorehub-admin access stale <server id>    # grants, community marks and discovery enrollments whose repository id the server no longer lists
lorehub-admin discovery list [--state enrolled|not_enrolled|unenrolled]
lorehub-admin discovery enroll <server id> --repository-id <id>     # refused with discovery_full at the limit
lorehub-admin discovery unenroll <server id> --repository-id <id>   # kept across restarts; never undone automatically
lorehub-admin status                      # "provisioning": enabled servers, intents per state, active attempts, pending on disabled servers, last pass
```

The routes are:
- `GET /admin/v1/provisioning`;
- `POST /admin/v1/provisioning/{id}/retry|abandon`;
- `GET|POST /admin/v1/access/creators[/allow|/deny]`;
- `GET /admin/v1/access/stale?server=`;
- `GET /admin/v1/discovery/enrollments?state=`, `POST /admin/v1/discovery/enroll|unenroll`.

`access unassigned` shows the intent behind a repository LoreHub created.

**Abandoning** stops LoreHub only. If Lore already created the repository, it stays on the
server, unassigned in LoreHub. Use `access unassigned` and `access grant --role owner`, or
delete it with Lore's tools.

**Failures that need the administrator:**
- `id_taken`: the server already lists the id LoreHub chose before LoreHub asked for it. See
  restore below.
- `refused`: check the provisioning token: expired, or a Lore release that needs more.
- `retries_exhausted`: the server kept failing. Check whether the repository exists
  (`access unassigned`), then grant ownership or ask the person to try again.

## Deleted repositories, id reuse and stale grants

Lore 0.15.0 accepts a create with the id of a **deleted** repository, under the same name or
another (verified on a disposable server). LoreHub keys grants by id, so a grant left on a
deleted repository's id applies to any later repository created with that id. LoreHub has no
other identity to tell the two apart, and this stage adds none.

**Operational rules** (required wherever provisioning or grants are used):

1. **Revoke and unenroll before deleting.** Before a repository is deleted with Lore's tools,
   revoke every LoreHub grant on its id, turn its community mark off, and unenroll it from
   discovery:
   ```sh
   lorehub-admin access list                                   # the grants on the repository's id
   lorehub-admin access revoke <server> --repository-id <id> --subject <sub> [--orphan]   # each one; --orphan for the last owner
   lorehub-admin access community <server> --repository-id <id> off
   lorehub-admin discovery unenroll <server> --repository-id <id>
   ```
   Check that `access list` shows no grant on the id and doesn't list it as a community
   repository, and that `discovery list` shows it `unenrolled`. Only then delete it in Lore.
   Community visibility is independent of grants: revoking every grant leaves a community mark
   in force, so both steps are required. **Unenroll whether discovery is on or off** (the
   command works either way and calls no Lore server): the decision is kept in the job store. An
   enrollment left on a deleted id would follow a later repository created with that id, and a
   repository created through LoreHub with no decision yet would be decided by the next
   discovery pass.
2. **Never reuse a repository id.** Nobody creates a Lore repository with an explicit id, by any
   tool, outside LoreHub. Above all, nobody uses the id of a repository that exists or existed.
   Lore's CLI chooses a random id when none is given. LoreHub draws ids that no intent, grant
   or community mark uses.
3. **`access stale` is a check after the fact, not a substitute for rule 1.** It lists grants
   and community marks whose id the server no longer lists. Once an id has been reused, the new
   repository lists it, so its stale grants look current. **`access stale` can't find stale
   grants, community marks or discovery enrollments on a reused id**, and nothing in LoreHub
   can.

A repository deleted and made again under its old name gets a new id and no grants, as before.
If an id was reused despite rule 2, revoke every grant on it by hand, **turn its community
mark off** (`access community <server> --repository-id <id> off`) and **unenroll it**
(`discovery unenroll <server> --repository-id <id>`). Then grant, mark it community and enroll
it again only deliberately for the new repository.

## Backup and restore

A restored job store holds the authorization and the discovery decisions **as of the backup**.
Revocations, demotions, transfers, creator denials, community changes, enrollments and
unenrollments made after it are undone. Grants and enrollments survive on repositories deleted
since, whose ids may have been reused. Pending intents may be older than what the server now
has. **Browser access stays off until authorization is reconciled, and discovery stays off
until its decisions are.**

1. **Before starting the restored API:** keep the tunnel stopped (`systemctl stop cloudflared`),
   so nobody can reach the browser listener. Remove the servers from `provisioning` (or the
   whole section). **Remove `discovery` from the `processing` section**, so no pass follows a
   restored enrollment or a configured target, or decides the backlog, before step 5. Keep a
   copy: its targets are reconciled in step 4 and it is put back in step 5.
2. Start the API. The admin listener is on loopback and works without the tunnel.
3. **Reconcile authorization:**
   - Re-apply every access change made after the backup, from the API's log (grant changes are
     logged by issuer, subject, server key and repository id) or your own records: revocations,
     demotions, transfers, community changes, creator denials. Check with `access list` and
     `access creators list`.
   - Run `access stale <server>` on each server, and revoke what it lists. The discovery
     enrollments it lists are deleted repositories: they are suppressed in step 4.
   - For every repository deleted since the backup, revoke the grants on its id **and turn
     its community mark off**, even if `access stale` doesn't list it: the id may have been
     reused. Community visibility is independent of grants, so revoking grants alone leaves
     it readable by every signed-in person while `auth.community` is on.
   - Pending intents: run `provisioning list --state pending` and check each against the
     server with `access unassigned`, which shows the intent beside the repository. Abandon
     intents that should not continue, and grant ownership by hand where Lore has the
     repository.
   - **If authorization can't be reconciled reliably from the records you have** (for
     example, changes after the backup are missing from the log, or you can't tell which
     repositories were deleted since), keep the tunnel stopped. Browser access stays disabled
     until every grant and community mark has been verified by hand against who should have
     access.
4. **Reconcile discovery decisions, with discovery still off**
   ([below](#reconciling-discovery-decisions-after-a-restore), steps A–E): reduce the history
   since the backup to **one final decision per server key and repository id**, apply every
   final unenrollment and every suppression, reconcile the configured targets in the copy kept
   in step 1, and check the capacity. Enrollment grants no access, but a restored enrollment on
   a deleted or reused id would make reports for the wrong repository, and replaying the
   history in the wrong order would undo an administrator's later decision.
5. **Resume discovery and replay** ([below](#reconciling-discovery-decisions-after-a-restore),
   steps F–H): put the reconciled `discovery` back, restart the API, wait for its first pass,
   enroll only the final eligible enrollments, and verify the states and the capacity.
6. **Only then** start the tunnel again, and enable provisioning. Intents still pending
   continue. One that completes now is decided on creation (enrolled if there is room); an id
   unenrolled in step 4 stays unenrolled. Check `discovery list` again once they have
   completed. (Steps 5 and 6 are independent: resume discovery when its decisions are
   reconciled, the tunnel when authorization is.)

An intent restored with no create counted, whose id Lore now lists, fails `id_taken`. Its
repository is then unassigned; grant ownership by hand after checking where it came from.
LoreHub never takes ownership of a repository it has no record of asking for. A restored
intent *with* a counted create is completed by a listed id (see
[What a counted create proves](#what-a-counted-create-proves)). Step 3 is where you check it.

### Reconciling discovery decisions after a restore

A decision belongs to one repository **identity**: its server key and its repository id.
Never reconcile by name: a name can move to another repository. `discovery list` shows the
server key; log lines name the configured server id, and `lorehub-admin status` shows which
key each server id has.

**Steps A–E run with discovery off** (step 4 above). The commands they use call no Lore server.

**A. Collect every event since the backup.** Each log line carries its time.
- **The restored decisions:** `discovery list`, as of the backup. Also run
  `provisioning list --state complete`. A repository created through LoreHub that `discovery
  list` doesn't show has no decision, and the backlog will decide it in step 5.
- **The administrator's decisions:** "enrolled a repository in automatic discovery" and
  "unenrolled a repository from automatic discovery", by server and repository id. Add any
  you made that your own records hold and the log doesn't.
- **Automatic decisions:**
  - "provisioning: repository created; its requester is its owner": enrolled on creation,
    unless a warning that it is not enrolled follows, or a line saying it waits for the next
    pass.
  - The backlog's log lines. They name the repositories that are not enrolled; the enrolled
    ones are only counted.

  A repository created through LoreHub after the backup has no intent in the restored store.
  Its ownership is reconciled in step 3 (`access unassigned`).
- **Deletions in Lore since the backup**, from your records and from `access stale`, and
  every repository you can't account for.
- **Changes to the `discovery` configuration since the backup**: targets added or removed,
  and names that now name another repository.

**B. Reduce each identity to one final decision.** Sort its events by time. **The last one
wins:**
- If an administrator enrolled a repository after the backup and unenrolled it later, the
  final decision is `unenrolled`.
- If the order was the reverse, the final decision is `enrolled`.

Two overrides take precedence over the events, whatever their order:
- **Deleted.** An id deleted at any time since the backup is **suppressed**, even if an event
  after the deletion enrolled it, because the id may now name another repository.
- **Uncertain.** An identity is **suppressed** in either of these cases:
  - Its record since the backup may be incomplete: a rotated or lost log, or a change with no
    record.
  - You can't tell whether the id still names the repository its decisions were about.

  A suppressed identity is unenrolled in step C. It is enrolled again only once you have
  checked, in Lore and with its owner, that the id names the intended repository. That
  enrollment is a new decision, made in step G.

The other final decisions:
- **`enrolled`**, on an id the server lists, with no override: **eligible**. It is enrolled in
  step G. This includes an identity restored `enrolled` that is still meant to be (`discovery
  enroll` then answers that it already is).
- **`unenrolled`**: unenrolled in step C. Never enrolled in step G.
- **`not_enrolled`** (an automatic decision at the limit): not an enrollment, and not
  replayed. If the restored store has no decision for it, the backlog decides it again in
  step 5 with the room there is then. Unenroll it in step C if it must stay off.
- **No event since the backup:** the restored decision stands.

Write the result down as a table, as in the [example](#worked-example) below, before running
any command. That table is what step H checks against.

**C. Apply every final unenrollment and suppression:**
`lorehub-admin discovery unenroll <server> --repository-id <id>`. For a server no longer
configured, give the server key `discovery list` shows. The command is idempotent.
- It is the only command here: `discovery enroll` is refused while discovery is off
  (`discovery_off`).
- Also unenroll every repository created through LoreHub that has no restored decision and is
  not meant to be enrolled. Otherwise the backlog decides it in step 5.

Check with `discovery list --state unenrolled`.

**D. Reconcile the configured targets** in the copy of `discovery` kept in step 1. **The
configuration takes precedence over an unenrollment:** a configured target follows its
repository by name whatever its enrollment says, and takes a slot of the limit.
- **Start from the targets the administrator intends now.** Re-apply the target changes made
  since the backup. A configuration restored with `config-backup.sh` holds the targets as of
  that backup.
- **Targets for repositories that must stay off.** If a target names a repository whose final
  decision is `unenrolled` or suppressed, remove the target. If you keep it, record that you
  did so deliberately: discovery follows that repository anyway.
- **Targets for deleted or doubtful names.** Remove every target that names a repository
  deleted since the backup, or a name that may now name another repository. The next
  repository created under that name would be followed.

**E. Check the capacity before resuming.** Add up:
- the configured targets;
- the eligible enrollments that no configured target follows;
- the repositories created through LoreHub that you leave to the backlog.

The total must not exceed 100 (`MAX_DISCOVERY_TARGETS`). If it does, decide now which to
leave out, record the choice, and either unenroll them (step C) or remove targets (step D).
Don't let the order of the replay or the backlog choose for you.

**Steps F–H run with discovery on** (step 5 above).

**F. Resume.** Put the reconciled `discovery` back and restart the API. Wait for the first
pass to end. `lorehub-admin status` then shows at least one pass, and `capacity.resolved:
true`. Until then, the configured targets' credit isn't known.

**G. Replay the final eligible enrollments**, and nothing else:
`lorehub-admin discovery enroll <server id> --repository-id <id>`, one per eligible identity.
This includes the suppressed identities you have since verified. Don't replay the history
event by event.
- `enrolled`, or already enrolled: done.
- **`discovery_full`** (nothing is written): see [Capacity refusal](#capacity-refusal).
- **`repository_not_found`**: the server no longer lists the id. Treat it as deleted:
  `discovery unenroll` it, and correct the table.

**H. Verify** against the table.
- **`discovery list`:**
  - Every eligible identity is `enrolled`.
  - Every final `unenrolled` and suppressed identity is `unenrolled`.
  - No other `enrolled` row exists. If the backlog enrolled a repository the table doesn't
    intend, unenroll it.
- **`capacity`:**
  - `resolved: true`, `overLimit: 0`, and `free` at least 0.
  - `undecided: 0`, or the number you left to the backlog that it can't place yet.
- **`lorehub-admin status`:**
  - No `over_limit` or `unknown_server` notice.
  - Every enrolled repository's branch is `current`, `behind` or `empty`, not
    `failed` / `repository_not_found`.

#### Capacity refusal

`discovery enroll` refused with `discovery_full` writes nothing. Handle it in this order:
1. **The message says not every configured target has been listed yet.** Wait for the next
   pass, then retry.
2. **An enrollment the table doesn't intend takes a slot,** usually one the backlog decided in
   the first pass. Compare `discovery list --state enrolled` with the table, unenroll the extra
   one, and retry.
3. **The table itself doesn't fit,** for example because a configured name now names another
   repository, so a credit you counted in step E is gone. Choose deliberately what to leave
   out: unenroll an enrollment, or remove a target and restart. Record the choice, then retry.

Don't retry in a loop hoping for room. A refused enrollment stays unfollowed, and its
repository gets no automatic reports until you resolve the refusal.

#### Worked example

A backup was taken on Monday at 02:00, and the job store was restored from it on Tuesday. The
server id is `studio`, and the ids are shortened. The configuration has two targets,
`main-game` and `tools`.

| Repository (id) | Restored (Mon 02:00) | Since the backup, in time order | Final decision | Step 4 (discovery off) | Step 5 (discovery on) |
|---|---|---|---|---|---|
| `art-tests` (`a1…`) | no decision (not created through LoreHub) | 10:05 admin enroll; 14:20 admin unenroll | `unenrolled` | `discovery unenroll studio --repository-id a1…` | nothing |
| `levels` (`b2…`) | `unenrolled` | 11:00 admin enroll | `enrolled`, eligible | nothing | `discovery enroll studio --repository-id b2…` |
| `prototype` (`c3…`) | `enrolled` | 12:00 admin unenroll; 12:05 deleted in Lore | suppressed (deleted) | `discovery unenroll studio --repository-id c3…` | nothing: a repository later created with this id needs its own, checked decision |
| `audio` (`d4…`) | none: created through LoreHub at 13:00, so not in the restored store | 13:00 enrolled on creation; 15:00 admin unenroll; 16:30 admin enroll | `enrolled`, eligible | its ownership is reconciled in step 3 (`access unassigned`) | `discovery enroll studio --repository-id d4…` |
| `vfx` (`e5…`) | `enrolled` | its owner asked on Monday to stop reports; no unenroll in the log | suppressed (uncertain) | `discovery unenroll studio --repository-id e5…` | enroll only once the owner confirms |
| `tools` (`f6…`) | `enrolled`, covered by the target `tools` | 18:30 admin unenroll | `unenrolled` | unenroll it, and remove the target `tools` from the copy of `discovery` (step D) | nothing |

**Capacity (step E):**
- 1 configured target, `main-game`.
- 2 eligible enrollments, `levels` and `audio`.
- 40 enrollments with no event since the backup, still `enrolled`.

That is 43 of 100, so no refusal is expected.

**Expected `discovery list` after step 5:**
- `levels` and `audio` are `enrolled` (`decidedBy: admin`).
- `art-tests`, `prototype`, `vfx` and `tools` are `unenrolled`.
- The 40 others are as restored.

The earlier procedure re-applied every unenrollment and then replayed every enrollment. It
would have ended with `art-tests` enrolled, against the administrator's last decision. It would
also have left the configured target following `tools`, because the configuration takes
precedence over the unenrollment.

This procedure is partly covered by
[apps/api/test/discovery-enrollment.test.ts](../apps/api/test/discovery-enrollment.test.ts):
- an unenrollment made with discovery off holds when discovery resumes, in the backlog and in
  passes;
- an enrollment on a removed server is unenrolled by its key;
- the decisions survive a restart.

The chronological reduction in steps A–E is done by hand from records, and no automated test
covers it.

## Verification

- **Unit and integration tests** (no Lore server):
  - [packages/jobs-sqlite/test/provisioning.test.ts](../packages/jobs-sqlite/test/provisioning.test.ts):
    migration 6, creators, end-once, limits, id choice;
  - [apps/api/test/provisioning.test.ts](../apps/api/test/provisioning.test.ts): the API with a
    fake Lore whose create calls the test settles by hand;
  - [apps/cli/test/admin.test.ts](../apps/cli/test/admin.test.ts) and
    [apps/web/test/provisioning.test.ts](../apps/web/test/provisioning.test.ts).
- **Disposable Lore 0.15.0 server** (Windows build, loopback, 2026-12-08). Checked against the
  real API with a synthetic Access issuer and separate read and provisioning tokens:
  - first creation by a person with no grants (201, owner, private to others);
  - a person who may not create is refused;
  - a duplicate name gives 409 `name_taken` with no grant;
  - names are case-sensitive;
  - a repeated native create with the same id and name returns the same repository;
  - a crashed intent is finished by recovery after a restart (API up in 60 ms, intent complete
    0.3 s later);
  - no token appears in the API's log.

  The persistent pilot server was not used.
- **S3 on a disposable Lore 0.15.0 server** (Windows build, loopback, 2026-12-09), real API and
  LoreHub's own Lore client: a created repository is enrolled (201, `automaticReports: "on"`),
  shows `empty` before its first push, and both revisions of its first push are enqueued
  without a configuration change or a restart. An unenrolled repository's push is not
  enqueued, the decision survives a restart, and re-enrolling continues from its checkpoint.
  The limit, concurrency, rename and replacement are covered by the tests
  ([apps/api/test/discovery-enrollment.test.ts](../apps/api/test/discovery-enrollment.test.ts),
  [apps/api/test/processing/discovery.test.ts](../apps/api/test/processing/discovery.test.ts),
  [packages/jobs-sqlite/test/enrollment.test.ts](../packages/jobs-sqlite/test/enrollment.test.ts)).

## Limitations

- Lore's authorization is unchanged (Tier 1). Team tokens can still create repositories
  directly, and those appear unassigned in LoreHub. They are not enrolled in discovery
  automatically; the administrator can enroll them by id. Native per-repository authorization
  is S4.
- Names are unique per server, not per person. A name in use, or pending in LoreHub, is refused.
- The 24-hour budget doesn't bound how long an intent can stay pending while its server is
  unreachable.
- Single flight relies on one API process per data directory, which is already enforced.
- Deleting a repository through LoreHub is not offered.
