# Operating LoreHub with Docker Compose

How to run LoreHub on one Linux host as one Docker Compose project: the image, the services,
the host layout, first setup, access, day-to-day operation and recovery. The design and its
reasoning are in [design/docker-compose-distribution.md](design/docker-compose-distribution.md)
(stage C1). The systemd installation stays documented in [operations.md](operations.md); every
contract described there (loopback listeners, the separate runner, API-owned jobs and report
publication, authenticated least-privilege Lore over TLS, grants, backups) is unchanged here.

**Status (stage C1).** The image, `compose.yaml`, the entry-point wrapper and this document. Not
yet built: the `lorehub` helper (`setup`, `mint-token`, `unlock`: stage C2) and the guarded
`backup`, `restore`, `upgrade` and `rollback` commands (C3); migration from systemd (C4). Until
then, the first setup and lock recovery are the manual steps below. Nothing here migrates or
touches an existing systemd installation.

**Supported platform (OD-4):** linux/amd64, rootful Docker Engine with Compose v2 (Ubuntu LTS),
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
| `lore` | `ghcr.io/epicgames/lore/loreserver:0.15.0@sha256:b4b52227…` | 10004 | The team's repositories: QUIC and gRPC on 41337 (TLS, JWT), health on 41339. |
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
    lore/local.toml                    root 0644   → lore /etc/lore/config/local.toml (ro)
    lore-ca.pem                        root 0644   → api, runner /etc/lorehub/lore-ca.pem (ro)
  secrets/                             root 0700   never in an image, environment or compose.yaml
    ca/ca.key                          root 0600   move it offline after setup (operations.md, TLS)
    issuer/issuer-key.pem              root 0600   only in one-shot mint runs
    issuer/public/                     root 0755   → issuer (ro)
    lore-tls/server-{chain,key}.pem    dir 10004 0700, files 10004 0600  → lore (ro)
    api/lore.token                     dir 10001 0700, file 10001 0600   → api (ro)
    runner/{runner,lore}.token         dir 10002 0700, files 10002 0600  → runner (ro)
    cloudflared/tunnel.token           dir 65532 0700, file 65532 0600   → cloudflared (ro)
    people/                            root 0700   team tokens until handed over
  data/lore/                           10004 0700  → lore /data (the Lore store)
  data/lorehub/                        10001 0700  → api /var/lib/lorehub (data/: jobs.db, clones,
                                                     admin.token, lorehub.lock; reports/)
  data/runner/                         10002 0700  → runner /var/lib/lorehub-runner (work/, runner.lock)
  backup/                              10001 0700  → api /backup
  hold/                                root 0755   → api, runner /run/lorehub-hold (ro): hold flags
```

The UIDs 10001–10006 are **host** UIDs: rootful Docker without `userns-remap` runs containers in
the host's user namespace. Make sure no host user or group already has them
(`getent passwd 10001`, …, `getent group 10001`, …), so that no host account owns LoreHub's files.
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

## First setup (manual until C2)

As root on the host, in the checkout, with `.env` set. Synthetic or real, the steps are the same;
the commands mint tokens, so run them on the host only.

1. **Directories**, with the owners and modes of [Host layout](#host-layout):

   ```sh
   . ./.env; R=$LOREHUB_ROOT
   install -d -m 0755 "$R" "$R/config" "$R/config/lore" "$R/hold"
   install -d -m 0750 -o 0 -g 10001 "$R/config/api"
   install -d -m 0750 -o 0 -g 10002 "$R/config/runner"
   install -d -m 0700 "$R/secrets" "$R/secrets/ca" "$R/secrets/issuer" "$R/secrets/people"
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
| `maintenance: the hold flag for <role> is set` | `hold/api` or `hold/runner` exists. A maintenance operation set it (C2/C3 helpers); nothing starts the service meanwhile. | Finish the operation. Clearing a flag by hand is for an operator who knows no operation runs; then `docker compose restart <service>`. |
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

Locks are never taken over automatically (D016, OD-8). Until C2's guarded `lorehub unlock`, recover
by hand, one lock at a time:

1. `docker compose stop <service>` (it is held, so this is immediate).
2. Make sure nothing else uses that mount root: no other container has it mounted
   (`docker ps -a --format '{{.Names}} {{.Mounts}}'`), no host process has files open below it
   (`fuser -vm "$LOREHUB_ROOT/data/lorehub"`, `lsof +D`), and no restore or other maintenance
   runs.
3. API only: no `.restore-staging-*` in `data/lorehub/`. If there is one, stop here: it is a
   failed restore (above).
4. Read the lock: `cat "$LOREHUB_ROOT/data/lorehub/data/lorehub.lock"` or
   `"$LOREHUB_ROOT/data/runner/work/runner.lock"`. Its host must be the namespace's (`lorehub`).
   The pid means nothing across containers: PID namespaces restart numbering.
5. Remove exactly that file, then `docker compose start <service>` and check it becomes healthy.
   The runner judges its leftover work directories itself at start (F062): an exit 4 is
   runner.md's procedure.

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

Upgrades of the Lore image (both `net` and `lore` use it) stay separate, owner-approved Lore
upgrades: take a Lore snapshot first, change the pinned digest, then `docker compose up -d`.

## Backups (until C3)

| Data | Command |
|---|---|
| Job store and report store, online | `docker compose exec -T -w /opt/lorehub/app/scripts/ops api sh backup.sh /backup` runs the unchanged [backup.sh](../scripts/ops/backup.sh); the backup lands in `$LOREHUB_ROOT/backup/lorehub-<time>/` (0700, owner 10001) |
| Lore store | `docker compose stop lore`, copy `$LOREHUB_ROOT/data/lore` (for example `rsync -aHAX --numeric-ids`), `docker compose start lore`. `lore-snapshot.sh` still assumes systemd until C3. |
| Configuration and keys | [config-backup.sh](../scripts/ops/config-backup.sh)'s approach, as root, on `$LOREHUB_ROOT/config`, `secrets`, `.env` and `compose.yaml` |
| Off-host | an encrypted copy elsewhere, as today |

Restores, upgrades and rollbacks of a Compose installation are C3's guarded helpers (design §13).
Until then, an upgrade is the design's ordered procedure done by hand: stop ingress, stop the
runner, stop the API, take an offline backup, build or pull the new image, then start and check
the API, the runner and the issuer in that order, comparing each container's image ID
(`docker inspect -f '{{.Image}}'`) with the one recorded. A raw `docker compose up -d` can leave
`api` and `runner` on different images; the API's claim check still refuses a runner of another
processor version (409, runner exit 3, held).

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
  signature when changing its pin (design §3). LoreHub's own image is built locally; publishing
  and signing it is a later step (OD-5).
- Never set `LOREHUB_TEST_FAULT`; compose.yaml doesn't, and the wrapper removes it.

## Verification (C1)

Stage C1's checks ran on a disposable WSL2 Ubuntu 22.04 host (Docker Engine 29.1.3, Compose
2.40.3, **cgroup v1**), with synthetic data only. That is partial evidence, **not** the design's
target environment. The acceptance run on a clean native Ubuntu LTS host with cgroup v2, including
a real host reboot, is outstanding and awaits the owner's decision. So is a real Cloudflare Access
application and tunnel (a stand-in was used), and LAN clients. Until then this distribution is
not certified for a supported target. Details are in the C1 pull request.
