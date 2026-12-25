# Operating LoreHub on one Ubuntu host

How to run LoreHub for a small private team: service users, systemd containment, resource limits,
authenticated least-privilege Lore access over TLS, backup and restore, and the day-to-day
start, stop, recovery and deployment steps. Roadmap item 4 (operational readiness).

**Human access:** people sign in through Cloudflare Access (Google) and reach the UI through a
Cloudflare Tunnel. The API verifies every request's Access token and reads only the repositories
granted to that person ([access-control.md](access-control.md)). This was set up and verified
on the pilot with a real Cloudflare team on 2026-12-07. Without it (`auth.mode` `development`),
use SSH port forwarding, and only for people who may read every configured repository. Every
LoreHub listener binds loopback, and nothing here opens a network port: `cloudflared` connects
out to Cloudflare. Read [Security boundaries](#security-boundaries) before giving anyone
access.

**Moving to Docker Compose:** the supported distribution is now one Docker Compose project
([operations-compose.md](operations-compose.md)). To move this installation there without losing
data or credentials, follow [migration-compose.md](migration-compose.md).

## Layout

| What | Where | Owner, mode |
|---|---|---|
| Checkout (read-only to the services) | `/opt/lorehub/app` | root, 0755 |
| Node 22.x (22.23.5 tested) | `/opt/lorehub/node` | root, 0755 |
| API configuration directory | `/etc/lorehub` | root, 0711 (the runner's user reads `lore-ca.pem` by name, lists nothing) |
| API configuration | `/etc/lorehub/lorehub.config.json` | root:lorehub, 0640 |
| API's Lore token | `/etc/lorehub/lore.token` | lorehub, 0600 |
| Private CA of the Lore server (public) | `/etc/lorehub/lore-ca.pem` | root, 0644 |
| API state: job store, browser clones, admin token, reports | `/var/lib/lorehub/{data,reports}` | lorehub, 0700 |
| Runner configuration and tokens | `/etc/lorehub-runner/{runner.config.json,runner.token,lore.token}` | directory root:lorehub-runner 0750; configuration root:lorehub-runner 0640; tokens lorehub-runner 0600 |
| Runner work root | `/var/lib/lorehub-runner/work` | lorehub-runner, 0700 |
| Issuer private key | `/etc/lore-issuer/issuer-key.pem` | root, 0600 |
| Issuer public keys | `/etc/lore-issuer/public/` | root, 0755 |
| Team members' tokens, until handed over | `/root/lore-tokens/` | root, 0700; tokens 0600 |

Example files: [deploy/lorehub.config.example.json](../deploy/lorehub.config.example.json),
[deploy/runner.config.example.json](../deploy/runner.config.example.json), units in
[deploy/systemd/](../deploy/systemd/), and the Lore server additions in
[deploy/lore/local.toml.auth-example](../deploy/lore/local.toml.auth-example).

Two Unix users for the services. Create each as a dedicated system user with no login shell
(`useradd --system --shell /usr/sbin/nologin`) and never give either to a person. (The pilot
host reused an existing `lorehub` account that has a login; a new installation should not.)

- **`lorehub`** runs the API: browsing, reports, the job queue and discovery.
- **`lorehub-runner`** runs the runner and its workers. This is profile B ([runner.md](runner.md)).
  The runner cannot read the API's job store, report store or admin token: the API refuses to
  start unless those directories are 0700 and owned by `lorehub`. Workers parse untrusted asset
  bytes, so they get the least.

Profile A (the API supervising a runner as its own user) stays a development and sandbox mode.

## Services

| Unit | Runs | Listens |
|---|---|---|
| `lore-issuer.service` | [scripts/ops/lore-issuer.ts](../scripts/ops/lore-issuer.ts): serves the issuer's public keys to the Lore server | 127.0.0.1:41340 |
| `loreserver.service` | the Lore server (Epic's; configured as below) | 41337 (QUIC and gRPC, TLS), 41339 (HTTP health) |
| `lorehub-api.service` | `apps/api/src/main.ts` | 127.0.0.1:4300 (browser/API), 4301 (runner), 4302 (admin); 4303 (builder) only with [game builds](builds.md) |
| `lorehub-runner.service` | `apps/runner/src/main.ts` | none (calls 4301) |
| `cloudflared.service` (with Cloudflare Access only) | Cloudflare's tunnel connector, installed by the command the dashboard gives ([access-control.md](access-control.md#setting-up-cloudflare)) | none: outbound to Cloudflare, forwards to 127.0.0.1:4300 only |

**Start order:** issuer → Lore → API → runner. `After=`/`Before=` express this; a runner that
starts before the API backs off and retries.

### Start, stop, status

```sh
sudo systemctl start lore-issuer loreserver lorehub-api lorehub-runner
sudo systemctl stop lorehub-runner lorehub-api          # runner first: it finishes or abandons its attempt
systemctl status lorehub-api lorehub-runner
journalctl -u lorehub-api -u lorehub-runner --since -1h
sudo -u lorehub env LOREHUB_CONFIG=/etc/lorehub/lorehub.config.json \
  /opt/lorehub/node/bin/node --experimental-strip-types --no-warnings /opt/lorehub/app/apps/cli/src/lorehub-admin.ts status
```

**Stopping.** SIGTERM drains. The API ends its listeners and lets work in flight finish, up to
`TimeoutStopSec`. The runner stops its worker's whole tree. A job running when the runner stops
is retried after its lease expires (docs/processing.md). Killing a unit outright is safe: the next
start runs recovery (R1, R0, R2). The cost is redone work, not lost or half-published reports.

**Exits that need an operator.** These are not restarted (`RestartPreventExitStatus`). Read
the journal, fix the cause, then start the unit again.

| Unit | Exit codes | Cause |
|---|---|---|
| API | 2 | refused configuration, or unreadable Lore token |
| Runner | 2, 3, 4 | bad configuration or token, refused work root, or a worker that survived a kill |

### Recovery

| Symptom | Do |
|---|---|
| API won't start: "data directory is locked" | Another API still runs, or one was killed hard. Make sure no API process is alive (`systemctl status`, `pgrep -u lorehub node`), then remove the stale lock as docs/browser-api.md describes. Locks fail closed by design. |
| API refuses: directory mode or owner | `chown -R lorehub:lorehub /var/lib/lorehub && chmod 0700 /var/lib/lorehub/{data,reports}` |
| Lore calls fail with code 16 / 17 | 16: no token reached Lore (check `loreAccessTokenFile`). 17: the token is not authorized: expired, wrong audience, issuer key replaced, or missing `read`. Re-mint ([below](#lore-authentication)). |
| Lore calls fail with code 28 over `lores://` | TLS: the CA in `SSL_CERT_FILE` does not sign the server's certificate, or the certificate lacks the host/IP you connect to. |
| Disk short | The runner claims nothing below `minFreeMiB` (2 GiB). Free space; the browser's clones in `/var/lib/lorehub/data` can be deleted with the API stopped (rebuilt on demand). |
| A job stuck or failing | `lorehub-admin status`, `jobs`, `cancel <id>`, `replace <id>` (docs/processing.md). |
| Reports refused with `forbidden_content` before the fix for #72 | The check also refused ordinary paths such as `TMP Settings.asset`. On the fixed version: `lorehub-admin jobs --state failed`, then `lorehub-admin retry <id>` for each. For the same reason, a report stored before the fix can lack a Blueprint graph ("withheld: they contain text the server does not publish") or a file's details: `lorehub-admin replace <id>` makes it again. |

## Deploying a new version

```sh
sudo systemctl stop lorehub-runner lorehub-api
cd /opt/lorehub/app && sudo git fetch origin && sudo git checkout <reviewed commit>
sudo -u <builder> npm ci && npm run web:build      # or copy a dist built elsewhere into apps/web/dist
sudo systemctl start lorehub-api lorehub-runner
```

The API reads the web build only at start. When the new version keeps the processor version
(`PROCESSOR_VERSION` in `packages/report-store/src/key.ts`), nothing else changes. When it
changes it, follow [Upgrading the processor version](#upgrading-the-processor-version) instead.

**A version that adds a job store migration** (for example migration 5, grant roles, self-service
S1) migrates the store at the API's first start, and an older API then refuses the store. Take
`scripts/ops/backup.sh <dest>` first; the way back is that backup ([Rollback](#rollback)).
Migration 5 keeps every grant as `read` and makes no owner, so nobody's access changes. To let
owners change collaborators, add `auth.publicOrigin` (the https hostname the tunnel publishes) to
the configuration ([access-control.md](access-control.md#owners-and-collaborators)); without it
those changes are refused and everything else works as before.

### Upgrading the processor version

A report is stored under its processor version (`<version>.json`). The API serves its own
version's report, or else the report of an older version it lists as compatible
(`COMPATIBLE_PROCESSOR_VERSIONS` in `packages/report-store/src/key.ts`). Reports of any other
version **are not served**: the revision page shows the report as missing and says that a report
from another version exists (`otherProcessorVersions`). Old reports stay on disk, untouched.
Nothing regenerates them automatically.

- **Version 3 (graph views).** Version 3 adds optional Blueprint graph views to stored reports
  (`graphViews`, [report-api.md](report-api.md#graph-views)); the semantic content is unchanged.
  Version 2 is compatible: a version-3 API serves a revision's version-2 report until a
  version-3 one exists. Its summary has no `graphViews` counts and the graph routes answer
  `graph_view_missing` / `no_views_in_report`. The job and runner steps below still apply: a
  version-3 API refuses version-2 runners, and version-2 jobs are never claimed.
- **Version 4 (Godot text scenes and resources).** Version 4 registers `godot-diff`
  ([godot-diff.md](godot-diff.md)): a changed `.tscn` or `.tres` file, `no_handler` before, is
  now compared. Nothing else changes, Unreal included. Versions 3 and 2 stay compatible for
  every revision without such a file: a version-4 API serves their reports as before. A
  version-3 or version-2 report that has a `.tscn` / `.tres` file left `no_handler` is not
  served (`servableAsCurrent` in `packages/report-store/src/key.ts`): the page shows that a
  report of another version exists, which means regeneration is needed. Regenerate only the
  revisions you choose (`lorehub-admin enqueue` / `replace`); discovery checkpoints are not
  reset, and nothing is regenerated or deleted automatically. The job and runner steps below
  apply: stop every version-3 runner and drain or cancel version-3 jobs first.
- **Version 5 (Unity text-serialized assets).** Version 5 registers `unity-diff`
  ([unity-diff.md](unity-diff.md)): a changed `.unity`, `.prefab`, `.asset` or `.mat` file,
  `no_handler` before, is now compared. Nothing else changes, Unreal and Godot included.
  Versions 4, 3 and 2 stay compatible for every revision without such a file left
  `no_handler`: a version-5 API serves their reports as before (the newest compatible version
  first). An older report with a `.unity` / `.prefab` / `.asset` / `.mat` file left
  `no_handler` is not served, nor (as under version 4) a version-3 or version-2 report with a
  `.tscn` / `.tres` file left `no_handler`; the page shows that a report of another version
  exists. This is conservative: binary `.asset` files were `no_handler` too, so their revisions
  also need regenerating to be shown, and then show `unsupported`. Regenerate only the revisions
  you choose (`lorehub-admin enqueue` / `replace`); discovery checkpoints are not reset, and
  nothing is regenerated or deleted automatically. The job and runner steps below apply: stop
  every version-4 runner and drain or cancel version-4 jobs first.
- **Version 6 (parser correctness, G1.5 PR 1).** Version 6 fixes parsers
  ([unity-diff.md](unity-diff.md), [godot-diff.md](godot-diff.md#tile-maps-tilemaplayertile_map_data)):
  `unity-diff` reads quoted values whose closing quote is at column 0 and nested sequences,
  which failed whole files before; a partial Unity file with no listed change is worded
  differently; `godot-diff` decodes a `TileMapLayer`'s `tile_map_data` into cells. Nothing else
  changes, Unreal included. Versions 5, 4, 3 and 2 stay compatible, except a report with a file
  that version 6 would show differently, read from stored fields only: a `unity-diff`
  `handler_error`, a `unity-diff` partial result with no change, or a `godot-diff` result with a
  `tile_map_data` change or with changes it did not keep (`omittedChanges`); the version 4 and 5
  `no_handler` rules still apply. Such reports are not served and the page shows that a report
  of another version exists. Regenerate only the revisions you choose; the job and runner steps
  below apply: stop every version-5 runner and drain or cancel version-5 jobs first.
- **Version 7 (limitations and change records, G1.5 PR 2).** Version 7 adds typed
  `limitations` to a semantic file's stored output and optional change `records` beside it
  ([report-api.md](report-api.md#limitations-and-records)). Every existing field keeps its value
  and meaning, so every version-6 report is served as it is: its files read as records state
  `legacy` and without limitations, which shows every partial file as incomplete. Versions 5, 4,
  3 and 2 keep the rules above. The design plans one coordinated regeneration after this
  version is deployed (owner-controlled, `lorehub-admin enqueue`); nothing is regenerated
  automatically. The job and runner steps below apply: stop every version-6 runner and drain or
  cancel version-6 jobs first.
- **Version 8 (`project.godot`, G1.5 PR 4a).** `godot-diff` now also compares `project.godot`
  ([godot-diff.md](godot-diff.md#project-settings-projectgodot)): a changed `project.godot`,
  `no_handler` before, is now compared. Nothing else changes. Versions 7 and 6 stay compatible
  for every revision without such a file left `no_handler`; versions 5 to 2 keep the rules above,
  plus the same `project.godot` rule. A report with a changed `project.godot` left `no_handler`
  is not served, and the page shows that a report of another version exists. The new file also
  counts toward `maxHandledFiles`, as any compared file does. Regenerate only the revisions you
  choose; the job and runner steps below apply: stop every version-7 runner and drain or cancel
  version-7 jobs first.
- **Version 9 (Unreal config files, G1.5 PR 4b).** A new handler, `unreal-config-diff`
  ([unreal-config-diff.md](unreal-config-diff.md)), compares `.ini` files under a directory named
  `Config` (`Config/DefaultEngine.ini`, `Config/Windows/…`, `Plugins/X/Config/…`,
  `Saved/Config/…`): such a changed file, `no_handler` before, is now compared. Nothing else
  changes. Versions 8, 7 and 6 stay compatible for every revision without such a file left
  `no_handler` (7 and 6 keep the `project.godot` rule); versions 5 to 2 keep the rules above, plus
  the same config rule. A report with a changed config file left `no_handler` is not served, and
  the page shows that a report of another version exists. The new files count toward
  `maxHandledFiles`, as any compared file does. Regenerate only the revisions you choose; the job
  and runner steps below apply: stop every version-8 runner and drain or cancel version-8 jobs
  first.
- **Version 10 (Unity animation clips and animator controllers, G1.5 PR 4c).** `unity-diff`
  ([unity-diff.md](unity-diff.md#animation-clips-and-animator-controllers)) also compares `.anim`
  and `.controller` files: such a changed file, `no_handler` before, is now compared. Any Unity file
  holding an animation object (a clip, controller, state, transition or blend tree), as its main
  object or as a subasset of a `.asset`, prefab or scene, is now compared and checked curve by curve
  and state by state instead of as whole lists. An older report records only the class of a file's
  main object and its number of documents, so it cannot show that a file held no such subasset
  (R60-1). A report of version 9 to 2 is therefore served as current only when each of its
  unity-diff files is shown free of them: on each side one document of a recorded class that is not
  an animation class (a scene, prefab or material is named by its extension, not its document), no
  document, or a side that could not be read. A revision with a scene, prefab or multi-object
  `.asset` change is not served: in the G1.4 Unity replay, 43 of 60 earlier reports. Versions 8 to
  6 keep their config and `project.godot` rules and versions 5 to 2 the rules above. Such a report
  stays on disk, is not served, and the page shows that a report of another version exists. The new files count toward `maxHandledFiles`, as any
  compared file does. Regenerate only the revisions you choose; the job and runner steps below
  apply: stop every version-9 runner and drain or cancel version-9 jobs first.
- **Version 11 (Unity build scene list, W5).** `unity-diff`
  ([unity-diff.md](unity-diff.md#build-scene-list)) compares the scenes of
  `ProjectSettings/EditorBuildSettings.asset` one by one instead of as one whole list. Nothing else
  changes. Every version-10 report is served as current unless `unity-diff` compared such a file in it
  (by its path, or by the recorded class `EditorBuildSettings`); versions 9 to 2 keep the rules above,
  plus the same one. Such a report stays on disk, is not served, and the page shows that a report of
  another version exists. Regenerate only the revisions you choose; the job and runner steps below
  apply: stop every version-10 runner and drain or cancel version-10 jobs first.
- **Version 12 (folders renamed only in letter case, issue #80).** When only the letter case of a
  folder's name changed (`props` to `Props`), the report now lists every file in it as moved
  ([lore-sdk-browsing.md](lore-sdk-browsing.md#folder-case)). Before, it listed only the files whose
  content changed too, and those without their previous path. Nothing else changes. Every version-11
  report is served as current unless its warnings hold the entry of such a folder
  (`…: directory moved from …`); versions 10 to 2 keep the rules above, plus the same one. Such a
  report stays on disk, is not served, and the page shows that a report of another version exists.
  Regenerate only the revisions you choose; the job and runner steps below apply: stop every
  version-11 runner and drain or cancel version-11 jobs first.
- **Version 13 (Unity prefab parts, #78 and #81).** `unity-diff`
  ([unity-diff.md](unity-diff.md#identity-and-matching)) compares the fields Unity writes on a stripped
  `MonoBehaviour` instead of calling the file incomplete, and an added or removed prefab override that
  sets a reference shows that reference instead of an empty text. The record of an added or removed
  object also names the object that holds it. Nothing else changes for files that Unity wrote. Every
  version-11 report is served as current unless it has a Unity file that is partial because of a
  placeholder's fields, or a prefab override added or removed with an empty value; versions 10 to 2 keep
  the rules above, plus the same one (before version 7, any partial Unity file, because its reasons were
  not stored as types). A version-11 report that is served lists its new objects one by one instead of
  as a tree. A report that is not served stays on disk, and the page shows that a report of another
  version exists. Regenerate only the revisions you choose; the job and runner steps below apply: stop
  every version-11 runner and drain or cancel version-11 jobs first.
- **Version 14 (Unreal correctness: pins, widgets, large levels).** `uasset-diff`
  ([format-support.md](format-support.md)) tells three things differently: an input pin that gained or
  lost its connection is one change between its default and what is linked to it; the widgets and
  animations of a Widget Blueprint are matched by name, and its compiled copy lists only what it has
  differently; and a level or other generic result with more than 1,000 changes keeps edits to
  existing objects before added and removed objects, and says what kinds of change it left out.
  Nothing else changes. Every version-11 report is served as current unless it has an Unreal file one
  of these may concern, read from stored fields only: a result that did not keep every change
  (`omittedChanges`); a Blueprint with a changed link or pin default, or with an added or removed node
  that had links; a Widget Blueprint with a change in its widgets or animations or in their compiled
  copy; a Blueprint that was not read in full. Versions 10 to 2 keep the rules above, plus the same
  one. Such a report stays on disk, is not served, and the page shows that a report of another version
  exists. Regenerate only the revisions you choose; the job and runner steps below apply: stop every
  runner of an older version and drain or cancel its jobs first.
- **Version 15 (long values and typed reasons, #73 and #77).** The two sides of a changed value that
  is too long to show whole are cut around their first difference; before, each was cut from its
  start, where two different values can read the same. The removed and the added row of an edited
  Unreal config entry are cut in the same way. `unity-diff` compares quality levels
  ([unity-diff.md](unity-diff.md#quality-levels)) and `godot-diff` Godot 3's script classes
  ([godot-diff.md](godot-diff.md#project-settings-projectgodot)) entry by entry instead of as one such
  value. Why a file was not compared is stored as a typed code; the API reads the same from the fixed
  sentence in an older report, so that needs no regeneration. Nothing else changes. Every version-11
  report is served as current unless one of its changed values is cut elsewhere now, or is one of
  those two lists: read from the two stored values, never from a row's text. Versions 10 to 2 keep the
  rules above, plus the same one. Of 685 version-11 reports of 13 public game projects, 34 are not
  served. Such a report stays on disk, and the page shows that a report of another version exists.
  Regenerate only the revisions you choose; the job and runner steps below apply: stop every
  version-11 runner and drain or cancel version-11 jobs first.

A job's key holds the processor version too, and a runner claims only jobs of its own version.
Jobs left unfinished by the older version are therefore never claimed after the upgrade:
`lorehub-admin status` lists them (`otherProcessorVersionJobs`: the `total`, the counts by state,
and at most 50 of them) and says so on stderr, and the API logs a warning at start.

**Mixed versions do not stop by themselves.** The refusal works in one direction only, and only
from processor version 2 on:

| API | Runner | What happens |
|---|---|---|
| 2 | 1 (built before version 2) | The API answers the claim 409 `processor_version_mismatch`. A version-1 runner does not know that answer: it logs it and claims again with backoff (up to 30 s), forever. It never exits 3. |
| 1 | 2 | A version-1 API does not check the version: it answers 204 (nothing to claim) for as long as no version-2 job exists, which is always. The runner waits forever. |
| 2 or later | another version, built from version 2 on | The API answers 409 and the runner exits 3 (refused; a supervised runner is held). |

So every runner of the old version, the supervised one and any started separately or on another
host (profile B), is stopped by hand before the new API starts, and upgraded with it.

1. **Pause discovery**, with the old version still running: remove the `discovery` key from the
   `processing` section of the configuration and restart the API. Its checkpoints stay in the
   job store.
2. **Drain or cancel.** Wait until `lorehub-admin status` shows no `queued`, `running` or
   `publishing` job, or cancel the ones you do not want to wait for (`lorehub-admin cancel <id>`).
3. **Stop every runner, then the API**: `systemctl stop lorehub-runner lorehub-api`, and each
   runner started any other way or on another host. Check that no runner process of the old
   version is left (`systemctl status`, `ps`), because nothing will stop one later.
4. **Back up** (`scripts/ops/backup.sh <dest>`) and **upgrade** the API and every runner to the
   same reviewed commit, as in [Deploying a new version](#deploying-a-new-version).
5. **Start the API alone**, discovery still off, and check `lorehub-admin status`:
   `processorVersion` is the new one, and `otherProcessorVersionJobs.total` is **0**. If it is
   not, cancel every job it counts. The status lists only the first 50; `lorehub-admin jobs
   --state queued --limit 1000` (and `running`, `publishing`) lists every job with its key's
   `processorVersion`. A job with `leaseActive: true` means a runner of the old version may still be
   working on it: find and stop that runner first (step 3). Repeat until the total is 0.
6. **Start the runners** of the new version.
7. **Restore discovery** only now: put the `discovery` key back and restart the API. Its first
   pass reads back to the kept checkpoints, so revisions pushed meanwhile are enqueued under the
   new version. Revisions discovery had already passed are not enqueued again. Repositories
   created through LoreHub while discovery was off have no enrollment decision; the start
   decides them once, oldest first, within the shared limit (the log says how many did not fit;
   [discovery.md](discovery.md#enrolled-repositories)).
8. **Regenerate chosen revisions only**, by hand: `lorehub-admin enqueue <server> <repository>
   <revision>` enqueues a job under the new version. `lorehub-admin replace <id>` does not help
   here: it reruns that job's own key, which keeps the old version.

### Upgrading an installation from before access control

An installation made before repository grants (item 4, D031) needs three changes, or the new
API refuses to start (exit 2) or runs without the F076 guard:

1. **Back up first**, as `lorehub`, with the old version still running:
   `scripts/ops/backup.sh <dest>`. The new API migrates the job store (migration 4: principals,
   grants, community marks; migration 5: grant roles) at its first start, and an older API refuses a newer store. The
   way back is this backup ([Rollback](#rollback)). As root, also keep a copy of the current
   configuration (`cp -p /etc/lorehub/lorehub.config.json /etc/lorehub/lorehub.config.json.pre-auth`):
   an older API refuses the `auth` key.
2. **Add `auth` to the API's configuration.** It has no default. Until Cloudflare is set up, keep
   the SSH-only interim with `"auth": { "mode": "development" }` (the API warns at every start).
   Switch to `cloudflare-access` later ([access-control.md](access-control.md#setting-up-cloudflare)).
3. **Reinstall the units** from `deploy/systemd/` (`lorehub-api.service` gained
   `UnsetEnvironment=LOREHUB_TEST_FAULT`), then `systemctl daemon-reload`.

Then, as root:

```sh
systemctl stop lorehub-runner lorehub-api
cd /opt/lorehub/app && git fetch origin && git checkout --detach <reviewed commit>
npm ci --ignore-scripts --no-audit --no-fund       # adds jose, the token verifier
# web build: build it here, or unpack a dist built from the same commit into apps/web/dist
install -m 0644 deploy/systemd/lorehub-api.service deploy/systemd/lorehub-runner.service /etc/systemd/system/
systemctl daemon-reload
systemctl start lorehub-api lorehub-runner
journalctl -u lorehub-api --since -2min           # the development-mode warning, and no exit 2
```

Check with `lorehub-admin status` (discovery, the supervised runner and Lore calls) and open the
UI over the SSH forward. The first discovery scan after the upgrade finds nothing new: the
checkpoints are kept.

### Rollback

To a build from before access control, as root, in this order:

1. **Disconnect the tunnel first**: `systemctl stop cloudflared && systemctl disable cloudflared`
   (or delete the public hostname's route in the dashboard). An older build checks no
   Cloudflare token and has no repository grants, so behind the tunnel it would show every
   repository to anyone Cloudflare lets through. It goes back to the SSH-only interim.
2. Stop both units. Check out the previous commit, then reinstall *its* dependencies
   (`npm ci --ignore-scripts --no-audit --no-fund` at that commit), its web build (built or
   unpacked from the same commit) and its units (`install` them from `deploy/systemd/`, then
   `systemctl daemon-reload`).
3. Restore the configuration kept in step 1 of the upgrade (`lorehub.config.json.pre-auth`).
   An older API refuses the `auth` key and exits 2.
4. As `lorehub`, restore the backup taken in step 1 with `scripts/ops/restore.sh <backup>`:
   the old API cannot open the migrated job store. Grants and principals made since are lost
   with it.
5. Start the API and runner, and check `journalctl -u lorehub-api` and `lorehub-admin status`.
   Jobs and reports made after the backup are redone by discovery.

Reconnect the tunnel only after upgrading again to a build with access control configured as
`cloudflare-access`. Never route the tunnel to an API in `development` mode.

## Limits

Host used for the numbers: 8 cores, 11 GiB RAM, single disk. The defaults hold one runner doing
one job at a time beside interactive browsing.

| Limit | Value | Enforced by |
|---|---|---|
| Download per job (PD-10) | 2 GiB (`limits.maxDownloadMiB`) | core, from metadata sizes before each file is read. A file whose two sides don't fit the remainder is `download_limit` ("Not compared", with "The file is over this report's download budget." in its details), and later files still run while they fit. It bounds what is asked for, not network or disk usage. |
| Files compared per job | 500 | core (`file_limit`) |
| File size compared | 64 MiB per side | core (`size_limit`) |
| Wall clock per attempt | 10 min | runner kills the worker's tree |
| Worker JS heap | 1 GiB | `--max-old-space-size` |
| Runner + workers memory | `MemoryHigh=1536M`, `MemoryMax=2G` | cgroup v2 (`lorehub-runner.service`) |
| Runner CPU | `CPUQuota=400%` (half the cores), `Nice=10`, `CPUWeight=50`, idle-ish I/O priority | cgroup / scheduler |
| API memory | `MemoryHigh=768M`, `MemoryMax=1G` | cgroup (`lorehub-api.service`) |
| Tasks, open files | 256 tasks, 4096 files per unit | systemd |
| Concurrency | 1 runner × 1 job; browser: 8 Lore calls running, 32 queued; report reads: 4 queued | runner loop, `limits`, `reportLimits` |
| File downloads from the browser | 1 GiB per file, 4 at once, so up to 4 GiB in `data/tmp` while they are sent (`limits.maxDownloadBytes`, `limits.maxConcurrentDownloads`) | API ([browser-api.md](browser-api.md#large-files)) |
| Free disk to claim | 2 GiB (`minFreeMiB`) | runner, statfs |
| Stored report | 16 MiB | worker, runner, API |

The memory limits are sized from the pilot: a 253-file job added about 550 MB of worker RSS. The
API's browsing stayed at 4–17 ms during that job. Tune `MemoryMax` from `systemctl status`
(memory peak) after real jobs; when the cgroup hits its limit the kernel kills the worker, and the
attempt fails and is retried.

**Disk and network are not hard-bounded.** These grow without a quota:
- the browser's identity-keyed clones in `data/`;
- the report store;
- the Lore server's own store.

The download budget limits the bytes a job asks Lore for, not the network or disk it uses
(Lore's own transfers, clones and caches). Watch `df` and the journal. Retention is out of scope
(roadmap 7b).

## Lore authentication

LoreHub reads Lore with a token that grants **only `read`**. The team's tokens grant `read,write`.
Nothing is granted to an authenticated caller by default.

**How it works** (Lore 0.15, verified on a disposable server; see Evidence below):
- The Lore server verifies each call's JWT. It fetches the signing keys at start from
  `[server.auth.jwk] endpoint`, and it also reads the issuer's OIDC discovery document, which
  `[server.auth.oidc]` requires.
- [scripts/ops/lore-token.ts](../scripts/ops/lore-token.ts) is a minimal issuer. It generates
  one RSA key (`keygen`), the public JWKS and the discovery document, and signs tokens (`mint`).
- [lore-issuer.ts](../scripts/ops/lore-issuer.ts) serves the two public files on loopback.
- LoreHub sends its token as the SDK's `accessToken`: no exchange with an auth service.
  - **API:** browsing and discovery read the token from `loreAccessTokenFile` in the API
    configuration.
  - **Runner:** it reads `loreAccessTokenFile` from its own configuration and hands the token to
    each worker in the worker's IPC job message. The token never appears in an environment,
    argument or file of the worker, and the producer refuses to publish a report that contains it.
  - **Token file checks:** both refuse a file that is not a regular file, other users can read,
    or another user owns.
- **Where a token is sent:** only over `lores://` (verified TLS) or to a `lore://` server on
  loopback. Lore's documentation says `lore://` "sends gRPC requests … access tokens included,
  without TLS". The API and runner refuse to start otherwise.

**Set up** (as root, once):

```sh
N="/opt/lorehub/node/bin/node --experimental-strip-types --no-warnings"
T=/opt/lorehub/app/scripts/ops/lore-token.ts
mkdir -p /etc/lore-issuer && $N $T keygen /etc/lore-issuer --issuer http://127.0.0.1:41340
M="$N $T mint /etc/lore-issuer/issuer-key.pem --issuer http://127.0.0.1:41340 --audience lore"
# LoreHub's API and runner: read only. --out creates the file 0600, owned by --owner, before
# the token is written, then renames it into place; it refuses a directory others can write.
$M --subject lorehub --actions read --days 365 \
  --out /etc/lorehub/lore.token --owner "$(id -u lorehub):$(id -g lorehub)"
$M --subject lorehub-runner --actions read --days 365 \
  --out /etc/lorehub-runner/lore.token --owner "$(id -u lorehub-runner):$(id -g lorehub-runner)"
# Only if repository creation is enabled (docs/repository-provisioning.md): a separate token,
# also read only, used only for create calls.
$M --subject lorehub-provisioner --actions read --days 365 \
  --out /etc/lorehub/lore-provisioner.token --owner "$(id -u lorehub):$(id -g lorehub)"
# A team member: read and write. It is a password: keep it in root's private directory and
# hand it over privately (not by mail or chat in clear), then delete it here.
install -d -m 0700 /root/lore-tokens
$M --subject alice --actions read,write --days 90 --out /root/lore-tokens/alice.token
```

Never redirect `mint` output into a file (`> file`): with the usual umask 0022 the file is
readable by everyone until a later `chmod`. `mint` has no stdout output for this reason.

Then add [deploy/lore/local.toml.auth-example](../deploy/lore/local.toml.auth-example) to the
Lore server's `local.toml`, start `lore-issuer`, and restart `loreserver`.

**Team members** use `lores://<host>:41337/<repository>` and set two variables. The CLI also
accepts `--access-token`, but a value on a command line shows in the process list and shell
history.

| Variable | Value |
|---|---|
| `LORE_ACCESS_TOKEN` | their token |
| `SSL_CERT_FILE` | a copy of the CA certificate |

**Rotation and revocation.**
- Tokens expire (`--days`). Re-mint with the same `--out` and `--owner`: the new file is private
  from creation and replaces the old one atomically. Then restart the unit.
- To revoke every token at once, replace the issuer key: run `keygen` into a fresh directory,
  swap it in, restart `lore-issuer` and `loreserver`, and re-mint. A Lore 0.16 server also
  fetches the keys again on its own (`[server.auth.jwk] max_age_seconds`, 600 by default), so it
  refuses the old tokens within about ten minutes even without a restart. If the issuer cannot be
  reached then, the server keeps using the keys it has ([lore-0.16.md](lore-0.16.md)).
- There is no per-token revocation list. Keep expiries short for people.

**Observed on a disposable Lore 0.15.0 server** (Windows build, 2026-12-07):

| Case | Result |
|---|---|
| No token | `Not authenticated` (code 16) for list, clone and LoreHub's clone |
| `read` token | list, clone and LoreHub's `openRevision` and repository list succeed; push is refused (code 17) |
| `read,write` token | create, commit and push succeed |
| Token signed by another key | `Not authorized` (17) |
| Wrong audience | `Not authorized` (17) |
| `baseline_access = "denied"` (the default) | `repository list` returns nothing, even for a writer. LoreHub needs `"reachable"` |
| `[server.auth]` without `[server.auth.oidc]` | the server refuses to start |
| Discovery document missing | the server exits |

## TLS

| Connection | Transport |
|---|---|
| Browser → LoreHub | Cloudflare Access + Tunnel (`cloudflared` to 127.0.0.1:4300, see [access-control.md](access-control.md)), TLS to Cloudflare; or, in development mode only, SSH port forwarding (`ssh -N -L 4300:127.0.0.1:4300 <user>@<host>`). LoreHub opens no network listener. |
| LoreHub → Lore | `lores://`: QUIC and gRPC with the server certificate verified against `SSL_CERT_FILE` (`/etc/lorehub/lore-ca.pem`). `SSL_CERT_FILE` is on the worker and runner environment allow-lists for this reason (a path, not a secret). |
| Team → Lore | `lores://` with the same CA. Once `[server.grpc.certificate]` is set, plain `lore://` clients cannot connect at all (observed). |
| Runner → API, API → issuer | loopback HTTP; no network. |

**Certificates.** A private CA is enough for a private team. Its key stays offline or root-only.
The server certificate needs a `subjectAltName` for every name or IP clients use, for example
`IP:127.0.0.1` for LoreHub and the LAN address for the team.

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1825 \
  -keyout ca.key -out ca.pem -subj "/CN=Lore private CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout server-key.pem -out server.csr -subj "/CN=lore"
printf 'subjectAltName=IP:127.0.0.1,IP:<LAN address>\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n' > ext.cnf
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 825 -out server.pem -extfile ext.cnf
cat server.pem ca.pem > server-chain.pem
```

What was observed:
- A `lores://` client trusting the CA through `SSL_CERT_FILE` connects.
- Without it, the client refuses: "Disconnected from server" (28).

That covers the Lore CLI and LoreHub's SDK, on Windows (disposable server) and on Ubuntu
(target smoke).

**Changing `lore://` to `lores://` changes the server key** (the scheme is part of the canonical
URL). Reports and discovery checkpoints made under the old URL stay on disk but belong to a
different server key. Plan the switch before real data accumulates. For a pilot, regenerating
is simplest.

## Backup and restore

What to back up:

| Data | How |
|---|---|
| Job store and report store | [scripts/ops/backup.sh](../scripts/ops/backup.sh) `<dest>`, as `lorehub`, while the API runs: `lorehub-jobs backup` (SQLite `VACUUM INTO`, 0600) plus a tar of `reports/`, with SHA256SUMS |
| Lore repositories | a snapshot of the Lore server's store, taken with the server stopped ([below](#lore-server-backup-and-restore)) |
| `/etc/lorehub*`, `/etc/lore-issuer`, the Lore server's configuration and TLS key, the unit files | [scripts/ops/config-backup.sh](../scripts/ops/config-backup.sh), as root ([below](#lore-server-backup-and-restore)). Without the issuer key every token must be re-minted, and without the CA key every certificate re-issued. |
| Browser clones in `data/` | not needed: rebuilt on demand |

The backup is **not atomic across the two stores**: a report published between the job store
copy and the archive can be in one and not the other (reconciliation repairs that). It does not
include the Lore server's data, configuration or keys: those are the two backups in
[Lore server backup and restore](#lore-server-backup-and-restore).

No LoreHub backup runs by itself: run `backup.sh` from root's or `lorehub`'s scheduler (cron or
a systemd timer) next to the Lore backup, before every upgrade, and keep a copy off the host.

**Restore** with [scripts/ops/restore.sh](../scripts/ops/restore.sh) `<backup> [state dir]`, as
`lorehub`, with the API stopped. A restored job store holds grants and discovery enrollments as
of the backup: **before starting the API on it, take `discovery` out of the configuration**
(and keep the tunnel stopped and provisioning off), and follow
[repository-provisioning.md, Backup and restore](repository-provisioning.md#backup-and-restore)
before turning them back on. Discovery is resumed only after its decisions have been reduced to
one final decision per server key and repository id, and its configured targets reconciled
([Reconciling discovery decisions after a restore](repository-provisioning.md#reconciling-discovery-decisions-after-a-restore)).
It runs
[apps/cli/src/lorehub-restore.ts](../apps/cli/src/lorehub-restore.ts), which:
1. refuses a directory that is not a LoreHub state directory (non-empty without `data/`, or a
   link);
2. takes the data directory's own lock (`data/lorehub.lock`, the API's) for the whole restore.
   While an API runs, the restore refuses; an API started during it refuses to start. A stale
   lock is never removed for you: the message says how to check it;
3. stages the backup in a private directory inside the state directory and checks it there:
   SHA256SUMS, the job store (integrity, foreign keys, LoreHub schema), the archive's member
   names (only `reports/`), and no links in what it extracted. Nothing current is touched until
   all of this passes;
4. moves the current `jobs.db` (with `-wal` and `-shm`) and `reports/` into a new, uniquely
   named `pre-restore-<time>-<random>` directory, then renames the staged files in;
5. if step 4 fails, puts the originals back. If even that fails, it keeps everything and stops
   (below).

Delete the `pre-restore-…` directory once the restore is confirmed. Then start the API.

**With sign-in (grants)**, a restored job store holds the authorization as of the backup: later
revocations are undone, and grants and community marks on repositories deleted since survive.
Keep `cloudflared` stopped, and remove the servers from `provisioning` (self-service S2),
**before** starting the restored API. Reconcile authorization (grants and community marks) on the
admin listener, and only then start the tunnel and enable provisioning again. If it can't be
reconciled reliably from your records, keep the tunnel stopped until permissions are verified by
hand: see
[repository-provisioning.md](repository-provisioning.md#backup-and-restore).

**If the restore says the originals "could not all be put back"**, the state directory is
inconsistent. The restore keeps three things, and the message names them:
- the `pre-restore-…` rollback directory, with the originals it could not put back;
- the `.restore-staging-…` directory, with the checked backup;
- the data directory's lock, `data/lorehub.lock`, so the API (and another restore) refuses to
  start.

To recover, as `lorehub`:
1. Fix the cause the message names (a full disk, permissions, something in the way).
2. Move the originals back by hand: `data/jobs.db` with its `-wal` and `-shm` (always
   together), and `reports/`. First move whatever of the backup was already put in place into
   the staging directory.
3. Check the result before going on:
   - `data/` and `reports/` are as they were;
   - `lorehub-jobs backup --db data/jobs.db --out <scratch file>` succeeds (it checks
     integrity and schema without changing the store).
4. Only then delete `data/lorehub.lock`. Then either run the restore again or start the API.
   Delete the staging directory once you no longer need it.

Never delete the lock to "get the API going" before step 3: it would start on a mixed job store
and report store. Start-up recovery ends every lease the backup held, and reconciliation
repairs differences between the job store and the report store. A cancellation committed after
the backup was taken is lost (docs/jobs-sqlite.md).

**Restoring somewhere else** (another state directory or another host): the restored report
store still names the original API as its publisher (`reports/.locks/api-publisher.json`, PD-15).
An API with a different data directory or host refuses to start and names that file; the
restore warns about it too. Delete the file only once the original API no longer publishes to
that store. An in-place restore keeps the
same registration and needs nothing more.

**Drill.** Restore into a scratch state directory and delete the restored registration (the
original API keeps its own). Then start a second API against it on other loopback ports, with
discovery off, and check that its job list and known reports match the live API. The target
smoke below did exactly this.

## Lore server backup and restore

LoreHub only reads Lore, but a team's repositories live in the Lore server's store, and every
token and certificate depends on keys on this host. Back up two things, both as root.

**1. The store**, as a snapshot taken with the server stopped. Lore keeps recent writes in
memory for `flush_delay_seconds` before it writes them to the store, so a copy of a running
server's store can miss or tear the latest pushes. Run
[scripts/ops/lore-snapshot.sh](../scripts/ops/lore-snapshot.sh) nightly, as root, from a timer:

```sh
lore-snapshot.sh <store> <backup> 7     # LORE_SERVICE=<unit> if it is not loreserver
```

For a server that is not a systemd unit, set `LORE_STOP` and `LORE_START` (both) to its stop and
start commands; the Docker Compose distribution's `./lorehub snapshot-lore` does.

It fails closed. It stops the server and copies the store into a new staging directory
(`<backup>/.incoming-<date>`), hard-linking unchanged files to the current snapshot so they
cost no space. Only a complete copy is renamed to `<backup>/<date>`, and `<backup>/latest` is
then switched to it by rename. It starts the server again, and only after all of that deletes
the oldest dated snapshots beyond the seven kept. If the copy fails:

- the staging directory is removed;
- `latest` and every older snapshot stay as they were;
- the server is started;
- the script exits non-zero.

If the server does not start again, the script tries once more, says so on stderr, skips the
pruning and exits non-zero. A timer's failed run shows in `systemctl --failed`; check it (or
alert on it). Only one run at a time; a staging directory left by an interrupted run is
deleted by the next one and never published.

If a nightly script already does this by hand, compare it with this sequence. A copy written
straight to its final name, a `latest` switched before the copy is known to be complete, or
pruning after a failed copy can leave the newest "snapshot" incomplete.

While Lore is down, LoreHub's browsing answers with Lore errors and discovery retries at its
next interval; nothing is lost. Choose a quiet hour.

**2. Configuration and keys**, with [scripts/ops/config-backup.sh](../scripts/ops/config-backup.sh)
`<destination> <path>...`. Name every file and directory a rebuilt host would need:

| Path (documented layout) | Holds |
|---|---|
| the Lore server's configuration directory (`--config` / `LORE_CONFIG_PATH`) | `local.toml` and any other layers |
| the Lore server's certificate and key files (`[server.*.certificate]`) | its TLS key |
| `/etc/lore-issuer` | the token issuer's private and public keys |
| `/etc/lorehub`, `/etc/lorehub-runner` | configurations, the service tokens, the Lore CA certificate |
| the unit files (`loreserver`, `lore-issuer`, `lorehub-api`, `lorehub-runner`, and `cloudflared` once installed) | how the services run |

Keep the private CA key wherever it is kept (ideally offline); it is not on this host by design.
The archive holds private keys and tokens: root-only. It is small; run it in the same nightly
job as the store snapshot.

**Off the host.** Both backups (and LoreHub's) live on this host, so they protect against a
bad push, a corrupted store or a mistaken change, but not against losing the host or its
disks. Keep an encrypted copy elsewhere, for example a nightly encrypted archive of the latest
snapshot, configuration and LoreHub backups pulled by another machine. The configuration
archive must stay encrypted wherever it goes.

**Check a configuration backup** at any time, without changing anything:
`tar -C / --numeric-owner --compare -f <backup>/config.tar` lists every file that differs from
the backup (nothing listed: identical, including owners and modes).

**Restore drill for the store, against the live server** (do this after setting up the
backup, and after Lore upgrades, while the original server is still there):
[scripts/ops/lore-restore-drill.ts](../scripts/ops/lore-restore-drill.ts) copies a snapshot into
a private scratch directory and serves the copy with a second, disposable `loreserver` on
loopback ports (default 45337 and 45339), with the same token issuer. It then compares the
copy with the live server using LoreHub's reader: every repository and id, every branch, each
branch head, and that head's root folder.

The copy never shares files with the snapshot. The snapshot path is resolved first (`latest`
is a link), a link inside the snapshot stops the drill, every file is copied rather than
linked, and the copy is checked to be a separate directory before the server starts. The drill
never writes to the live server or the snapshot, and deletes its copy at the end. Run it as
the API's user, which can read its own token, with the `loreserver` binary of the live version:

```sh
sudo -u lorehub env SSL_CERT_FILE=/etc/lorehub/lore-ca.pem \
  /opt/lorehub/node/bin/node --experimental-strip-types --no-warnings \
  /opt/lorehub/app/scripts/ops/lore-restore-drill.ts --snapshot <backup>/latest \
  --loreserver <path to loreserver> --live lores://127.0.0.1:41337 \
  --token-file /etc/lorehub/lore.token --work /var/tmp
```

It passes when every live repository and branch is in the snapshot, and each snapshot head
either equals the live head or is an earlier revision of the same live branch (pushed after
the snapshot). Either way, the root folder of that revision must read the same from both. A
repository or branch made after the snapshot fails it: drill a newer snapshot. The snapshot
must be readable by that user; if it is not, run the drill as root with `--token-file` naming a
root-owned copy of the token.

**What the drill does not prove.** It reads each branch head's root folder and its first
history page, not every object. A damaged file deeper in the tree, or in older history, passes
unnoticed until someone reads it. A snapshot head that is too far behind the live one to find
in the first 2,000 live revisions fails rather than passes. A matching drill shows that the
snapshot serves and agrees with the live server where it looks, not that every revision is
intact. The disposable server runs without TLS on loopback, so the drill does not test the
live server's certificate or its TLS configuration.

**Restoring the store in place** (root; this replaces the live store, so only after a loss on
a host that still runs):
1. Run the drill on the snapshot you mean to restore (against the live server if it still
   answers, otherwise without `--live`, as below).
2. `systemctl stop lorehub-runner lorehub-api loreserver`.
3. Move the current store aside (`mv <store> <store>.broken-<date>`); never delete it first.
4. `rsync -a <backup>/<date>/ <store>/`, owned by the server's user.
5. `systemctl start loreserver`, then the API and runner. Pushes made after the snapshot are
   gone. Working copies that pushed nothing since then go on as before, but Lore refuses to push a
   lost revision again from the working copy that made it (`Branch main already exists, use switch
   instead`): clone the repository into a new folder, copy the lost files there, commit and push.
   LoreHub's discovery treats the restored heads like any other; reports for revisions that no
   longer exist simply stay unused.

**Restoring configuration and keys** (root, services stopped):
`(cd <backup> && sha256sum -c SHA256SUMS) && tar -C / --numeric-owner -xpf <backup>/config.tar`,
then `systemctl daemon-reload` and start the services in order. Then run
`tar --compare` again: it should list nothing.

**Disaster recovery: the original server is gone** (its host, disk or store is lost, so there
is no live server to compare with). Work from the off-host copies, as root, on the
replacement host:

1. Install the same `loreserver` version from Epic's release (check its checksum), and Node and
   LoreHub as in [Layout](#layout). Do not start anything yet.
2. Restore configuration and keys: check `SHA256SUMS`, then extract `config.tar` as above, then
   `systemctl daemon-reload`. The issuer's keys come back with it, so existing tokens stay
   valid. If the host's name or address changed, issue the Lore server a new certificate from
   the CA for the new name.
3. Copy the snapshot to the store path (`rsync -a <snapshot>/ <store>/`), owned by the server's
   user.
4. Start the issuer only (`systemctl start lore-issuer`), then run the drill **without
   `--live`** on the same snapshot. It serves a copy and passes when every repository and
   branch reads its head's root folder and history. That shows the snapshot is served, not
   that it is the newest data anyone has.
5. Start `loreserver`. Ask each person for the latest revision in their working copy
   (`lore history` lists them) and compare it with the restored branch heads. Anything pushed after the
   snapshot is missing: they push it again from a new clone, as above.
6. Restore LoreHub's own backup with `restore.sh` as in
   [Backup and restore](#backup-and-restore), then start the API and runner. If the archive
   lacks the tunnel's token, reinstall `cloudflared` with the token from the dashboard; the
   Access application and policy live in Cloudflare and need nothing.

**Limits:**

- Anything pushed after the last snapshot is not in it. A nightly snapshot can lose up to a
  day of pushes that exist nowhere else.
- A snapshot stops Lore for its duration.
- Without an off-host copy, losing the host loses the backups too.
- Neither restore was rehearsed on a live store; the drill restores into a copy. The offline
  drill mode was run on a real snapshot, but steps 1–3 and 5–6 of disaster recovery were not.

## Target smoke (Ubuntu, 2026-12-07)

One Ubuntu host. Lore 0.15 with authentication and TLS, plus the three units from
`deploy/systemd`. Results:

| Check | Result |
|---|---|
| Users | issuer under `DynamicUser`, API as `lorehub`, runner as `lorehub-runner`; state directories 0700 |
| Listeners | LoreHub API, admin, runner and issuer on loopback only |
| `systemd-analyze security` | API 3.2, runner 3.2, issuer 3.6 ("OK") |
| Lore access, via loopback and LAN address | no token: 16. LoreHub's read token: list works. Without the CA: 28. Plain `lore://` to the TLS server: 255 |
| Discovery after the switch to `lores://` | enqueued the head revision; the job succeeded |
| Large revision (253 changed assets) | 16 s: 47 diffed, 6 partial, 200 unsupported, 0 limited. Browsing during the job: median 8.6 ms, max 12.9 ms (18 samples) |
| Memory peaks | API 131 MiB of `MemoryMax=1G`; runner 346 MiB of `MemoryMax=2G` (during the large revision) |
| Backup while the API ran | `jobs.db` and `reports.tar`, checksums verified on restore |
| Restore drill | the second API refused the copied registration as described above. After deleting it: same jobs (2, both succeeded) and the same report generation and coverage for both revisions as the live API |

The download budget was not reached on this host. The PD-10 cutoff is covered by the core test
(`packages/core/test/budgets.test.ts`).

Repository grants live in the same SQLite job store and so are in this backup (checked below).

### Second round on the same host (2026-12-07, main 39cee8a)

The services still ran the earlier deployment; these checks used isolated copies and read-only
access, and changed no production state.

| Check | Result |
|---|---|
| Installed units vs `deploy/systemd` | runner and issuer identical; the installed API unit lacks `UnsetEnvironment=LOREHUB_TEST_FAULT` (added after that deployment): reinstall it when upgrading |
| Listeners | 4300–4302 on `127.0.0.1`; Lore 41337 (QUIC, gRPC) and 41339 (health) on all addresses, for the team |
| `systemd-analyze security` | API and runner 3.2, issuer 3.6; `loreserver` 9.2 ("UNSAFE": it runs as a login user without hardening; outside LoreHub's units) |
| Memory since the last start | API 137 MiB of 1 GiB, runner 345 MiB of 2 GiB |
| Lore store restore drill (nightly snapshot) | 5 of 5 repositories and 6 of 6 branch heads equal to the live server, root folders identical, in about 2 s; a snapshot missing its immutable store fails |
| Configuration backup | `config-backup.sh` on test files: owners and modes kept, `tar --compare` reports a changed and a deleted file, restore puts them back |
| Access control, isolated API | 37 of 37 checks ([access-control.md](access-control.md#verification)) |
| Grants through backup and restore | the grant is in the restored job store |

Review fixes (PR #33, F081/F082), same host, scratch directories and read-only snapshot access:

| Check | Result |
|---|---|
| The earlier drill's copy, given `<backup>/latest` | reproduced: Node's `cpSync` copied the link itself, and a write through the "copy" changed the source. The earlier runs above named the resolved snapshot (`readlink -f`), and the snapshots are not writable by `lorehub` |
| Drill with `--snapshot <backup>/latest`, with `--live` | resolved to the dated snapshot, 4,008 files copied; 5 of 5 repositories and 6 of 6 branches pass; the snapshot's file list, sizes and times unchanged afterwards |
| Drill on the older 03:00 snapshot, with `--live` | pilot-scratch's snapshot head (before r6 and r7) is in the live history, and its root folder reads the same from both; the other 5 branches equal; PASS |
| Drill without `--live` (disaster-recovery mode) | same snapshot: 5 repositories, every branch head's root folder and history readable; PASS |
| `snapshot-copy.test.ts` (Ubuntu and Windows) | a `latest` link copied as an independent directory; hard-linked files not shared; a link inside the snapshot and a copy inside the snapshot refused |
| `lore-snapshot.sh` failure paths (fake `systemctl`) | 13 of 13: a failed copy leaves `latest` and all snapshots, no staging directory, the server started, exit 23; a failed restart is tried twice, reported, exits 1, and prunes nothing; a success publishes, hard-links unchanged files, removes a stale staging directory, prunes to the count |

## Security boundaries

What this installation enforces:
- every LoreHub listener on loopback;
- separate OS users for the API and the runner, with the runner unable to read the API's state;
- systemd containment (no new privileges, no capabilities, read-only system, private /tmp and
  devices, restricted namespaces and address families; no system-call filter) and cgroup limits;
- read-only, token-authenticated Lore access for LoreHub over verified TLS;
- team tokens with only the actions granted, written 0600 from creation (`mint --out`);
- LoreHub's token never in a worker's environment or arguments, and never in a published
  report. It is redacted from the API's and runner's logs, from worker output (also when a pipe
  splits it) and from producer and Lore error messages (F073). This covers accidental leaks: a
  worker that deliberately re-encodes the token is not contained (it holds the token to do its
  job);
- backups 0600 in a 0700 directory; a restore that holds the data directory's lock;
- with `auth.mode` `cloudflare-access`: a verified Access token on every browser-listener request,
  per-person repository grants keyed by server key and repository id, checked before any read
  and again on the id the answer came from, revocation on the next request, and grants included
  in the job store's backup and restore ([access-control.md](access-control.md)).

What it does **not** do yet:
- **Development mode has no sign-in.** Cloudflare Access + grants are verified live on the pilot
  ([access-control.md](access-control.md#verification)). In `development` mode (the SSH interim),
  anyone who can forward port 4300 sees every configured repository: give SSH access only to
  people who may read all of them. See [access-control.md](access-control.md#limitations-and-risks)
  for the remaining risks.
- **One shared service token per process.** The API (and the runner) send the same read token
  to every configured Lore server, so all of them must be one trust domain (one issuer).
- **The admin listener (4302) trusts any local process holding the admin token**, which
  `lorehub` alone can read. Root and `lorehub` are trusted.
- **Lore tokens are bearer tokens with no revocation list**, per person or otherwise. Use short
  expiries for people; replacing the issuer key revokes all of them.
- **The issuer has no login, MFA or audit.** It is a signing key on the server.
- **The Lore server needs the issuer at its own start** (keys and discovery document). The
  units order `lore-issuer` before `loreserver`, but there is no readiness check; after a
  reboot, check that `loreserver` started.
- **`LOREHUB_TEST_FAULT`** (test fault injection) still exists in the API's code for
  development tests. `lorehub-api.service` removes it with `UnsetEnvironment=`, which systemd
  applies after every other environment setting, so this installation cannot arm it (F076).
  The API also prints a warning at start if it is set.
- **`lorehub-lore report` (the CLI) has no token option.** It can read only Lore servers that
  require no token.
- **No public exposure.** Port 4300 is reached only through the Access-protected tunnel (or SSH in
  development mode). The admin and runner ports must never be forwarded or tunnelled.
