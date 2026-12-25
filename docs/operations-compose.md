# Operating LoreHub with Docker Compose

How to run LoreHub on one Linux host as one Docker Compose project: the image, the services,
the host layout, first setup, access, day-to-day operation and recovery. The design and its
reasoning are in [design/docker-compose-distribution.md](design/docker-compose-distribution.md)
(stage C1). The systemd installation stays documented in [operations.md](operations.md); every
contract described there (loopback listeners, the separate runner, API-owned jobs and report
publication, authenticated least-privilege Lore over TLS, grants, backups) is unchanged here.

**Status (stages C1 to C4).** The image, `compose.yaml`, the entry-point wrapper (C1), the
[`lorehub` helper](#the-lorehub-helper) with `setup`, `mint-token`, `admin` and `unlock` (C2), and
its backup, restore, upgrade and rollback commands (C3). Migrating an existing systemd
installation is a documented manual procedure with these tools, rehearsed on synthetic data (C4):
[migration-compose.md](migration-compose.md). Not yet built: the processor-version change
procedure.

**Supported platform (OD-4):** linux/amd64, rootful Docker Engine with Compose v2 or v5 (Ubuntu LTS),
without user namespace remapping. Not arm64 (Epic publishes no baseline arm64 Lore server),
rootless Docker, Podman or Docker Desktop. Run **one** Docker daemon: Ubuntu's snap `docker` and
the apt or Docker CE engine both claim `/var/run/docker.sock`. With both installed, `docker`
talked to the other daemon after a reboot in C1's testing, and LoreHub's containers, running
under the first, seemed to be gone.

## Services

| Service | Image | Runs as | Role |
|---|---|---|---|
| `net` | Epic's Lore image (pinned digest), `sleep infinity` | 65534 | Holds the one private network namespace every other service joins, its published ports and the hostname `lorehub`. Runs no application code. |
| `issuer` | LoreHub | 10003 | Serves the issuer's public keys on 127.0.0.1:41340 (`scripts/ops/lore-issuer.ts`). |
| `lore` | `ghcr.io/epicgames/lore/loreserver:0.16.0@sha256:7a2fb1ba…` | 10004 | The team's repositories: QUIC and gRPC on 41337 (TLS, JWT), health on 41339. |
| `api` | LoreHub | 10001 | Browsing, the web app, jobs, discovery, grants, report publication. Loopback listeners 4300 (browser), 4301 (runner), 4302 (admin). |
| `runner` | LoreHub | 10002 | Claims jobs over 127.0.0.1:4301 and runs the isolated workers. None of the API's state is mounted. |
| `ingress-check` (profile `cloudflare`, one-shot) | LoreHub | 10001 | Start check before `cloudflared` ([Access](#access)). |
| `ingress-gate` (profile `cloudflare`) | LoreHub | 10006 | In LoreHub's namespace: the tunnel's only way to the API, checked on every connection ([Access](#access)). |
| `edge` (profile `cloudflare`) | Epic's Lore image, `sleep infinity` | 65534 | Holds the tunnel's own namespace, on its own network `lorehub-edge`. Runs nothing. |
| `ingress-relay` (profile `cloudflare`) | LoreHub | 10006 | In edge's namespace: relays `127.0.0.1:4300` there to `ingress-gate`'s socket. |
| `cloudflared` (profile `cloudflare`) | `cloudflare/cloudflared:2026.12.0` (pinned digest) | 65532 | The Cloudflare Tunnel, in edge's namespace, to `http://127.0.0.1:4300` (the relay). |
| `local-access` (profile `local`) | LoreHub | 10005 | Forwards host 127.0.0.1:4300 to the API, for development mode. |

Because every service shares the namespace's `127.0.0.1`, the existing loopback rules, the Lore
server key `lores://127.0.0.1:41337` and the issuer URL `http://127.0.0.1:41340` are exactly
those of a systemd installation. Everything else is per container: mount and PID namespaces, a
fixed non-root UID, a read-only root filesystem, no capabilities, `no-new-privileges`, and its
own memory, CPU and process limits.

There is no database server, broker, scheduler or orchestrator: SQLite and the report store
stay in the API's data directory, as with systemd.

Game builds are optional and not part of `compose.yaml`: `compose.builds.yaml` is a second project
with a `builder` and an `engine` container, both as UID 10007
([builds.md](builds.md#with-docker-compose)).

## Host layout

Everything lives under one root, `LOREHUB_ROOT` (default `/srv/lorehub`), on a local filesystem
(ext4 or xfs; not NFS, SMB or overlay: SQLite WAL needs shared memory, locks and backups need
hard links). Bind mounts, not named volumes: host tools can back them up, and `docker compose
down -v` can't delete them.

```text
$LOREHUB_ROOT/                         root 0755
  config/                              root 0755
    api/lorehub.config.json            dir root:10001 0750, file root:10001 0640  → api /config (ro)
    runner/runner.config.json          dir root:10002 0750, file root:10002 0640  → runner /config (ro)
    lore/local.toml                    dir root 0755, file root 0644   → lore /etc/lore/config/local.toml (ro)
    lore-ca.pem                        root 0644   → api, runner /etc/lorehub/lore-ca.pem (ro)
  secrets/                             root 0700   never in an image, environment or compose.yaml
    ca/ca.key, ca/ca.pem               dir root 0700, key 0600, cert 0644; move ca.key offline after
                                                   setup (operations.md, TLS)
    issuer/issuer-key.pem              dir root 0700, key root 0600   only in one-shot mint runs
    issuer/public/                     root 0755 (files 0644)  → issuer (ro)
    lore-tls/server-{chain,key}.pem    dir 10004 0700, files 10004 0600  → lore (ro)
    api/lore.token                     dir 10001 0700, file 10001 0600   → api (ro)
    api/lore-provisioner.token         10001 0600   only with repository creation (OD-12)
    runner/{runner,lore}.token         dir 10002 0700, files 10002 0600  → runner (ro)
    cloudflared/tunnel.token           dir 65532 0700, file 65532 0600   → cloudflared (ro)
    people/                            root 0700   team tokens until handed over (root 0600)
  data/                                root 0755
    lore/                              10004 0700  → lore /data (the Lore store)
    lorehub/                           10001 0700  → api /var/lib/lorehub (data/: jobs.db, clones,
                                                     admin.token, lorehub.lock; reports/)
    runner/                            10002 0700  → runner /var/lib/lorehub-runner (work/, runner.lock)
  backup/                              10001 0700  → api /backup (job store and report store backups)
  root-backup/                         root 0700   host only, never mounted ([Backups](#backups))
    lore/                              root 0700   Lore snapshots (`latest`)
    config/                            root 0700   configuration backups (every key and token)
  control/                             root 0700   host only, never mounted: the helper's lock,
    lock, operation, maintenance.log   root 0600   operation guard and audit log
  hold/                                root 0755   → api, runner /run/lorehub-hold (ro): hold flags
                                                     (root 0644 files, present only while set)
```

`./lorehub setup` creates exactly this, and refuses an existing path whose owner, group, mode or
type differs (it never "fixes" one). [Game builds](builds.md#with-docker-compose) add
`config/builder`, `secrets/builder`, `data/builder` and `engines`, made by hand; the configuration
backup covers the first two.

The UIDs 10001–10006 (and 65532, cloudflared's, with the `cloudflare` profile) are **host** UIDs:
rootful Docker without `userns-remap` runs containers in the host's user namespace. No host user
or group may already have them, so that no host account owns LoreHub's files; `setup` checks
(`getent passwd`, `getent group`) and refuses.
The API refuses state directories that aren't 0700 and its own, and both services refuse token
files that others can read, exactly as under systemd.

One named volume, `ingress-socket`, holds only the gate's Unix socket (profile `cloudflare`): no
data, created by Docker owned by 10006 and mode 0700.

The per-service `config/api/` and `config/runner/` directories are mounted rather than single
files, so a configuration edited by an editor that replaces the file is seen at the next
restart. The two single-file mounts (`lore/local.toml`, `lore-ca.pem`) need
`docker compose up -d --force-recreate <service>` after such an edit.

## Build the image

On the Linux host, from a checkout of a release tag (LF line endings: `.gitattributes` enforces
them for everything that runs in a container; never build from a Windows working tree). Keep the
checkout and `LOREHUB_ROOT` apart: neither may contain the other.

```sh
cp .env.example .env && chmod 600 .env       # then set LOREHUB_ROOT (and the rest, see the file)
deploy/container/build.sh
```

`build.sh` is the only way to build the image; Compose doesn't build it.
- **Committed files only.** The build context is a temporary copy of the checkout's committed
  tree (`git archive HEAD`), never the checkout itself. Untracked and ignored files, uncommitted
  changes, `.env`, local data, secrets and backups can't reach the image, wherever they lie. The
  image is exactly `HEAD`, labelled with its commit; uncommitted changes are reported and left
  out. Both Dockerfile stages refuse a context without the marker `build.sh` writes there, so
  `docker build .` in the checkout fails before copying anything.
- **No overlap.** It refuses an `LOREHUB_ROOT` (from the environment or `.env`) that is the
  checkout, lies inside it or contains it.
- **Processor version.** It reads `PROCESSOR_VERSION` from `packages/report-store/src/key.ts` at
  `HEAD` and passes it in. The Dockerfile imports the constant inside the image and fails the
  build if it differs, so the `io.lorehub.processor-version` label always comes from the code.

It tags `LOREHUB_IMAGE` (default `lorehub:local`) and prints the image ID: record it. That ID, not
the tag, identifies the build (OD-5).

The image: `node:22.23.5-trixie-slim` (pinned digest), the server workspaces' production
dependencies only (`npm ci --omit=dev --ignore-scripts`), the web bundle as static files, the
complete source (AGPL-3.0-only). No secret is a build argument or layer.

## Installation

Five steps, as root on the Linux host (design §10). Synthetic or real, they are the same.

1. **Obtain and build.** Clone LoreHub at a release tag on the host (never a Windows working
   tree), outside the future `LOREHUB_ROOT`, then build the image from its committed tree:
   `deploy/container/build.sh` ([Build the image](#build-the-image)).
2. **Configure.** `cp .env.example .env && chmod 600 .env`, then set in `.env`:
   - `LOREHUB_ROOT`, and `LORE_HOSTS`: the names and addresses team clients use for Lore (the
     certificate's subject alternative names; `127.0.0.1` is always included);
   - `AUTH_MODE`: `cloudflare-access`, with `CF_TEAM_DOMAIN`, `CF_AUDIENCE` and `PUBLIC_ORIGIN`
     ([access-control.md](access-control.md)); or `development`, synthetic sandboxes only;
   - `COMPOSE_PROFILES`: `cloudflare` (then save the tunnel token from the dashboard in a
     root-only file, mode 0600, and set `CLOUDFLARE_TUNNEL_TOKEN_FILE` to its path) or `local`
     (development mode) or nothing;
   - optionally `LOREHUB_PROVISIONING=off` ([Repository creation](#repository-creation-od-12)).
3. **Start:** `./lorehub setup`. It prints each step and ends with every service started:
   `docker compose ps` shows them healthy.
4. **Access LoreHub.**
   - With Cloudflare: `https://<PUBLIC_ORIGIN>`, signed in through Access. Assign the first
     administrator: `./lorehub admin access …` ([access-control.md](access-control.md)).
   - In development mode: `ssh -L 4300:127.0.0.1:4300 <host>`, then `http://127.0.0.1:4300`.
5. **Repository, push, report.**
   - `./lorehub mint-token alice --actions read,write --days 90` writes
     `secrets/people/alice.token`. Hand it over privately with `config/lore-ca.pem`
     (operations.md, Lore authentication).
   - Create the repository: with Cloudflare Access and repository creation enabled, from
     LoreHub's New repository action; otherwise with the Lore CLI, then
     `./lorehub admin discovery enroll main --repository-id <id>`.
   - Push to `lores://<host>:41337/<repository>`: discovery enqueues it, the runner produces the
     report, and it shows on the revision's page.

### What setup does

`setup` is idempotent: run it again at any time. It checks everything first and changes nothing
if a check fails (the one file it may create beforehand is the host lock in `/run/lock`):
- root; Docker reachable, linux/amd64, rootful, no `userns-remap`, Compose v2 or v5 (a cgroup v1 host
  gets a warning: the supported target is cgroup v2); the image `LOREHUB_IMAGE` exists and was
  built by `build.sh` (it never builds);
- [the installation's identity](#the-installations-identity): the local daemon, the one recorded
  at the first setup, seeing the host's files; every existing container of the project matching
  what Compose resolves now;
- `.env` is root-owned and not writable by others, every value the helper uses is well formed,
  and Compose's own resolved configuration agrees with the helper: `LOREHUB_ROOT`,
  `LOREHUB_HOSTNAME`, the image, and exactly the services of `COMPOSE_PROFILES`; no
  `compose.override.yaml`, `COMPOSE_FILE`, `DOCKER_HOST` or `DOCKER_CONTEXT` (they could
  publish what the helper doesn't check, or reach another daemon);
- `LOREHUB_ROOT` is outside the checkout (and the checkout outside it), a real path (no link),
  on local ext4 or xfs, root-owned; every existing path in it matches [Host layout](#host-layout);
- no host user or group has a LoreHub UID or GID; the ports Compose will publish are free (unless
  LoreHub's own, matching `net` holds them); no other checkout runs a project named `lorehub`;
- `AUTH_MODE=development` with the `cloudflare` profile is refused: never a tunnel to an API
  without sign-in.

Then, holding the [helper's lock and guard](#concurrency-and-failed-operations), it creates what
is missing and keeps what exists:
1. the directories of [Host layout](#host-layout);
2. the tunnel token (profile `cloudflare`): a copy of `CLOUDFLARE_TUNNEL_TOKEN_FILE`, owner 65532,
   0600 (delete the source copy afterwards);
3. the private CA and the Lore server certificate (`openssl` on the host, as in
   [operations.md, TLS](operations.md#tls)). An existing certificate is checked: issued by the
   CA, the key matches, and a warning names any `LORE_HOSTS` entry it lacks (re-issuing is a
   manual step);
4. the issuer key pair (`lore-token.ts keygen` in a one-shot container without network);
5. the API's and the runner's read tokens (`lore-token.ts mint … --owner`, 365 days), and the
   separate provisioning token when [repository creation](#repository-creation-od-12) is enabled;
6. the API, runner and Lore configurations, rendered from `deploy/container/config/` and checked
   with the services' own loaders. An existing configuration is never rewritten: setup refuses one
   that is invalid or whose `auth.mode` differs from `AUTH_MODE`;
7. starts `net`, `issuer`, `lore` and `api` (`docker compose up -d --no-recreate`) and waits for
   the API to be healthy;
8. registers the runner (`runner add`, below) and starts it;
9. starts the chosen profile's services; with `cloudflare`, `ingress-check` must pass first.

Each credential is made in a private staging directory (`secrets/.staging-*`) and moved into
place under a name that must not exist (a rename of a new directory, or a hard link), so an
interrupted run never leaves a half-written key or token under a real name. A staging directory
left by an interrupted run holds unused material and is reported, never reused or deleted:
check it and remove it by hand.

`setup` never recreates a service (`--no-recreate`), and refuses when Compose would (below). An
upgrade is the ordered procedure under [Upgrades](#upgrades), not a rerun of `setup`.

**Runner registration.** The runner's token goes from the API's answer through a pipe straight
into `secrets/runner/runner.token`, written by a one-shot container as uid 10002 (exclusive
create, 0600, fsync, then a hard link that fails if the name exists). It never appears in an
argument, a variable, the environment, a log or the terminal. Then:

| Found at the next `setup` | Means | setup |
|---|---|---|
| a token file and an active runner of that name | registered | keeps both |
| no token file, no runner of that name | not registered yet | registers it |
| no token file, but an active runner of that name | a registration was interrupted after the API made the record: its token is lost | **refuses**: it never revokes, replaces or adds a second record by itself. Decide: `./lorehub admin runner revoke runner-1`, set `LOREHUB_RUNNER_NAME=runner-2` in `.env` (names are never reused), then `./lorehub setup --resume` |
| a token file, but no active runner of that name | the job store was replaced, or the runner revoked | **refuses**; nothing changes. Investigate |

### Repository creation (OD-12)

`setup` writes `provisioning` into a new API configuration only if **all** hold:
`AUTH_MODE=cloudflare-access`; `PUBLIC_ORIGIN` is an `https://` origin without a path; the team
domain and audience are set; `LOREHUB_PROVISIONING` isn't `off`; and a separately minted token
(subject `lorehub-provisioner`, its own file `secrets/api/lore-provisioner.token`, a value that
differs from the browsing token's) exists. Otherwise there is no `provisioning` section, setup
says why, and repositories are created with the Lore CLI. Development mode never gets it (the
API refuses it there too, [repository-provisioning.md](repository-provisioning.md)). An existing
configuration is left as it is either way.

## The lorehub helper

[`lorehub`](../lorehub), in the checkout next to `compose.yaml`: a POSIX shell script around
`docker compose -p lorehub -f compose.yaml`, run as root. Its in-image half,
[`deploy/container/helper.ts`](../deploy/container/helper.ts), runs in one-shot containers
(`--network none`, read-only, no capabilities) or, for the runner records, inside `api`.

| Command | Does |
|---|---|
| `./lorehub setup [--resume]` | [Installation](#installation) step 3; `--resume` continues a failed or interrupted setup |
| `./lorehub mint-token <name> [--actions read,write] [--days 90]` | a person's Lore token in `secrets/people/<name>.token` (root, 0600; default `read`, 90 days). Refuses an existing file and the service subjects |
| `./lorehub admin <arguments>` | `lorehub-admin` in the `api` container ([processing.md](processing.md), [access-control.md](access-control.md)); serialized like every command, refused under an operation guard (one exception below) |
| `./lorehub unlock api\|runner` | guarded removal of one stale lock ([Stale locks](#stale-locks)) |
| `./lorehub backup [--config]`, `./lorehub snapshot-lore [keep]` | the three [backups](#backups) |
| `./lorehub restore <backup>`, `./lorehub resume` | [restore](#restore) of the job store and report store; `resume` ends its reconciliation |
| `./lorehub restore-config <config backup> <new root>`, `./lorehub setup --restore <stores backup>` | [restore onto a new host](#restore-onto-a-new-host) |
| `./lorehub restore-drill <new root> <config> <stores> <Lore snapshot>` | [restore drill](#restore-drill) of all three backups, the installation untouched |
| `./lorehub upgrade <image>`, `upgrade --resume`, `upgrade --abort` | the ordered [upgrade](#upgrades) and its continuations |
| `./lorehub rollback <upgrade backup>` | [rollback](#rollback), image-only or through the backup |

### The installation's identity

Before it changes anything, every command (`admin` included) checks that it works on this
installation and nothing else:
- **The local daemon.** The Docker CLI uses `unix:///var/run/docker.sock` (no `DOCKER_HOST` or
  other context). The daemon's ID and data root equal `control/daemon`, which the first `setup`
  records (a host with both snap Docker and a packaged Docker Engine can reach the other one after
  a restart; if a daemon was reinstalled on purpose, check, then update the file by hand). A
  one-shot container sees `$LOREHUB_ROOT/data` with the same device and inode as the host: not a
  remote daemon or one with another view of the filesystem.
- **The project.** Every existing container of the Compose project `lorehub` was made by this
  checkout's `compose.yaml`, belongs to a service of the current profile, and Compose itself would
  keep it: `docker compose up --dry-run` (which changes nothing) reports no `Recreate`. That is
  Compose's own comparison with what `.env` and the environment give now: the bind mounts (so
  `LOREHUB_ROOT`), the hostname, the published ports (`LORE_BIND`), the image reference and
  image. The `api` container's state mount must be `$LOREHUB_ROOT/data/lorehub`.

A mismatch is refused: the helper never recreates containers or moves data. Put `.env` back, or
stop and remove the old containers on purpose. A changed `LOREHUB_ROOT` with the old containers
still present is refused before anything is written under the new root.

### Concurrency and failed operations

- **One command at a time.** Every command, `admin` included, takes two exclusive `flock`s for
  its whole run and refuses at once if another holds either ("another lorehub command is
  running"): `/run/lock/lorehub.lock` for the host (the project `lorehub` is one per daemon,
  whatever `LOREHUB_ROOT` or checkout a command uses) and `control/lock`. The kernel releases
  them when the command and every process it started have ended.
- **The operation guard** `control/operation` (design §13), created exclusively by `setup`,
  `unlock`, `restore`, `upgrade` and `rollback`, records the operation, an id, the pid, the
  start, the current step, a state and the operation's own records (images, backup, whether step
  10 began). Records are intentions: each step re-checks what it finds. The guard is removed only
  as the operation's last step. While it exists every command refuses and prints it, with the
  state observed now and the continuations that apply, `admin` included. The exceptions: while a
  `setup` failed at step 10 (runner registration), `./lorehub admin runner list` and
  `./lorehub admin runner revoke <name>` run, the recovery that setup's refusal names; and while
  a `restore` or `rollback` is `reconciling` with `api` running, `./lorehub admin ...` runs for
  the reconciliation. Both are logged in `maintenance.log`. Containers never see `control/`.
- **A failure** keeps the guard with `state=failed at step N: <reason>`, logs it in
  `control/maintenance.log`, and prints what applies. A helper that was killed leaves
  `state=running` with a pid that no longer runs; the next command reports that it died at that
  step. Nothing takes the guard over by itself.
- **Continuing:** a failed or interrupted `setup` continues with `./lorehub setup --resume`, which
  takes the guard over (under the lock, in one rename) and runs every step again: each keeps what
  exists. A failed `restore`, `upgrade` or `rollback` ends in the held state and continues as its
  section says ([A failed restore](#a-failed-restore), [Upgrades](#upgrades), [Rollback](#rollback));
  none ever rolls back by itself. A failed `unlock` *tries* to set its service's hold flag and stop it, checks both, and
  records each as confirmed or **NOT confirmed** in the guard and `maintenance.log`. Find the
  cause in the output and `maintenance.log`, fix it, then remove the guard and the hold flag by
  hand and `docker compose start <service>`. A *killed* `unlock` can't clean up at all; the next
  command prints the step it had begun and the state observed now
  ([Stale locks](#stale-locks), after the steps).
- `control/maintenance.log` (root, 0600) records every operation's start, end or failure, each
  `mint-token`, and every lock `unlock` deleted with its inode, hash and record.

## Manual setup (the raw commands)

What `setup` does, as plain commands, for an operator who wants to see or repeat a step. As root
on the host, in the checkout, with `.env` set; the commands mint tokens, so run them on the host
only. `setup` additionally checks everything listed above and never overwrites.

1. **Directories**, with the owners and modes of [Host layout](#host-layout):

   ```sh
   . ./.env; R=$LOREHUB_ROOT
   install -d -m 0755 "$R" "$R/config" "$R/config/lore" "$R/data" "$R/hold"
   install -d -m 0750 -o 0 -g 10001 "$R/config/api"
   install -d -m 0750 -o 0 -g 10002 "$R/config/runner"
   install -d -m 0700 "$R/secrets" "$R/secrets/ca" "$R/secrets/issuer" "$R/secrets/people" "$R/control"
   install -d -m 0700 -o 10004 -g 10004 "$R/secrets/lore-tls" "$R/data/lore"
   install -d -m 0700 -o 10001 -g 10001 "$R/secrets/api" "$R/data/lorehub" "$R/backup"
   install -d -m 0700 -o 10002 -g 10002 "$R/secrets/runner" "$R/data/runner"
   install -d -m 0700 -o 65532 -g 65532 "$R/secrets/cloudflared"   # only with Cloudflare
   ```

2. **Private CA and the Lore certificate**, as in [operations.md, TLS](operations.md#tls), with
   SANs `127.0.0.1` (LoreHub's own connections) plus every host name or address team clients
   use. Put the CA certificate at `config/lore-ca.pem` (0644), the CA key at
   `secrets/ca/ca.key` (0600), and the server's chain and key at
   `secrets/lore-tls/server-chain.pem` and `server-key.pem` (owner 10004, 0600).

3. **Issuer keys and Lore tokens**, with the unchanged `lore-token.ts`, in one-shot root
   containers without network:

   ```sh
   N="node --experimental-strip-types --no-warnings /opt/lorehub/app/scripts/ops/lore-token.ts"
   docker run --rm --network none -u 0 --entrypoint "" -v "$R/secrets:/secrets" "$LOREHUB_IMAGE" \
     $N keygen /secrets/issuer --issuer http://127.0.0.1:41340
   chmod -R a+rX "$R/secrets/issuer/public"
   M="$N mint /secrets/issuer/issuer-key.pem --issuer http://127.0.0.1:41340 --audience lore --days 90"
   docker run --rm --network none -u 0 --entrypoint sh -v "$R/secrets:/secrets" "$LOREHUB_IMAGE" -c "
     $M --subject lorehub --actions read --out /secrets/api/lore.token --owner 10001:10001 &&
     $M --subject lorehub-runner --actions read --out /secrets/runner/lore.token --owner 10002:10002"
   ```

   Team tokens: the same `mint` with `--subject <name> --actions read,write --out
   /secrets/people/<name>.token`; hand each over privately with `lore-ca.pem` (operations.md,
   Lore authentication).

4. **Configuration**, from the examples in [`deploy/container/config/`](../deploy/container/config/)
   (container paths, otherwise the systemd examples' values):

   ```sh
   install -m 0640 -o 0 -g 10001 deploy/container/config/lorehub.config.cloudflare.json "$R/config/api/lorehub.config.json"
   install -m 0640 -o 0 -g 10002 deploy/container/config/runner.config.json "$R/config/runner/runner.config.json"
   install -m 0644 deploy/container/config/local.toml "$R/config/lore/local.toml"
   ```

   Edit `lorehub.config.json`: the Access team domain, audience and `publicOrigin`
   ([access-control.md](access-control.md)), discovery targets if any. For a synthetic sandbox
   without Cloudflare, use `lorehub.config.development.json` instead. **Repository creation**
   (`provisioning`, [repository-provisioning.md](repository-provisioning.md)) only with
   `cloudflare-access`, a `publicOrigin` and a **separately minted** provisioning token
   (`--subject lorehub-provisioner --out /secrets/api/lore-provisioner.token --owner
   10001:10001`); never in development mode (the API refuses it there anyway).

5. **Start**, then register the runner and start it:

   ```sh
   docker compose up -d net issuer lore api          # wait until `docker compose ps` shows api healthy
   docker compose exec -T api node --experimental-strip-types --no-warnings \
     apps/cli/src/lorehub-admin.ts runner add runner-1 --servers main
   ```

   `runner add` prints the runner's token once. Store it as `secrets/runner/runner.token`, owner
   10002, mode 0600 (for example `(umask 077; cat > "$R/secrets/runner/runner.token")`, paste,
   then `chown 10002:10002` it). Then `docker compose up -d runner`.

6. **Access**: with Cloudflare, `docker compose --profile cloudflare up -d`; in development mode,
   `docker compose --profile local up -d` ([Access](#access)). Put the chosen profile in `.env`
   (`COMPOSE_PROFILES=cloudflare`) so later commands include it.

7. **First administrator, repository, push, report.** `lorehub-admin access …` as in
   [access-control.md](access-control.md) (through `docker compose exec -T api`). Create a
   repository from LoreHub's New repository action (with provisioning), or with the Lore CLI and
   then `lorehub-admin discovery enroll main --repository-id <id>`. A push to
   `lores://<host>:41337/<repository>` is discovered, the runner produces the report, and it
   shows on the revision's page.

`docker compose ps` should show `net`, `issuer`, `lore`, `api` and `runner` up, and every one
with a healthcheck `healthy`.

## Access

**Cloudflare (profile `cloudflare`).** The tunnel token goes in `secrets/cloudflared/tunnel.token`
(owner 65532, 0600). `cloudflared` reads it with `--token-file`, never from `TUNNEL_TOKEN`, which
`docker inspect` would show. The dashboard's public hostname keeps the origin
`http://127.0.0.1:4300` with HTTP Host header `127.0.0.1:4300`, as with systemd
([access-control.md, Setting up Cloudflare](access-control.md#setting-up-cloudflare)).

Two layers keep the tunnel off an API without sign-in:

1. **On every connection: `ingress-gate`.** `cloudflared` runs in its own namespace, held by
   `edge` on its own network: it can't reach the API, the runner and admin listeners or the issuer
   at all. Its origin `127.0.0.1:4300` there is `ingress-relay`, which passes each connection to
   `ingress-gate`'s Unix socket. For each connection, the gate first opens the TCP connection to
   the API's browser listener and sends `GET /api/me` without credentials on it. Only a complete
   401 that keeps the connection open passes; then the tunnel's request follows on that same
   connection, to the very API process that just required sign-in. Anything else closes the
   tunnel's connection unanswered: a development-mode API (200), a stopped, restarting or held
   API, or an odd or slow answer. Nothing is cached, so this holds across API restarts, mode
   changes, `cloudflared` restarts and Docker's automatic restarts, with no check to re-run.
   Connections open when the API stops end with it. The gate logs each change of verdict
   (`ingress-gate: passing: …` or `refusing: <reason>`). Each tunnel connection costs the API one
   extra unauthenticated `/api/me`.
2. **At start: `ingress-check`.** `cloudflared` starts only after this one-shot has exited 0. It
   refuses unless the API configuration file is valid with `auth.mode` `cloudflare-access` and a
   `publicOrigin`, **and** the running API answers 401 to an unauthenticated `/api/me`. So
   `docker compose --profile cloudflare up -d` in front of development mode fails with
   `service "ingress-check" didn't complete successfully`. Docker doesn't re-run it on restarts;
   the gate covers those.

**Never route a tunnel to development mode** (operations.md). Before switching an installation to
development mode, still `docker compose stop cloudflared`: the gate then refuses every connection,
but there is no reason to keep a tunnel up. Someone with `docker` access can bypass both layers
(editing `compose.yaml`); don't.

**Development mode (profile `local`).** `local-access` forwards the host's `127.0.0.1:4300` to the
API; from another machine: `ssh -L 4300:127.0.0.1:4300 <host>`, then `http://127.0.0.1:4300`. The
local port must be 4300 (the API's Host check). Development mode has no sign-in: anyone who
reaches it reads every configured repository. Who can:
- every process and user **on the host**, through 127.0.0.1:4300 and through the namespace's
  address on the `lorehub-ns` bridge (for example 172.20.0.2:14300; the API's Host check answers
  403 to that Host, but a client can send `Host: 127.0.0.1:4300`);
- every process inside the namespace (the runner's workers included), as on systemd;
- **not** another container: the forwarder binds the namespace's own address and accepts only
  peers equal to the `lorehub-ns` gateway (Docker's port proxy and host processes connect from
  it). Nothing else may join `lorehub-ns`.

So development mode is for synthetic sandboxes only, as with systemd. There is no LAN UI without
Cloudflare. Never enable both profiles.

**Ports.** Published by `net`: 41337/tcp and 41337/udp on `LORE_BIND` (team Lore clients; both
are required), 41339 (Lore health) and 4300 (the `local` forwarder) on the host's 127.0.0.1 only.
4301, 4302 and 41340 bind loopback inside the namespace and can't be published. `net` holds host
127.0.0.1:4300 even without the `local` profile (nothing answers there then), so a host service
on that port, such as a systemd LoreHub API, conflicts with it.

## Day to day

```sh
docker compose ps                       # state and health of every service
docker compose logs -f api runner       # logs (json-file, 3 × 10 MB per container)
docker compose exec -T api node --experimental-strip-types --no-warnings apps/cli/src/lorehub-admin.ts status
docker compose stop runner              # stops the runner and its workers; jobs retry after their lease
docker compose restart api
docker compose down && docker compose up -d   # everything; data stays under LOREHUB_ROOT
```

Admin commands ([processing.md](processing.md), [access-control.md](access-control.md)) run in the
`api` container as above: it has the admin token and the admin listener. `lorehub-jobs` and the
other CLI tools work the same way.

**Restarts.** Every long-running service has `restart: unless-stopped`; a daemon or host restart
brings them back. (C1's testing rebooted a WSL Ubuntu distro and restarted the daemon: API and
runner came back running, not held. A reboot of a real deployment host is not yet verified.) Graceful stops (`stop`, `restart`, `down`, an image recreate) release the API's
and the runner's locks. Grace periods: API 90 s, runner 60 s, Lore 45 s. After them Docker kills
the container's init, and the kernel kills every process left in it, workers included.

## The entry-point wrapper and held services

The `api` and `runner` containers start their service through
[`deploy/container/entrypoint.ts`](../deploy/container/entrypoint.ts) (design §12.2). Docker's
restart policies can't exclude exit codes, so a service that needs an operator would otherwise
restart in a loop. The wrapper **holds** it instead: the container stays up and reports
`unhealthy`, every other process in it is killed (no worker survives), the service isn't
started again, and one log line says why: `held: <reason>; see docs/operations-compose.md`.
`docker compose stop` of a held container returns at once.

The wrapper's status is in `/run/lorehub/status` (`starting`, `running <pid>`, `held <reason>`).
`docker compose ps` shows `unhealthy` for held; `docker compose logs <service>` shows the reason;
`docker compose exec <service> cat /run/lorehub/status` shows it too.

| Held reason | Meaning | Do |
|---|---|---|
| `maintenance: the hold flag for <role> is set` | `hold/api` or `hold/runner` exists. A maintenance operation set it (the helper's guarded commands); nothing starts the service meanwhile. | Finish the operation. Clearing a flag by hand is for an operator who knows no operation runs; then `docker compose restart <service>`. |
| `incomplete restore: .restore-staging-… exists` (API) | A restore failed or was interrupted (operations.md, Backup and restore, F077). | The repair procedure in operations.md. Never just remove the lock. |
| `lock: …/lorehub.lock exists (pid …)` (API) or `…/runner.lock exists` (runner) | Found at start: left by an unclean stop (power loss, host OOM, a kill), or held by another process (a one-off restore, a second API). | [Stale locks](#stale-locks). |
| `exit 2: usage or configuration` | The service refused its configuration or a token file. | `docker compose logs` shows the message; fix it, then `docker compose restart <service>`. |
| `exit 3: refused` (runner) | The work root is in use or unsafe, the runner token was not accepted (revoked, wrong), or the API speaks another protocol or processor version ([runner.md](runner.md)). | Fix the cause (for a revoked token: `runner add`, store the new token), then restart. |
| `exit 4: an operator must look` (runner) | A worker that may still run kept its work directory ([runner.md](runner.md)). | runner.md's procedure. |
| `the runner exited 0 without being asked to stop` | Stopped on the API's request. | `docker compose restart runner` when appropriate. |

Not held: an exit 1 without a lock (an API start failure such as a port in use, or an unexpected
crash) ends the container with 1 and Docker restarts it, with its delay doubling from 100 ms, as
systemd's `Restart=on-failure` does today. A service killed by a signal (an OOM kill: 137) also
restarts; if it left its lock, the next start holds.

`docker kill` counts as a manual stop: Docker doesn't restart that container. Its lock stays, and
the next `docker compose start` holds on it.

The wrapper removes `LOREHUB_TEST_FAULT` from the service's environment (as systemd's
`UnsetEnvironment=`), and runs the runner at `nice 10`. One-off commands given to the image
(`docker compose run --rm --no-deps api node …`) pass through: the wrapper runs exactly that
command, forwarding SIGTERM and SIGINT, with no hold logic.

### Stale locks

Locks are never taken over or deleted automatically (D016, OD-8). An unclean stop (power loss,
an OOM kill of the service, a kill from the host) leaves `lorehub.lock` or `runner.lock`; the
restarted container is then held on it. Recover with **`./lorehub unlock api`** or
**`./lorehub unlock runner`**, one lock at a time (design §12.3).

**During a failed operation.** `unlock` refuses while an operation guard exists. If a guarded
operation (`resume`, `restore`, `upgrade`, `rollback`) fails because a service is held on a lock
left by an earlier unclean stop, its cleanup has already stopped the service. Check that
`docker compose ps -a <service>` shows it `exited` and that the lock's time (in the record) is
older than the operation, then remove `data/runner/work/runner.lock` (or the API's
`data/lorehub/data/lorehub.lock`, never while a `.restore-staging-*` exists) by hand and run the
operation's continuation again. It stops everything first.

**Running versus held.** `unlock` refuses a service that is *running*: a running service's lock
is its own, so removing it would let a second process in. It accepts a container that is
*stopped*, or *held* by the wrapper. Held means the service never started (or exited) and the
wrapper killed every other process in the container; `unlock` checks both the wrapper's status
(`held …`) and that only Docker's init and the wrapper remain. Stopping such a container (step 2
below) stops nothing that uses the lock: it only keeps Docker from starting the service while the
lock is removed. A container that is `restarting`, `paused`, `starting`, or whose status can't
be read is refused, as is a missing one (`docker compose up --no-start <service>` creates it; it
holds on the lock).

**Checks**, all read-only and all before anything changes; any failure refuses and changes
nothing:
1. No other helper command runs (the lock), and no operation guard exists (another operation
   running or failed). The service's hold flag is not already set by someone else.
2. The service is stopped or held, as above.
3. **The real mount root comes from the container** (`docker inspect`, the bind mount at
   `/var/lib/lorehub` or `/var/lib/lorehub-runner`), not from `.env`; it must be a real path and
   equal this installation's. The lock path follows from the service's configuration, read by the
   service's own loader.
4. The lock is a regular file, not a link, with a complete record (pid, hostname, time, token),
   written on this installation's host (`LOREHUB_HOSTNAME`). A partial or unreadable record, or
   one from another host or the systemd installation, is refused as ambiguous.
5. API: no `.restore-staging-*` in the state directory (a failed restore: its lock is kept on
   purpose; follow operations.md, Backup and restore), and `data/jobs.db` exists.
6. **Nothing else uses the mount root:** no running, paused or restarting container (of any
   project, Compose or not) has a bind mount that is that path, inside it or a parent of it; and
   no host process has an open file, working directory or root on an inode below it (every
   `/proc/<pid>/{fd/*,cwd,root}` compared by device and inode, which also covers processes in
   containers and other mount namespaces). If either inspection can't be completed, it refuses.
7. API: the job store passes the backup check **without being written**: a one-off container
   without network mounts the state directory **read-only**, copies `jobs.db` and `jobs.db-wal`
   into a private tmpfs (refusing if a file changes while it is copied, or a rollback journal
   exists) and runs the backup check (`backupJobStore`, which may checkpoint the WAL it opens) on
   the copy. The helper compares every job store file (`jobs.db`, `-wal`, `-shm`: inode, size,
   SHA-256) before and after, and refuses on any difference. An outstanding WAL stays as it was
   for the API's own start.
8. Runner: the work root's other entries are listed, never touched: the runner judges them at its
   start (F062); an exit 4 stays runner.md's procedure.

**Confirmation.** It prints the service, its state, the mount root, the lock's path, inode and
record, and the checks, then asks you to **type the service's name**. Anything else ends it with
nothing changed. There is no `--yes`.

**Then**, under the operation guard: (1) set `hold/<service>`, so nothing can start the service;
(2) `docker compose stop <service>`; (3) check again that the lock is the same file with the same
content, that no restore staging appeared and nothing else uses the mount root; (4) delete exactly
that file and record it in `control/maintenance.log` ("deleting" with inode, SHA-256 and record
before, "deleted" after); (5) **activate**: clear the flag, `docker compose start <service>`, and
wait until the wrapper reports the service running (past its hold check); (6) **verify**: set the
flag again, so a restart of the service holds, and wait until it is healthy; (7) remove the flag
and release the guard.

**What the guard's step means.** Each step is written into the guard, with the lock's path,
*before* it acts. So the recorded step is the one that had **begun**; its own action may not have
completed. Only the earlier steps' results were confirmed.

**If unlock fails** (a check or command fails, the helper exits normally): the guard stays with
`state=failed at step N: <reason>; cleanup: …`. The cleanup tries to set `hold/<service>` and to
stop the service, then checks each: the flag is a regular file, and the container's state is
`exited` or `created`. Each is recorded as `(confirmed)` or **`NOT confirmed`**. When either is
not confirmed, the helper says so: the service may be running and not held.

**If the helper is killed** (`kill -9`, a closed SSH session without `nohup`, a host crash), there
is no cleanup. The guard stays with `state=running`. The next command prints the step that had
begun and **the state observed now** (the lock present or absent, the hold flag set or not, the
container's state and the wrapper's status):

| Recorded step (had begun) | Confirmed by earlier steps | Not known from the step |
|---|---|---|
| 1 hold flag | the checks and the confirmation | whether the flag was set. The lock is not deleted |
| 2 stop | the flag was set | whether the service stopped. The lock is not deleted |
| 3 check again | the flag was set; the service was confirmed stopped | nothing more. The lock is not deleted |
| 4 delete the lock | every check passed again | whether the lock was deleted (`maintenance.log` writes "deleting" before, "deleted" after) |
| 5 activate (seconds) | the lock was deleted | whether the flag was cleared and the service started: it **may be running, unverified, not held** |
| 6 verify | the lock was deleted; the wrapper reported the service running | whether the flag was set again (if not, a restart would not hold); the service's health |
| 7 finish | the service passed its health check, *then* | its health now; whether the flag was removed |

**Decide from the observed state, not the step alone.** Inspect (`docker compose ps`,
`docker compose logs <service>`, `maintenance.log`). The hold flag only stops a service from
*starting*: if the service is running, it isn't held. When the service should run, remove
`hold/<service>` and `control/operation` by hand, and start or restart it if it is held or
stopped.

Step 5 is the one state the design's "the service stays held" doesn't cover: the service can only
start once the flag is cleared, and the wrapper reads the flag only at start. Step 6 extends the
same possibility until the flag is set again, a moment after the wrapper's report. Both are bounded
to seconds after a lock deletion that came only after every check and the confirmation, and the
guard stays, so every command refuses until the operator resolves it.

`unlock` never deletes anything but that one lock file, and never clears the runner's work root.

**By hand**, if the helper can't be used: the same checks in the same order (`docker compose
stop <service>`; `docker ps --format '{{.Names}} {{.Mounts}}'`; `fuser -vm`, `lsof +D`; no
`.restore-staging-*`; read the lock and check its host), then remove exactly that file and
`docker compose start <service>`.

## Resources

| systemd today | Compose | Note |
|---|---|---|
| Runner `MemoryMax=2G` (runner and every worker) | `mem_limit: 2g`, `memswap_limit: 2g`; the workers are in the runner's cgroup | Verified on cgroup v1 (C1). |
| Runner `MemoryHigh=1536M`; API `MemoryHigh=768M` | none: Compose has no `memory.high` | Lost (OD-14); the hard limits stay. |
| API `MemoryMax=1G` | `mem_limit: 1g`, `memswap_limit: 1g` | |
| (new) | `ingress-gate`, `ingress-relay`: 64 MiB, 32 tasks; `edge`, `net`: 32 MiB, 8 tasks | Profile `cloudflare` only, except `net`. |
| `CPUQuota=400%`, `CPUWeight=50` (runner) | `cpus: 4`, `cpu_shares: 512` | Configured; scheduler effect not measured. |
| `Nice=10`, idle I/O class (runner) | `nice -n 10` by the wrapper; the producer lowers each worker further; no I/O class | I/O priority lost (OD-14). |
| `TasksMax=256`, `LimitNOFILE=4096` | `pids_limit: 256`, `ulimits: nofile: 4096` | |
| `KillMode=control-group`, `TimeoutStopSec` | `stop_grace_period` 90 s / 60 s; then SIGKILL to the container's init, and the kernel kills the rest of its PID namespace | |
| Address families, `RestrictNamespaces` | Docker's default seccomp profile | Broader address families (OD-14). |

Inside the application nothing changes: the 10-minute wall clock, the 1 GiB worker heap, PD-10's
2 GiB download budget, file limits, the 16 MiB report bound and `minFreeMiB`. `/tmp` in each
container is a small tmpfs (it counts against the memory limit); large temporary data lives in
the data directory and the work root, as before.

**Out of memory.** A worker that pushes the runner's cgroup over 2 GiB is killed by the kernel's
OOM killer (the largest process); its attempt fails and is retried by the existing policy, and
the runner goes on claiming. If the runner process itself is killed, the container restarts and
holds on its `runner.lock` ([Stale locks](#stale-locks)); the job becomes claimable again when its
lease (60 s) expires. Only the API publishes, and only a complete result from an attempt whose
lease it still accepts, so no kill can mark a job succeeded without a valid report.

## Networking recovery

| Event | Effect | Do |
|---|---|---|
| `api` or `runner` recreated | Joins the existing namespace; nothing else restarts; the runner reconnects. | nothing |
| `lore` stopped and started | Report reads answer 504 meanwhile, as documented. | nothing |
| `net` recreated (a Lore image change) | Every joined container is left in the old namespace; the published ports reach the new, empty one. | `docker compose up -d` recreates every dependent. |
| `net` killed (not recreated) | The same split. | `docker compose restart` |
| `ingress-relay`, `ingress-gate` or `cloudflared` restarted | Rejoins its namespace (edge's, or LoreHub's for the gate); the tunnel reconnects. | nothing |
| `edge` recreated or killed | `ingress-relay` and `cloudflared` are left in the old namespace: the tunnel is down (closed, never open). | `docker compose --profile cloudflare up -d` |

A new Lore image recreates `net`, and so everything. It stays a separate, owner-approved upgrade
with its own order: the snapshot first, while the checkout still has the old `compose.yaml`
([Upgrading the Lore server](#upgrading-the-lore-server)).

## Backups

Three categories, each with its own command. Run them as root, for example nightly from a root
timer, and keep an encrypted copy of all three off the host.

| Data | Command | Lands in |
|---|---|---|
| Job store and report store, online | `./lorehub backup`: the unchanged [backup.sh](../scripts/ops/backup.sh) inside `api` (needs a running API) | `$LOREHUB_ROOT/backup/lorehub-<time>/` (10001, 0700) |
| Lore store | `./lorehub snapshot-lore [keep, default 7]`: the unchanged [lore-snapshot.sh](../scripts/ops/lore-snapshot.sh) with `LORE_STOP`/`LORE_START` set to `docker compose stop lore` and `start lore` (a Lore outage of a few seconds), then waits for `lore` to be healthy | `$LOREHUB_ROOT/root-backup/lore/<date>/`, `latest` |
| Configuration and keys | `./lorehub backup --config`: [config-backup.sh](../scripts/ops/config-backup.sh) of `$LOREHUB_ROOT/config`, `$LOREHUB_ROOT/secrets` and this checkout's `.env` and `compose.yaml` | `$LOREHUB_ROOT/root-backup/config/config-<time>/` (root, 0700): every key and token |

None of them takes the operation guard or a hold flag: they stop none of LoreHub's writers.
Like every command they are serialized by the locks, and they refuse while a guard exists.
`root-backup/` is root-only and never mounted into a container. A configuration backup lists the
paths it held by absolute name, so it records the installation's root and checkout.

## Restore

`./lorehub restore <backup>` restores a job-store and report-store backup in
`$LOREHUB_ROOT/backup/` (copy one from elsewhere there first) into this installation, under the
operation guard (design §13.2). The ingress that runs is recorded first; then:

1. both hold flags; the ingress, `runner`, then `api` stopped, each confirmed;
2. no `.restore-staging-*` directory and no data directory lock are left from an earlier failure,
   and nothing else uses `$LOREHUB_ROOT/data/lorehub`;
3. [lorehub-restore](../apps/cli/src/lorehub-restore.ts) in a one-off `api` container. It checks
   the backup, takes the data directory's lock, stages, and swaps by rename; the replaced files
   are kept in `data/lorehub/pre-restore-<time>-*` (delete it once the restore is confirmed);
4. `config/api/lorehub.config.json` is saved once as `lorehub.config.json.pre-restore`, and a
   copy without discovery and provisioning replaces it (checked by the API's own loader);
5. `api` starts with it and is healthy on the expected image. Only then does the guard record
   that the restore **reached reconciliation** (`phase=reconciling`, state `reconciling`); the
   runner and the ingress stay stopped.

**Reconcile** what the backup can't know, as for systemd
([operations.md, Backup and restore](operations.md#backup-and-restore)): discovery decisions and
targets, grants and community marks, repositories created since. In the reconciliation window
(and only then) `./lorehub admin ...` is allowed while `api` runs (logged in `maintenance.log`).

Then **`./lorehub resume`**. It first fences everything again (both flags; the ingress, runner
and api stopped and confirmed) and checks the data directory for restore leftovers, so it is safe
after a resume that failed or was killed. It then puts the configuration back, starts `api`, then
`runner` (checking that it claims), aligns `issuer` and the ingress containers to the image,
starts the ingress recorded when the restore began, checks every container's image ID, and only
then removes the guard. A failed or killed resume can simply be run again. `resume` is refused
unless the restore recorded reaching reconciliation.

The Lore store is not part of `restore`. Restoring it in place is the systemd procedure
([operations.md, Lore server backup and restore](operations.md#lore-server-backup-and-restore))
with `docker compose stop lore` and `start lore` instead of `systemctl`; C3 has no helper command
for it and did not exercise it.

### A failed restore

Any failure puts the installation in the **held state** (design §13): the guard stays with
`state=failed at step N: <reason>; cleanup: ...`, both hold flags are set, and the ingress,
`runner` and `api` are stopped. Each part of that cleanup is reported as observed, or as
**NOT confirmed**; check `docker compose ps` and `hold/` first if anything is unconfirmed. `net`,
`lore` and `issuer` keep running, so Lore keeps serving pushes. A *killed* helper leaves
`state=running` with a pid that no longer runs.

Until a restore reaches reconciliation, **whether the backup is applied is not known** (it may be
fully, partly or not at all), so the helper never assumes either. `resume` and `admin` are
refused. There is one continuation: **`./lorehub restore <backup>` again**, which takes the guard
over and runs the whole restore from step 1. It refuses while restore leftovers remain:

- the staging directory `data/lorehub/.restore-staging-*` (the wrapper also keeps the API held
  while it exists), or
- the data directory's lock `data/lorehub/data/lorehub.lock` with the API stopped.

**Repair by hand** before restoring again. Read the restore tool's message in the output (and
`maintenance.log`). If it said the originals **could not all be put back** (F077), put them back
from `data/lorehub/pre-restore-*` as it says. Then delete the staging directory and the lock
(`unlock` is refused under the guard). An unclean stop of the API (a host or daemon restart)
also leaves the lock: check its record, it names the process that held it.

**There is no way to give a restore up.** Once a restore has begun, nothing proves that the store
is still the one from before it (a retry's early failure, or its "nothing was changed", speaks
only for that retry). The installation returns to service only through a restore (of the same or
another backup) that reaches reconciliation, then `resume`.

### Restore onto a new host

The tested sequence, as root, on the new host with the checkout of the same release:

1. Build the image: `LOREHUB_IMAGE=lorehub:<version> deploy/container/build.sh` (a temporary
   `.env` from `.env.example` with the new `LOREHUB_ROOT` is enough for the build).
2. `./lorehub restore-config <config backup> <new root>`. It checks `SHA256SUMS`, then every
   member of `config.tar`: only `<root>/config`, `<root>/secrets`, one checkout's `.env` and
   `compose.yaml`, regular files and directories only. It extracts `config/` and `secrets/` with
   their numeric owners and modes (compared with `tar --compare`), and writes
   `<new root>/control/env.restored` (the backup's `.env` with `LOREHUB_ROOT` set to the new
   root) and `control/compose.yaml.restored`. It writes nothing outside the new root, which must
   not exist yet (or be empty).
3. Compare `compose.yaml.restored` with the checkout's `compose.yaml`. Install the restored
   settings: `install -m 600 <new root>/control/env.restored .env`, and set `LOREHUB_IMAGE` in it
   to the tag built in step 1 (an image ID recorded by an upgrade is the old host's).
4. The Lore store: `install -d -m 755 <new root>/data` and
   `rsync -aHAX --numeric-ids <Lore snapshot>/ <new root>/data/lore/`.
5. **`./lorehub setup --restore <stores backup>`**: `setup` with every restored key, token and
   configuration kept, refusing a root that already has a job store. At its step 9 it copies the
   backup into `backup/`, restores it with `lorehub-restore` and applies the reconciliation
   configuration **before** the API first starts; the API then starts without discovery and
   provisioning. Step 10 finds the restored runner record matching the restored runner token.
   It records the new daemon, holds the runner, and ends in the restore's reconciliation window
   (guard `restore`, `reconciling`): the runner and the ingress have not started. A failure is
   continued with `./lorehub setup --resume` (the stores are not restored twice).
6. Reconcile, then `./lorehub resume`, as after a [restore](#restore).

### Restore drill

`./lorehub restore-drill <new root> <config backup> <stores backup> <Lore snapshot>` restores all
three into a new root on this host and starts it in isolation, without stopping or changing the
running installation (which may also be stopped):
1. the configuration, as `restore-config`;
2. the Lore snapshot into `data/lore`, compared with `rsync -n` afterwards;
3. the stores with `lorehub-restore`; the report store compared with `reports.tar`, and every
   table of the job store compared row for row with the backup's (counts and SHA-256);
4. the rest of the tree, then every owner and mode checked as `setup` does;
5. `issuer`, `lore` and `api` of the new root in throwaway containers in a namespace of their own
   **without a network and with no published port**, the API with discovery and provisioning
   off: its health, `lorehub-admin status`, and the restored Lore server's repositories and
   branch heads (compared with the running installation's, if it runs).

The throwaway containers are removed at the end, also on failure. The drill writes its log to the
new root's `control/maintenance.log`, never to the installation's. Delete the new root afterwards
(`rm -rf`); it holds every key.

## Upgrades

If the new release pins another Lore image, start with
[Upgrading the Lore server](#upgrading-the-lore-server): its order matters. Otherwise, build the new
image first, under a new tag, with the documented build:
`LOREHUB_IMAGE=lorehub:<version> deploy/container/build.sh` (after an upgrade `.env` holds an
image ID, which `build.sh` refuses as a tag). Then:

```sh
./lorehub upgrade lorehub:<version>
```

Before anything is stopped it refuses: an image whose `io.lorehub.processor-version` label
differs from the `PROCESSOR_VERSION` its code exports; another processor version than the
running API's ([Processor-version change](#processor-version-change)); `api` and `runner` on
different images, or not on `LOREHUB_IMAGE`'s (an installation already mixed); the image it
already runs; a stopped API. Then, under the guard (design §13.3):

| Step | |
|---|---|
| 4 | the guard, with both image IDs and the running ingress recorded before anything changes; both hold flags |
| 5–7 | the ingress, `runner`, `api` stopped, each confirmed (running jobs are not waited for: they are retried after their lease) |
| 8 | an offline backup with the **old** image, and `upgrade.json` in it (both image IDs, the processor and schema versions, the time: the loss boundary of a later rollback) |
| 9 | `.env`: `LOREHUB_IMAGE=<the new image's ID>`; the old file in `.env.previous` |
| 10 | `api` on the new image (its job store migrations run here): image ID, health, processor version, no unfinished jobs of another processor version, nothing blocked |
| 11 | `runner` on the new image: image ID, health, and a claim seen by the API without a processor-version refusal |
| 12 | `issuer` and the ingress containers on the new image (`issuer` recreated and healthy; the stopped ingress containers recreated but not started) |
| 13 | the recorded ingress started, still running without a restart 5 s later; every container's image ID |
| 14 | the guard removed |

**`.env` is pinned to the image ID** the upgrade verified, not to the tag: a tag can be moved by
a later build, and Compose would then recreate the containers on another image. Keep the old
image on the host (by ID) for as long as a rollback may be needed.

**A failure** at any step ends in the held state described under
[A failed restore](#a-failed-restore); the guard records each completed record (images, backup,
whether step 10 began). The continuations:
- `./lorehub upgrade --resume` checks the recorded new image again, holds and stops again,
  takes the offline backup only if step 8 never completed, and repeats steps 9 to 14 with every
  check. If the cause wasn't fixed it fails at the same step, held again.
- `./lorehub upgrade --abort` works **only if step 10 never began** (no new code ran): it puts
  `.env.previous` back, starts the old `api` and `runner` (checking their image IDs and health)
  and the recorded ingress, and removes the guard. Nothing is lost.
- After step 10 `--abort` refuses (the new API may have migrated the job store); go back with
  `./lorehub rollback <the upgrade's backup>`, which continues under the same guard.

During a continuation the installation is intentionally mixed (for example `issuer` still on the
old image). Only then, and only under an `upgrade` or `rollback` guard that records both image
IDs, the identity check tolerates a container whose image reference and image are one of the
two recorded ones and that Compose would keep with that reference; anything else still differs
and is refused. There is no general bypass.

**Reports refused before the fix for #72** (`forbidden_content` for ordinary paths such as
`TMP Settings.asset`) stay failed after the upgrade. List them with
`./lorehub admin jobs --state failed` and start each again with `./lorehub admin retry <id>`.

### Upgrading the Lore server

A release that pins another Lore image in `compose.yaml` changes two things. Each has its own
switch and its own way back, and neither switch does the other's part:

| What changes | Switched by | Way back |
|---|---|---|
| The Lore server's image: `net`, `lore` and, with the `cloudflare` profile, `edge` | the release's `compose.yaml`, then `docker compose up -d` | the Lore snapshot |
| LoreHub's own image, which contains the Lore SDK | `build.sh`, then `./lorehub upgrade` | `./lorehub rollback` |

**Take the snapshot before the checkout changes.** Once the checkout holds the new `compose.yaml`,
every helper command refuses (`Compose would recreate …`), `snapshot-lore` included, until Compose
has recreated the containers ([The installation's identity](#the-installations-identity)). If the
checkout changed too early, check out the old release again and take the snapshot then; nothing
has been touched.

Run the commands as root in the checkout, one at a time, and stop if one fails. `<old>` and `<new>`
are the two releases (tag or commit). Plain `docker compose` commands include the profile's
services, because `COMPOSE_PROFILES` is in `.env`.

1. **Prepare.** Nothing stops. Read the new release's Lore notes (for 0.16,
   [lore-0.16.md](lore-0.16.md#upgrading)). They must say that the old LoreHub image works with the
   new server, because this order runs that pair between steps 3 and 5. The image is pinned by
   digest, so you pull exactly the one whose signature the notes record.

   ```sh
   git rev-parse HEAD                                  # <old>: write it down
   git fetch origin
   git show <new>:compose.yaml | grep -m1 loreserver:  # the new Lore image
   docker pull <new Lore image>
   ```

2. **Back up, still on the old release.** Ask everyone to stop pushing.

   ```sh
   docker compose ps                                   # everything running; healthy where it has a check
   ./lorehub backup --config                           # configuration, keys, the old .env and compose.yaml
   ./lorehub snapshot-lore                             # last, right before step 3
   ```

   Write down the snapshot's path: it is the server's only way back. Don't rely on `latest`, which
   moves with the next snapshot, and copy the snapshot elsewhere if you want it longer than the
   seven that are kept. Both helper commands refuse while an operation guard exists: finish that
   operation first.

3. **Switch the Lore server.** Compose recreates every container, so Lore and LoreHub are both down
   for a moment: about ten seconds when this was rehearsed with a nearly empty store.

   ```sh
   git checkout <new>
   docker compose up -d
   ```

4. **Check the server.** Wait until `docker compose ps` shows every health check `healthy`.
   `admin status` answering again shows that the containers match the checkout. If the server
   doesn't come up, go back (below) before anyone pushes.

   ```sh
   docker compose ps
   docker compose exec -T lore loreserver --version
   ./lorehub admin status
   ```

5. **Switch LoreHub's image.** The checkout is the new release now, so this builds the new SDK in.
   `upgrade` takes its own backup and prints its path at the end: write it down.

   ```sh
   LOREHUB_IMAGE=lorehub:<version> deploy/container/build.sh
   ./lorehub upgrade lorehub:<version>
   ```

6. **Check the SDK**, then push a small change and open its report. If that works, people can push
   again.

   ```sh
   docker compose exec -T api node -p 'require("./node_modules/@lore-vcs/sdk/package.json").version'
   ```

**Going back.** Undo only what needs it; to undo both, LoreHub's image first.

- **LoreHub's image:** `./lorehub rollback <the upgrade's backup>` ([Rollback](#rollback)).
- **The Lore server:** put the snapshot back, because the old server isn't known to read a store the
  new one has written to. `<root>` is `LOREHUB_ROOT`; the replaced store stays there until you delete
  it.

  ```sh
  docker compose stop
  mv <root>/data/lore <root>/data/lore.replaced-$(date +%F_%H%M)
  rsync -a <snapshot>/ <root>/data/lore/
  git checkout <old>
  docker compose up -d
  ```

  Then check as in step 4: it should print the old version. **Everything pushed after the snapshot
  is gone from the server.** Working copies that pushed nothing since then go on as before. Lore
  refuses to push a lost revision again from the working copy that made it (`Branch main already
  exists, use switch instead`): clone the repository into a new folder, copy the lost files there,
  commit and push.

## Rollback

This is the way back from `./lorehub upgrade`. The Lore server's is under
[Upgrading the Lore server](#upgrading-the-lore-server).

Never automatic. `./lorehub rollback <upgrade backup>`:
1. reads `upgrade.json`; the old image (by ID) must still be on the host;
2. the guard: it continues a failed or interrupted upgrade with the same id, or its own earlier
   rollback of that backup; any other guard refuses. Without a guard it takes one, but only if
   the installation runs one of the upgrade's two images;
3. holds and stops the ingress, `runner` and `api`;
4. runs the **old** image's non-mutating job store check on a copy of the live store:
   - **accepted** (the new version made no migration): an **image-only** rollback. `.env` back
     to the old image, the old `api` (image ID, health, processor version), `runner` (claims),
     `issuer` and ingress containers, the ingress, every image ID, the guard removed. Nothing is
     lost and no reconciliation is needed;
   - **refused** (a newer schema): a **restore rollback**. It prints the loss boundary (the
     backup's time) and what is lost after it, and continues only if the operator **types that
     time**. Anything else leaves the installation held and nothing restored; run the rollback
     again to confirm. It then restores the backup with the old image, applies the
     reconciliation configuration and starts the old `api`; the guard stays `reconciling`.
     Reconcile as after a restore, then `./lorehub resume`.

Once a rollback has chosen a restore rollback (`mode=restore` in the guard), a retry keeps it: it
never checks the store again (an interrupted restore may already have put the backup's older
store in place, which the old image would accept), but asks for the typed time again and repeats
the restore and its reconciliation. If the helper itself can't run, there is no manual
substitute for this path: repair the helper (a fresh checkout of the same release) and run the
rollback again.

## Processor-version change

Not supported yet (deferred): `./lorehub upgrade` refuses an image whose processor version differs
from the running API's. Don't change the processor version of a Compose installation until the
helper implements design §13.3's procedure.

## Lore snapshot interrupted

`snapshot-lore` stops `lore` for the copy and starts it again, also on failure. If it is killed (or
the host stops) meanwhile, `lore` may stay stopped: `docker compose start lore`. The
`root-backup/lore/.incoming-*` staging directory it leaves is removed by the next run; `latest`
and the dated snapshots are never touched by an incomplete run.

## Security boundaries

- **Docker access is root.** The daemon runs as root; anyone in the `docker` group can bypass
  every boundary here (the ingress gate, hold flags, published addresses). There are no separate
  user namespaces: uid 10002 in the runner is uid 10002 on the host.
- **Secrets** are bind-mounted files only, readable by their one service. None is an environment
  variable, a build argument, a Compose `secrets:` entry or an image layer; `docker inspect` and
  `docker history` show none (checked in C1).
- **The runner can't read the API's state**: it is not mounted there at all, and the UIDs and
  modes differ. It can reach the API's loopback listeners, which need their tokens, as on systemd.
- **The tunnel** (profile `cloudflare`) is in its own namespace: it reaches LoreHub only through
  `ingress-gate`, and only an API that requires sign-in, checked on every connection
  ([Access](#access)).
- **Development mode** is as open as with systemd ([Access](#access)).
- **Images** are pinned by digest: Node (build), Lore, cloudflared. Verify the Lore image's cosign
  signature when changing its pin (design §3; the command for the current pin:
  [lore-0.16.md](lore-0.16.md#the-images-signature)). LoreHub's own image is built locally;
  publishing and signing it is a later step (OD-5).
- Never set `LOREHUB_TEST_FAULT`; compose.yaml doesn't, and the wrapper removes it.

## Verification (C1)

Stage C1's checks ran on a disposable WSL2 Ubuntu 22.04 host (Docker Engine 29.1.3, Compose
2.40.3, **cgroup v1**), with synthetic data only. That is partial evidence, **not** the design's
target environment. The acceptance run on a clean native Ubuntu LTS host with cgroup v2, including
a real host reboot, is outstanding and awaits the owner's decision. So is a real Cloudflare Access
application and tunnel (a stand-in was used), and LAN clients. Until then this distribution is
not certified for a supported target. Details are in the C1 pull request.

## Verification (C2)

**Review fixes (F143–F147)**, on the same disposable WSL host with synthetic data: a port in use
refused before anything was written; a changed `LOREHUB_ROOT`, image reference or `LORE_BIND`
with the old containers running, a container of another profile, another daemon ID and
`DOCKER_HOST` all refused (`setup`, `admin`, `unlock`, `mint-token`), and nothing was created
under the other root; `admin` refused while another command held either lock and under an unlock
guard or a setup guard before step 10, and ran only `runner list|revoke` at step 10;
`unlock api` with an outstanding WAL (292 KB of frames after a kill of the API) left `jobs.db`,
`-wal` and `-shm` byte-identical through a declined confirmation and a refusal, then recovered
with the WAL's record intact; `unlock runner` killed at step 6 left the guard and the hold flag, the
next command named the state, and a restart held. The step-5 window was not hit by a kill.

The helper's checks ran on the same kind of disposable WSL2 Ubuntu 22.04 host (Docker Engine
29.1.3, Compose 2.40.3, cgroup v1), with synthetic data only: two fresh installations
(development mode with the `local` profile; `cloudflare-access` without a tunnel), a push of a
committed Godot fixture to a report, every `unlock` refusal listed under
[Stale locks](#stale-locks), recovery of both locks after a kill from the host, interrupted and
concurrent commands. The `cloudflare` profile's tunnel token installation and a real Cloudflare
Access application were **not** run (not authorized). The pre-migration target validation on
native Ubuntu LTS with cgroup v2 and a real reboot (F142) remains outstanding: this is not a
supported-target certification. Details are in the C2 pull request.

## Verification (C3)

On the same kind of disposable WSL2 Ubuntu 22.04 host (Docker Engine 29.1.3, Compose 2.40.3,
cgroup v1) with synthetic data only (a Godot fixture pushed to a report, an enrollment, a grant
by subject), and test-only images derived from one build (one with a synthetic job store
migration 8 that exists only in that test image):
- the three backups, then a drill into a fresh root: every job store table equal to the backup's,
  the reports equal to `reports.tar`, the repository and branch head served by the restored Lore,
  895 common paths with identical numeric owners and modes; the original installation (stopped
  for the comparison) byte-for-byte unchanged, owners, modes and times included;
- an upgrade without a migration and its image-only rollback; an upgrade with the synthetic
  migration, a push after it, a rollback refused for a wrong typed boundary (held), then through
  the backup, reconciliation and `resume`; the later revision's report made again by discovery;
- refusals of an inconsistent label, a processor-version change, an already mixed `runner`, and
  the running image;
- a restore killed while staging: held; `resume`, `upgrade` and `unlock` refused (also with the
  guard moved aside), the wrapper holding a manually started API; after the repair the restore
  was run again;
- after the review (F149–F151): a restore SIGKILLed at step 4, after the swap: `resume` and
  `admin` refused, `restore` again reached reconciliation, where `admin status` was allowed; a
  `resume` failed on a stale `runner.lock` from an earlier host restart (held, cleaned up); with
  the lock removed by hand as [Stale locks](#stale-locks) says, a `resume` SIGKILLed at its step
  6, with the runner running and no hold flags, then `resume` again fenced first and completed
  (the recorded ingress running and every image ID the expected one when the guard disappeared;
  a later revision's report ready); the ingress record and its refusal of an unreadable state
  (F151) by unit tests only;
- after the review (F152): [Restore onto a new host](#restore-onto-a-new-host) as written, into a
  fresh root on the same host with the original installation stopped (one Compose project at a
  time): `setup --restore` first failed at its step 9 because `net` was not running (fixed: it now
  starts `net` before the one-off restore; nothing had been changed), then `setup --resume`
  restored the stores, kept the restored runner token, and stopped in reconciliation; `admin
  status` there, `resume` completed, and the report pushed before the backups was served;
- a processor-version change refused before anything changed (no guard, nothing stopped);
- after the re-review (F149, rollback): an upgrade to the synthetic-migration image, then a
  restore rollback SIGKILLed when its step 7 began; the guard's `restored=1` line was then deleted
  by hand to stand for a kill just before it was written (the live job store was by then the
  backup's schema 7, which the old image accepts). The retry kept `mode=restore`: no store check,
  the typed time asked again, the restore repeated, reconciliation reached; `resume` refused
  before it and completed after it, every image ID the old one, an earlier report served. The
  first retry, started at once, was refused while the killed helper's child still held the host
  lock;
- before the review's revision (with the then-current helper): upgrades failed at step 11 (runner configuration made unreadable) and at step 13 (a foreign
  listener on local-access's port), each held, with `upgrade`, `restore`, `unlock`, `admin` and
  `--abort` refused meanwhile; `--resume` completed with ingress running and every image ID the
  new one when the guard disappeared; a failure at step 8 then `--abort`.

The `cloudflare` profile's paths (cloudflared, the ingress gate and relay during upgrades), an
in-place Lore restore and a restore onto a different machine were **not** run.
This is not a supported-target certification (F142 remains outstanding).

## Verification (C4)

**Migration from systemd**, rehearsed on synthetic data with a pre-cutover rollback and a cutover:
[migration-compose.md, Rehearsal](migration-compose.md#rehearsal-c4).

**Target host (F142).** A disposable virtual machine: Ubuntu 24.04.5 LTS from Canonical's cloud
image (checksum verified), kernel 6.8.0-147-generic, cgroup v2 (`cgroup2fs`), 6 vCPUs and 9 GiB,
under KVM (QEMU on the WSL2 kernel of a Windows 11 workstation: a guest with its own kernel and
init, not WSL itself). Ubuntu's `docker.io` 29.1.3 (cgroup v2, systemd driver), Compose 2.40.3,
no snap. LoreHub `a2c5fe8`, built with `build.sh` from a fresh clone (processor version 5).

| Check | Result |
|---|---|
| Clean host | a fresh clone could not run `deploy/container/build.sh` as documented: the file was committed without its execute bit (fixed in C4) |
| Installation | `setup --restore` from the migrated systemd installation; `docker compose ps` all healthy |
| cgroup v2 limits | api `memory.max` 1 GiB and `pids.max` 256; runner 2 GiB, 256, `cpu.max` 4 CPUs; issuer 128 MiB; net 32 MiB |
| Push to report | a Godot fixture (`godot-diff`, diffed) and the owner's synthetic Blueprint (`uasset-diff`, diffed), through discovery and the runner, after the cutover and again after the reboot |
| Recreated namespace | the cutover recreated `net`, `issuer`, `lore` and `api`: every service reachable again |
| Host reboot | `systemctl reboot` of the guest (new boot id): Docker started every service, all healthy and `running`, none held, no guard; the helper's identity checks passed; the same limits; reports made afterwards |

Not run here: the other C1 acceptance items (worker and runner OOM, isolation checks, holding,
forwarder reach), a real Cloudflare tunnel and Access application, LAN clients on another machine,
and bare metal. The real installation was not touched.
