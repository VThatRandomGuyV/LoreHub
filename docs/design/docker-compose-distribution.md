# Design: single-host Docker Compose distribution

Status: **Approved.** Merged as PR #48 (`e0e305a`, reviewed head `af5b273`); the owner accepted
OD-1 to OD-15 as revised on 2026-12-12. Stage C1 is implemented in [`Dockerfile`](../../Dockerfile),
[`compose.yaml`](../../compose.yaml), [`deploy/container/`](../../deploy/container/) and
[operations-compose.md](../operations-compose.md); stage C2 in the [`lorehub`](../../lorehub)
helper and [`deploy/container/helper.ts`](../../deploy/container/helper.ts); stage C3 in the same
helper's backup, restore, upgrade and rollback commands; C4 is not.
The text below is the design as reviewed: §15's "open owner decisions" wording predates that
acceptance. Code baseline of the design: main `3d6b6ab` (PR #47, processor version 5). Planning
read at `d1f15f5`.

**Where the implementation differs (C1 to C3).** operations-compose.md is authoritative:
- The owner-accepted Cloudflare topology (F140): `cloudflared` in its own namespace held by
  `edge`, reaching the API only through `ingress-relay` and `ingress-gate` (uid 10006, a socket
  volume); `ingress-check` still gates its start. UID 10006 (and 65532 with that profile) joins
  the UIDs setup refuses when a host account has them.
- The image is built only by `deploy/container/build.sh` from the committed tree (F141);
  Compose and `setup` never build.
- Per-service configuration directories (`config/api/`, `config/runner/`) instead of §8's single
  files.
- `compose.yaml`, `.env` and the helper stay in the checkout, not in `LOREHUB_ROOT` (§8), and
  the two must not overlap.
- Besides the operation guard (§13), every helper command, `admin` included, holds two
  exclusive `flock`s while it runs (the host's `/run/lock/lorehub.lock` and `control/lock`);
  `setup` takes the guard too, with `setup --resume` as its continuation. `admin` refuses under
  any guard except `runner list|revoke` while a setup failed at runner registration.
- Every command first checks the installation's identity: the local daemon recorded at setup
  (`control/daemon`) seeing the host's root, and every existing project container matching what
  Compose resolves now (`docker compose up --dry-run` would recreate none). A mismatch is refused.
- `unlock` makes every check read-only and asks for confirmation **before** it
  takes the guard, sets the hold flag and stops the (held or stopped) container, then checks the
  lock again before deleting it (§12.3's order with the refusals moved first, so a refusal changes
  nothing). §12.3 check 5's job store check runs on a private copy (the state directory mounted
  read-only), so it can't checkpoint the WAL. §12.3 step 9 is split into activate (flag cleared,
  start, until the wrapper runs the service), verify (flag set again, health) and finish; a helper
  killed during activation (or before verification sets the flag again) can leave the service
  running and not held, a bounded exception to "the service stays held". The guard's step is the
  step that had begun, not one that completed; the helper reports it with the observed state, and a
  failed unlock records whether its cleanup (flag, stop) was confirmed (operations-compose.md,
  Stale locks).
- The tunnel token reaches `setup` as a root-only file named by `CLOUDFLARE_TUNNEL_TOKEN_FILE`.
- C3: a configuration backup holds `<root>/config`, `<root>/secrets` and the **checkout's**
  `.env` and `compose.yaml` (they stay in the checkout). `restore-config` writes them as
  `<new root>/control/env.restored` (`LOREHUB_ROOT` rewritten) and `compose.yaml.restored`,
  never outside the new root; the operator installs them. Lore snapshots and configuration
  backups go to a root-only `<root>/root-backup/` (never mounted).
- C3: the restore drill is a helper command, `restore-drill`, running the new root's `issuer`,
  `lore` and `api` in a throwaway namespace without a network or published port.
- C3: an upgrade pins `.env` to the new image's **ID** (the old file in `.env.previous`), since a
  moved tag would make Compose recreate on another image; `build.sh` refuses an ID as its tag.
  During a guarded `upgrade` or `rollback` continuation the identity check tolerates containers on
  either recorded image when Compose would keep them with that reference; nothing else.
- C3: `admin` also runs while a `restore` or `rollback` is `reconciling` with the API running.
  `backup` and `snapshot-lore` take no guard (they refuse under one). A rollback whose old code
  accepts the live job store unchanged needs no reconciliation.
- C3: the processor-version change (§13.3) is deferred: `upgrade` refuses any image of another
  processor version, and there is no `--processor-change` option. `--drain` is not implemented
  (a stopped runner's jobs are retried after their lease).
- C3 (owner-narrowed scope): `resume` runs only after a restore or restore rollback recorded
  reaching reconciliation (`phase=reconciling`, after the swap, the reconciliation configuration
  and a healthy API), and always fences everything first. A restore that didn't get there has one
  continuation, the whole restore again; there is no `restore --continue` and no way to give a
  restore up. A rollback that chose restore mode keeps it on retry and repeats the restore. The ingress that ran is recorded right after the guard is
  taken, before any flag, stop or cleanup, and an unreadable container state refuses.
- C3: recovery onto a new host is `restore-config`, then `setup --restore <stores backup>`, which
  restores the stores before the API first starts and ends in the restore's reconciliation
  window (the runner and ingress not started). There is no manual undo of a failed upgrade:
  recovery is the helper's `--resume`, `--abort` or `rollback`.

**Revision 3** answers the re-review of `605dd34` (planning `d1f15f5`), which left two narrow
findings open:
- **F136:** the exclusive operation guard is now separate from the per-role hold flags (§§8, 12,
  13). An upgrade keeps the guard through every check and the ingress activation. Failure and
  resume are defined (§13.3).
- **F139:** every probe directory gets a unique Compose project and image tag. The probe refuses
  ports and projects that aren't its own, and the scripts use absolute paths with quoted bind
  arguments (`scripts/compose-probe/`).

**Revision 2** answers the review of `ee651e7` (planning `9b34454`, F134–F139). It changes:
- stale-lock recovery: exclusive maintenance, refusal of failed-restore and ambiguous states,
  separate API and runner locks (§12.3, F134);
- conditional provisioning, a guard against a tunnel to development mode, and the forwarder's
  real reach (§§7.2, 9.1, 10, F135);
- upgrade order, image identity and rollback (§§6, 13, F136);
- migration fencing, cutover and fresh-root configuration restore (§§13.2, 14, F137);
- the wrapper's lock handling, health and shutdown, and the C1 memory gate (§§11, 12, 18, F138);
- the probe scripts (§16, `scripts/compose-probe/`, F139);
- user namespace wording (§§1, 5, 9.2).

The architecture is unchanged. No finding was closed by assuming an owner decision.

The goal is to make LoreHub reproducibly self-hostable on one Linux machine with one Docker
Compose project, without weakening the existing security, resource and recovery contracts:

- loopback-only listeners;
- a separate runner identity and isolated workers;
- API-owned SQLite jobs and fenced report publication;
- authenticated least-privilege Lore over verified TLS;
- grants;
- backup and restore.

## Contents

1. [Summary](#1-summary)
2. [Current deployment architecture](#2-current-deployment-architecture)
3. [Upstream Lore distribution (verified)](#3-upstream-lore-distribution-verified)
4. [Constraints that decide the design](#4-constraints-that-decide-the-design)
5. [Proposed container topology](#5-proposed-container-topology)
6. [Images, build and versioning](#6-images-build-and-versioning)
7. [Networking](#7-networking)
8. [Persistent storage layout](#8-persistent-storage-layout)
9. [Credentials and security boundaries](#9-credentials-and-security-boundaries)
10. [Installation and initialization](#10-installation-and-initialization)
11. [Resource containment](#11-resource-containment)
12. [Readiness, restart and stale locks](#12-readiness-restart-and-stale-locks)
13. [Backup, recovery, upgrades and rollback](#13-backup-recovery-upgrades-and-rollback)
14. [Migration from an existing installation](#14-migration-from-an-existing-installation)
15. [Owner decisions](#15-owner-decisions)
16. [Feasibility evidence](#16-feasibility-evidence)
17. [Unresolved risks and limitations](#17-unresolved-risks-and-limitations)
18. [Implementation stages and acceptance criteria](#18-implementation-stages-and-acceptance-criteria)

## 1. Summary

- **Five long-running containers** replace today's four systemd units:
  - `lore`: Epic's official image.
  - `issuer`, `api` (which also serves the web build) and `runner`: one LoreHub image with three
    entry points.
  - `net`: an inert holder of one private network namespace that all of them join.

  Two optional containers are enabled by Compose profiles: `cloudflared` for team access through
  Cloudflare Access, and `local-access`, a host-loopback forwarder for development mode.
- **One shared network namespace** keeps every existing loopback rule true without a code change.
  It also keeps the identities that existing data is keyed by: the Lore server key
  `lores://127.0.0.1:41337` and the issuer `http://127.0.0.1:41340`. Every other boundary is
  per container: mount and PID namespaces, a fixed non-root UID per service, root filesystem,
  capabilities and cgroup limits. The UIDs are **not** separate user namespaces: rootful Docker
  without `userns-remap` runs every container in the host's user namespace, so uid 10001 in a
  container is uid 10001 on the host (§9.2).
- **The official Lore image is reusable.** `ghcr.io/epicgames/lore/loreserver:0.15.0` exists,
  is MIT, is tied to the release asset's SHA-256 by a label, and runs unchanged as a non-root
  user on a read-only root filesystem with LoreHub's TLS and JWT configuration (probe).
- **API and runner come from one image.** One release therefore contains a matching API and
  runner. It does **not** make them run the same release: Compose creates each container on its
  own, so after a partial `up`, a failed recreate or a one-service command they can run different
  images. The upgrade helper orders and verifies the switch (§13.3), and the existing claim check
  still refuses a runner of another processor version (409, runner exit 3).
- **A full push-to-report probe passed.**
  - Setup: Docker 29.1.3 and Compose 2.40.3 on WSL2 Ubuntu 22.04, synthetic data.
  - Flow: a push through the published QUIC/gRPC port, discovery, the runner container, a
    worker, publication, and the report read through the browser listener.
  - Persistence: the report survived a full `down`/`up`, an API-only recreate, a Lore stop and
    start, and a backup with an in-place restore.
- **Two problems surfaced** and are addressed in the design:
  1. Compose restart policies cannot express `RestartPreventExitStatus`, so operator-required
     exits loop. The design adds an entry-point wrapper that holds instead (§12.2).
  2. An unclean stop leaves the data directory lock and `runner.lock` behind. The restarted
     containers then refuse until an operator removes them. This was observed when WSL killed
     the distro. The wrapper holds on a lock found at start, and a guarded `lorehub unlock`
     replaces deleting the files by hand (§12.3).

  Both exist in some form under systemd today. Containers make them more visible.

## 2. Current deployment architecture

Source: [operations.md](../operations.md), [runner.md](../runner.md),
[access-control.md](../access-control.md), `deploy/`, `scripts/ops/`. The pilot runs this on one
Ubuntu host. Its persistent server was not touched by this work.

```text
people ──Cloudflare Access + Tunnel──> cloudflared (host) ──> 127.0.0.1:4300  browser listener ┐
team   ──lores://host:41337 (QUIC+gRPC, TLS, JWT)──> loreserver (41337, 41339 health)         │
                                              ▲ reads keys at start                          │
                                      lore-issuer 127.0.0.1:41340 (public JWKS)              │
lorehub-api (user lorehub): 4300 browser, 4301 runner, 4302 admin, all loopback ─────────────┘
   └─ SQLite jobs.db, browser clones, admin token: /var/lib/lorehub/data; reports: /var/lib/lorehub/reports
lorehub-runner (user lorehub-runner, profile B) ──http://127.0.0.1:4301──> API
   └─ worker processes (forked, allow-listed env, heap cap) ──lores://127.0.0.1:41337──> Lore
```

| Aspect | Today (systemd) |
|---|---|
| Units | `lore-issuer` (DynamicUser), `loreserver` (Epic binary, a login user, outside LoreHub's units), `lorehub-api`, `lorehub-runner`, optional `cloudflared` |
| Code | a git checkout at `/opt/lorehub/app`, Node 22.23.5 in `/opt/lorehub/node`, `npm ci` and a web build on the host |
| Identity of Lore in LoreHub | server key = canonical URL `lores://127.0.0.1:41337`. Grants, checkpoints, enrollments, report keys and jobs depend on it |
| Lore auth | RS256 issuer key in `/etc/lore-issuer`; tokens carry `iss=http://127.0.0.1:41340`; read-only tokens for API and runner |
| Containment | systemd hardening (ProtectSystem=strict, no capabilities, NoNewPrivileges, private /tmp and devices), cgroup limits (API 1 GiB, runner+workers 2 GiB, 400% CPU, 256 tasks), `RestartPreventExitStatus` |
| Backups | `backup.sh` (VACUUM INTO + reports tar), `lore-snapshot.sh` (stop server, rsync with link-dest, atomic `latest`), `config-backup.sh` (root tar of /etc and units) |
| Upgrade | stop, `git checkout`, `npm ci`, web build, start; processor version changes follow an 8-step drain procedure |

## 3. Upstream Lore distribution (verified)

Verified on 2026-12-12 against `EpicGames/lore` with `gh api` and the GHCR registry API,
without credentials:

| Fact | Evidence |
|---|---|
| Lore is MIT-licensed; releases ship `loreserver`, `lore` and `liblore` for x86_64 and aarch64 Linux (glibc), macOS and Windows | repository license; v0.15.0 release assets |
| An **official server image** exists: `ghcr.io/epicgames/lore/loreserver`, tags `0.15.0`, `0.15`, `latest`, plus `-graviton` (arm64 tuned for Graviton3+) | registry tag list; `lore-server/DOCKER.md`; Helm chart `contrib/helm/values.yaml` (`image.repository`) |
| `0.15.0` = manifest `sha256:b4b522270062bf6e1e34cd6e7a97b332a9d2fefeafae26c838f4eac32c077d97`, linux/amd64, a plain manifest (no index) | registry manifest |
| The image packages the release binary unchanged: label `com.epicgames.lore.asset.amd64.sha256` = `99e5ea68…25ce`, the GitHub digest of `loreserver-v0.15.0-x86_64-unknown-linux-gnu.tar.gz` | image config; release asset digest |
| Debian trixie, `ca-certificates`, no curl or wget; `ENTRYPOINT loreserver`; **runs as root** (no `USER`); `VOLUME /data`; ports 41337/tcp, 41337/udp, 41339/tcp | image config and history; `docker run` |
| Configuration: `LORE_CONFIG_PATH=/etc/lore/config`, `LORE_ENV=docker` (a `docker.toml` pointing both stores at `/data`); layer order: built-in defaults → `<env>.toml` → `local.toml` → `LORE__*` environment | image history; `docs/reference/lore-server-config.md` |
| Upstream says every tag is signed keylessly with cosign; the unsuffixed tag carries no provenance attestation | `lore-server/DOCKER.md` (signature **not** verified here) |
| No baseline arm64 Linux build: the arm64 image is Graviton3+-only and faults with SIGILL on other arm64 CPUs | `DOCKER.md` |
| No upstream Compose file for the server (only OIDC provider examples under `contrib/oidc/*/compose.yaml`) and a Helm chart (Kubernetes: out of scope) | repository tree |

So the Lore server is packaged and versioned by Epic. LoreHub should pin it by digest and
document which Lore version a LoreHub release was tested with (OD-3). The fallback is to build an
image from the release tarball, as upstream's own `Dockerfile.release` does; it is needed only if
the official image stops being published. Redistribution is permitted under MIT either way.
LoreHub's own image is AGPL-3.0-only and contains the complete source of the build.

## 4. Constraints that decide the design

These come from the merged code, not from preference:

1. **Listeners are loopback only, three ways.**
   - `config.ts` accepts only `127.0.0.1`, `::1` and `localhost` for `listen.host` and both
     processing listeners.
   - `main.ts` refuses to run if the bound address is not loopback.
   - Every request needs a loopback peer and a `Host` of `127.0.0.1:<port>`, `localhost:<port>`
     or `[::1]:<port>` (`allowedHosts`, `checkLoopback`).
   - The runner's `api` must be a loopback `http` URL.
2. **Docker publishes a port to the container's interface, not its loopback.** A loopback
   listener cannot be published (pipeline design §15.2, Q11).
3. **The Lore server key is the canonical URL.** Changing the scheme or host re-keys the data
   (operations.md, TLS). Grants, enrollments, checkpoints and job/report keys all carry it, so
   existing installations keep their data only if LoreHub still reaches Lore at
   `lores://127.0.0.1:41337`.
4. **Tokens carry the issuer URL.** Every token's `iss` is `http://127.0.0.1:41340`, and Lore
   fetches the discovery document and keys from there at its start. Existing team tokens stay
   valid only if Lore still sees the issuer at that address.
5. **Hostname is part of identity.** It appears in the data directory lock, report-store key
   locks, the publisher registration (`reports/.locks/api-publisher.json`, compared by the API at
   start and by `lorehub-restore`), mirror locks and runner owner records. A container's default
   hostname is its id, which changes on every recreate. With that default, the API would refuse
   its own report store after each upgrade.
6. **Locks are never taken over automatically.** Liveness only words the refusal (D016, F062).
   `lorehub.lock` and `runner.lock` survive an unclean stop.
7. **Lock and backup durability need a local filesystem.** SQLite WAL needs shared memory, and
   key locks and backups need hard links (`LockUnsupportedError`).

Constraints 1–4 rule out a plain Compose bridge network unless the code changes:
- the runner listener would need TLS (the remote-runner work, out of product scope);
- the server URL would change;
- issuer URLs would change.

## 5. Proposed container topology

```text
                   host: 41337/tcp+udp (team Lore), 127.0.0.1:41339 (health), optional 127.0.0.1:4300
                                      │ published by
┌─────────────────────────── one private network namespace, held by `net` ─────────────────────────────┐
│ net       sleep (inert holder; owns the published ports and the hostname)                           │
│ issuer    127.0.0.1:41340  public JWKS + discovery document                     LoreHub image, uid 10003 │
│ lore      :41337 QUIC+gRPC (TLS, JWT), :41339 health   /data                    Epic image,   uid 10004 │
│ api       127.0.0.1:4300 browser+web, :4301 runner, :4302 admin   jobs/reports  LoreHub image, uid 10001 │
│ runner    → 127.0.0.1:4301, → lores://127.0.0.1:41337   work root, workers      LoreHub image, uid 10002 │
│ cloudflared (profile cloudflare)  outbound → Cloudflare, forwards to 127.0.0.1:4300   Cloudflare image │
│ local-access (profile local)      <namespace IP>:14300 → 127.0.0.1:4300 (host 127.0.0.1:4300) LoreHub │
└──────────────────────────────────────────────────────────────────────────────────────────────────────┘
   each container: own mount and PID namespace, own fixed non-root UID (host user namespace:
   no userns-remap), read-only root filesystem, no capabilities, no-new-privileges, own
   memory/CPU/pids limits; only its own bind mounts
```

| Service | Image | Entry point | Mounts | Responsibility |
|---|---|---|---|---|
| `net` | Lore image (pinned digest) | `sleep infinity` under `init`, as uid 65534 | none | Holds the namespace, its published ports and the hostname `lorehub`. Never restarts on a LoreHub upgrade (§7.3). |
| `issuer` | LoreHub | `scripts/ops/lore-issuer.ts` | issuer public dir (ro) | Unchanged role. Healthcheck gates `lore`. |
| `lore` | Lore image (pinned digest) | `loreserver` | store (rw), `local.toml` (ro), TLS cert and key (ro) | The team's repositories. Unchanged configuration apart from certificate paths. |
| `api` | LoreHub | `apps/api/src/main.ts` | state (rw), config (ro), its Lore token (ro), backup dir (rw) | Browsing, web, jobs, discovery, grants, publication: unchanged. |
| `runner` | LoreHub | `apps/runner/src/main.ts` | work root (rw), config (ro), its tokens (ro) | Profile B semantics, in a container ("profile C" in the pipeline design, PD-17). |
| `cloudflared` | `cloudflare/cloudflared` (pinned digest) | `tunnel run --token-file …` | tunnel token (ro) | Optional. Replaces the host's `cloudflared`; dashboard origin unchanged. |
| `local-access` | LoreHub | a small TCP forwarder (new script) | none | Optional, development mode or a host-local check. Published on the **host's loopback only**, but its listener is also reachable from the host itself on the namespace's bridge address (§7.2). |
| `ingress-check` (profile `cloudflare`, one-shot) | LoreHub | reads the API configuration and exits | API config (ro) | Exits 0 only for `cloudflare-access` with a `publicOrigin`. `cloudflared` depends on its success (§7.2, F135). Not long-running. |
| (one-shot) `tools` | LoreHub | `lorehub-admin`, `lore-token mint`, `lorehub-restore`, backups | as each command needs | Run with `docker compose run --rm` or `exec`; never long-running. |

The API and the web application stay one container. The API already serves the static build
(`webDir`), so an extra web server would be an unnecessary service. The supervised runner
(profile A) is not used: the API configuration has no `processing.runner.supervise`.

No long-running service was introduced beyond `net`, which runs no application code.
`ingress-check` is a one-shot check, not a service. There is no database server, broker,
scheduler or orchestrator.

## 6. Images, build and versioning

### 6.1 The LoreHub image

One multi-stage image, verified in the probe:

```dockerfile
FROM node:22.23.5-trixie-slim@sha256:<pinned> AS build      # npm ci (all workspaces) + npm run web:build
FROM node:22.23.5-trixie-slim@sha256:<pinned>               # npm ci --omit=dev --ignore-scripts, copy web dist
# users 10001 lorehub, 10002 lorehub-runner (no login shell); /var/lib/lorehub* 0700
ARG LOREHUB_REVISION LOREHUB_PROCESSOR_VERSION
# the build fails unless the argument equals the source constant (see below)
RUN node … -e "<import PROCESSOR_VERSION from packages/report-store; exit 1 if it differs>"
LABEL org.opencontainers.image.revision=$LOREHUB_REVISION org.opencontainers.image.licenses=AGPL-3.0-only
LABEL io.lorehub.processor-version=$LOREHUB_PROCESSOR_VERSION
```

- **The processor-version label comes from the code.** A label can't be computed inside the
  build, so the build script reads `PROCESSOR_VERSION` from `packages/report-store/src/key.ts`
  by importing it with Node and passes it as a build argument. A `RUN` step in the image
  imports the constant again and fails the build if the two differ. The label is then never
  hand-written. The upgrade helper does not trust the label alone: it also runs the image's own
  constant (§13.3).

- **Base image.** `node:22.23.5-trixie-slim`, the D026 Node version and the same Debian release
  as the Lore image. The SDK's native package `@lore-vcs/sdk-amd64-unknown-linux` needs glibc,
  so not Alpine. Pin it by digest.
- **No build step for TypeScript.** The services run with `--experimental-strip-types` exactly
  as today; the only build output is the web bundle.
- **One image, three runtime roles** (`api`, `runner`, `issuer`) plus the CLI tools.
  - A release can't contain an API and a runner of different processor versions. Running
    containers still can: each is created from whatever image reference it had when it was last
    created. The "mixed versions do not stop by themselves" hazard in operations.md therefore
    remains for a careless upgrade. It is handled by the ordered, verified upgrade (§13.3), and
    the API's claim check (409 `processor_version_mismatch`, runner exit 3) still stops a runner
    of another processor version from claiming.
  - The cost is size. The probe image was 441 MB: 231 MB base and 208 MB `node_modules`, which
    still included the web workspace's React/Primer runtime dependencies. A production
    Dockerfile should install only the server workspaces' dependencies, with the web bundle
    copied as static files. That is an implementation-stage optimization, not a blocker.
- **New dependencies.** No new npm dependency, no new runtime.
- **Line endings.** The build context must have LF line endings. The probe built from a Windows
  `git archive` with `core.autocrlf`, and `backup.sh` failed with `set: Illegal option -`. Add
  `.gitattributes` (`*.sh text eol=lf`) and build release images on Linux.

### 6.2 Versioning

| Item | Proposal |
|---|---|
| LoreHub releases | Git tags `vX.Y.Z`. `.env` holds `LOREHUB_IMAGE`, the one reference `api`, `runner`, `issuer` and the tools use |
| Image identity | Two different things. **Local image ID**: the image's config digest (`docker image inspect -f '{{.Id}}'`), immutable on that host, and the only identity a local build has. **Registry digest**: the manifest digest (`RepoDigests`, `name@sha256:…`), which exists only once an image is pushed to or pulled from a registry. A tag is neither: it can move. With local builds (OD-5) the helper records the image ID and tags it uniquely (`lorehub:<version>-<short id>`). With published images `.env` uses `name@sha256:…`. In both cases the helper verifies the running containers by `docker inspect -f '{{.Image}}' <container>`, which is the image ID, against the recorded ID |
| Lore server | Each LoreHub release names the Lore version it was tested with and pins `loreserver@sha256:…`. Changing it is a separate, owner-approved Lore upgrade, as today |
| `cloudflared` | Pinned by digest; upgraded deliberately |
| Processor version | Taken from the source constant at build time (§6.1). The helper reads the label **and** runs the image's own constant (`docker run --rm --network none <image id> node … -e 'print PROCESSOR_VERSION'`). It refuses the image if they differ, and refuses a plain upgrade if the version changes (§13.3) |
| Where images come from | OD-5: build locally from a tagged checkout first; publish to GHCR from GitHub Actions later, signed |

## 7. Networking

### 7.1 One namespace, held by an inert container

Every LoreHub service, Lore and the optional `cloudflared` use `network_mode: service:net`.
Inside it, `127.0.0.1` is shared, so nothing changes:
- the loopback bind, peer and Host checks;
- the runner's `api` URL;
- `lores://127.0.0.1:41337` (the server key);
- the issuer URL;
- the Cloudflare origin `http://127.0.0.1:4300` with Host header `127.0.0.1:4300`.

**Why not the alternatives:**

| Option | Verdict |
|---|---|
| A. Shared namespace held by `api` (`service:api`, pipeline design §15.2 PD-4 rev. 2) | **Rejected.** Recreating `api` (every upgrade) leaves the joined containers in the old namespace. The probe shows this for the holder (§16, V12). A dedicated holder that no LoreHub upgrade touches avoids it. This deviates from PD-4's wording, not its intent. |
| B. Shared namespace held by an inert `net` | **Recommended (OD-1).** |
| C. Host networking (`network_mode: host`) for every service | **Workable fallback.** Identical to systemd. But the runner and admin listeners become reachable by every host process again, ports can collide with host services, and the old and new installations can't run side by side for a migration rehearsal. |
| D. Compose bridge network with TLS on the runner listener and `lores://lore:41337` | **Rejected for now.** Needs remote-runner TLS (out of product scope), re-keys every server-key-dependent record (constraint 3) and changes the issuer URL in every token (constraint 4). |

`net` runs the Lore image with `entrypoint: [sleep, infinity]` and `init: true`. Its image
changes only when Lore is upgraded, and Lore restarts then anyway (OD-2). It has the stable
`hostname: lorehub`. Containers that join its namespace take that hostname (verified), and
Docker documents a `hostname` as incompatible with a container network mode (not probed). That settles constraint 5.

### 7.2 Published ports

| Port | Bound to | For |
|---|---|---|
| 41337/tcp, 41337/udp | `${LORE_BIND:-0.0.0.0}` | Team clients (gRPC and QUIC, TLS and JWT). Both protocols are required. Verified with a push from the host network. |
| 41339/tcp | `127.0.0.1` | Lore's health check. Was "all addresses" on the pilot; no remote consumer needs it. |
| 4300/tcp → `local-access` 14300 | `127.0.0.1` only, profile `local` | Development mode over SSH forwarding to the host, or a host-local check. The host port must stay 4300, because the browser's `Host` header must name the API's own port. A foreign Host still gets 403 (verified). The `127.0.0.1` is a literal in `compose.yaml`, not a variable, and the helper refuses a `compose.override.yaml` that publishes 14300 or 4300 elsewhere. |

The runner (4301), admin (4302) and issuer (41340) listeners are never published. They can't be,
because they bind loopback. People reach the UI through `cloudflared` in the namespace, which
uses the existing Access setup with an unchanged origin. A UI on the LAN without Cloudflare is
**not** offered: development mode has no sign-in. LAN HTTPS with another identity provider would
need a new auth mode; that is a future owner decision, not part of this distribution.

**Who can actually reach `local-access`.** Publishing on `127.0.0.1` limits only the published
path. The forwarder itself listens inside the namespace, which has an address on a Docker
bridge (for example `172.18.0.2`). The host's routing table reaches that bridge, so:
- any process on the host can connect to `<namespace IP>:14300` directly, whatever the publish
  address says;
- any other container attached to the same bridge network can too;
- other machines can't route to the bridge address in Docker's default setup. The probe did not
  test this from another machine.

So in development mode, the UI is open to every local user and process of the host. That is the
same exposure as today's `127.0.0.1:4300` under systemd, and the reason development mode stays for
synthetic sandboxes only. To keep it no wider than that:
- `net` is attached to a project network of its own, `lorehub-ns`, and no other container joins
  it (the helper checks);
- the forwarder binds the namespace's own address, not `0.0.0.0`, and accepts only connections
  whose peer is that network's gateway, which is where Docker's proxy for the published port
  connects from. That keeps a container on another network from using it. The peer address of
  the proxied connection is **assumed**, not probed (C1 checks it).

**No tunnel to development mode (F135).** operations.md already says "Never route the tunnel to
an API in `development` mode". The distribution enforces it in three places:
1. `ingress-check`, a one-shot in the `cloudflare` profile, reads the API configuration and
   exits non-zero unless `auth.mode` is `cloudflare-access` with a `publicOrigin`. `cloudflared`
   has `depends_on: ingress-check: condition: service_completed_successfully`, so even a raw
   `docker compose --profile cloudflare up` won't start the tunnel in front of development mode.
2. `lorehub setup` refuses `AUTH_MODE=development` together with a tunnel token or the
   `cloudflare` profile.
3. Changing the configuration to development mode goes through the helper, which stops
   `cloudflared` first.

What stays possible: someone can bypass all three with `docker compose up --no-deps cloudflared`
or by editing `compose.yaml`. That needs `docker` group access, which equals root (§9.2). The
documentation states the rule, as operations.md does today. The existing authenticated ingress
contract is otherwise unchanged: the same Access application, audience, origin and `Host`.

### 7.3 Namespace lifecycle (verified)

| Event | Effect | Recovery |
|---|---|---|
| `api` or `runner` recreated (LoreHub upgrade) | The new container joins the existing namespace. Lore and `net` don't restart; the runner reconnects with backoff. | none needed |
| `lore` stopped and started (snapshot) | Namespace intact. Report reads answer 504 while Lore is down, as documented. | none needed |
| `net` recreated (Lore image change) | Joined containers stay in the old namespace; published ports reach the new, empty one. | `docker compose up -d` recreates every dependent (verified) |
| `net` killed (not recreated) | Same split. `up -d` only restarts `net`. | `docker compose restart` (verified) |
| Docker daemon or host restart | Containers came back in one consistent namespace (observed when WSL restarted the distro) | none, except stale locks (§12.3) |

The helper (§10) should make "Lore upgrade" a single command that runs `docker compose up -d`.

### 7.4 What a shared namespace does and doesn't share

- **Shared, as on today's host loopback:**
  - any process in the namespace can connect to any loopback listener;
  - the runner and admin listeners still need their tokens (a wrong admin token got 401 from
    inside the runner container);
  - the browser listener needs a verified Access token in `cloudflare-access` mode.
- **Development mode is wide open.** Every process in the namespace, the runner's workers
  included, can read every configured repository through 4300 (verified 200 from the runner).
  With the `local` profile, host processes can too (§7.2). That is the same on systemd today,
  and is why development mode is for synthetic sandboxes only. Repository creation is never
  enabled in development mode: the API refuses to start with `provisioning` there
  (repository-provisioning.md).
- **Not shared:** filesystems, processes, users, capabilities, cgroups.
- **Egress.** Containers keep outbound access through Docker's NAT, as the services have today.
  Restricting the workers' egress is not attempted: they need Lore, and an `internal` network
  can't publish ports.

## 8. Persistent storage layout

Bind mounts under one root, `${LOREHUB_ROOT:-/srv/lorehub}` (OD-6). They must be on a local
filesystem (ext4 or xfs): no NFS, SMB or overlay.

```text
/srv/lorehub/                        root 0755   compose.yaml, .env (0600), helper script
  config/                            root 0755
    lorehub.config.json              root:10001 0640  → api /config (ro)
    runner.config.json               root:10002 0640  → runner /config (ro)
    lore/local.toml                  root 0644        → lore /etc/lore/config/local.toml (ro)
    lore-ca.pem                      root 0644        → api, runner (ro)
  secrets/                           root 0700   (never in an image, an env var or compose.yaml)
    ca/ca.key                        root 0600   generated once; move it offline (operations.md)
    issuer/issuer-key.pem            root 0600   only in one-shot `mint` runs
    issuer/public/                   root 0755   → issuer (ro)
    lore-tls/server-{chain,key}.pem  10004 0600  → lore (ro)
    api/lore.token                   10001 0600  → api (ro)
    api/lore-provisioner.token       10001 0600  → api (ro); only with provisioning (§9.1)
    runner/{runner,lore}.token       10002 0600  → runner (ro)
    cloudflared/tunnel.token         65532 0600  → cloudflared (ro)
    people/                          root 0700   team tokens until handed over
  data/
    lore/                            10004 0700  → lore /data            (the Lore store)
    lorehub/                         10001 0700  → api /var/lib/lorehub  (data/: jobs.db, clones,
                                                    spool, tmp, admin.token; reports/)
    runner/                          10002 0700  → runner /var/lib/lorehub-runner (work root)
  backup/                            10001 0700  → api /backup (LoreHub backups)
  backup-lore/                       root 0700   (Lore snapshots, host side)
  control/                           root 0700   (host side only; the helper's guard and log)
    operation                        root 0600   exclusive operation guard, present only while
                                                 an operation runs or after one failed (§13)
    maintenance.log                  root 0600   audit trail of operations
  hold/                              root 0755   → api, runner /run/lorehub-hold (ro)
    api, runner                      root 0644   per-role hold flags read by the wrapper (§12.2)
```

The helper's guard and the wrapper's hold flags are separate on purpose. The containers see only
`hold/`, read-only. They can't see or change the guard (§13).

- **Container paths match today's layout.** That keeps configuration files and the publisher
  registration (`dataDir`) valid across a migration.
- **Bind mounts, not named volumes**, because:
  - `lore-snapshot.sh` (rsync with `--link-dest`), `config-backup.sh` and off-host copies work
    on plain host paths;
  - an accidental `docker compose down -v` can't delete them;
  - an existing installation migrates by copying directories.
- **Fixed UIDs** 10001–10005. The existing checks are unchanged: the API refuses state directories
  that aren't 0700 and its own (A36.6), and both services refuse token files that are
  group/world-readable or owned by another user. They worked on bind mounts in the probe. The
  UIDs are host UIDs (no user namespace remapping): `setup` refuses a host where they already
  belong to a user or group, so that no host account owns LoreHub's files by accident.
- **Temporary space.** The read-only root filesystem gets `tmpfs` on `/tmp`. Give it a small size
  cap, because tmpfs counts against the container's memory limit. Large temporary data already
  lives under the data directory and the work root.

## 9. Credentials and security boundaries

### 9.1 Provisioning

| Credential | Created by | Lives | Mounted into |
|---|---|---|---|
| Private CA key and Lore server certificate | init (`openssl`, as in operations.md), SANs `127.0.0.1` plus the configured host names/IPs | `secrets/ca`, `secrets/lore-tls` | `lore` (cert and key); CA certificate into `api`, `runner` and handed to the team |
| Issuer key pair | init: `lore-token.ts keygen` (unchanged) in a one-shot LoreHub container | `secrets/issuer` | public half only into `issuer`. The private key is never mounted into a long-running container |
| LoreHub read tokens (API, runner) | init: `lore-token.ts mint --out … --owner <uid>:<gid>` (unchanged, 0600 from creation) | `secrets/api`, `secrets/runner` | the owning service only |
| Provisioning token (only if provisioning is enabled, OD-12) | init, only when `AUTH_MODE=cloudflare-access` with a valid `publicOrigin`: a separate mint with its own subject (`lorehub-provisioner`) into its own file, as repository-provisioning.md documents. Never the browsing token's file or value | `secrets/api/lore-provisioner.token` | `api` only. The API itself refuses to start if it is the browsing token (same file or same value), or in development mode |
| Runner token | `lorehub-admin runner add` through the admin listener (`docker compose exec api …`; verified). The helper writes it 0600 for uid 10002. | `secrets/runner/runner.token` | `runner` only |
| Admin token | the API, in its data directory (unchanged) | `data/lorehub/data/admin.token` | `api`; admin commands run inside it |
| Team tokens | `lorehub mint-token <name> --actions read,write --days 90` | `secrets/people/` until handed over | none |
| Tunnel token | the Cloudflare dashboard | `secrets/cloudflared/tunnel.token` | `cloudflared` with `--token-file` / `TUNNEL_TOKEN_FILE`. Confirmed in cloudflared's source; not run. Never `TUNNEL_TOKEN` in the environment, which `docker inspect` shows. |

- **No secret is passed as an environment variable, a build argument or a Compose `secrets:`
  entry.** Compose file secrets outside Swarm are bind mounts that keep the host file's owner
  and mode, which plain read-only directory mounts already give. Docs say the `uid`/`gid`/`mode`
  options are not honoured there; that was not probed.
- **`LOREHUB_TEST_FAULT`** (F076). A container gets only the environment Compose declares,
  which never includes it. The entry-point wrapper (§12.2) also unsets it, mirroring
  `UnsetEnvironment=`.

### 9.2 Boundaries compared with systemd

| Boundary | systemd profile B | Containers |
|---|---|---|
| Runner can't read API state | separate users; 0700 directories | API volumes not mounted in the runner at all (separate mount namespace), plus separate UIDs and 0700. Verified: `ls /var/lib/lorehub` → permission denied (the image's empty directory). |
| Runner and workers can't see or signal the API's processes | same PID namespace, different user | separate PID namespaces (stronger) |
| No privileges | `NoNewPrivileges`, empty capability set | `security_opt: no-new-privileges`, `cap_drop: [ALL]` |
| Read-only system | `ProtectSystem=strict` + `ReadWritePaths` | `read_only: true` + bind mounts + `tmpfs` (verified) |
| Private `/tmp`, devices; kernel tunables, modules, logs | systemd `Private*`/`Protect*` | per-container `/tmp` tmpfs; Docker's default device list, masked `/proc` paths, read-only `/sys` |
| Namespace creation; system calls | `RestrictNamespaces` | Docker's default seccomp profile blocks namespace creation without `CAP_SYS_ADMIN` (assumed, not probed) |
| Address families | `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6` | **Not equivalent.** Docker's default seccomp doesn't limit socket families as narrowly. Gap, low risk. |
| Lore server | runs as a login user, hardening score 9.2 "UNSAFE" (operations.md) | runs as uid 10004, read-only, no capabilities (verified). An improvement. |
| User namespaces | none: services are host users | **none either.** Rootful Docker without `userns-remap` runs every container in the host's user namespace. Fixed UIDs give separate identities, not separate user namespaces: uid 10002 in the runner is uid 10002 on the host, and container root would be host root. No long-running service runs as root: `net` runs as `65534` (the probe left it as root with no capabilities; corrected here), and only the one-shot `init`, key generation and `mint` runs do. User namespace remapping is not proposed: it changes bind-mount ownership and is outside OD-4 |
| Who is trusted | root and `lorehub` | root, and anyone in the `docker` group (equivalent to root). Rootful Docker Engine only (OD-4) |

## 10. Installation and initialization

The target user experience, five steps:

1. **Obtain.** Download the release bundle (`compose.yaml`, `.env.example`, the `lorehub`
   helper, docs) or clone at a release tag.
2. **Configure.**
   - Copy `.env.example` to `.env`. Set `LOREHUB_ROOT`, the Lore host names/IPs for the
     certificate, `AUTH_MODE` (`cloudflare-access` or `development`), and for Cloudflare the team
     domain, audience and public origin.
   - Put the tunnel token in `secrets/cloudflared/` if Cloudflare is used.
3. **Start:** `./lorehub setup`, then `docker compose up -d`. `setup` is idempotent:
   - it runs a one-shot root `init` container that creates the tree in §8 with owners and modes;
   - it generates the CA, certificate, issuer keys and service tokens, refusing to overwrite any
     existing secret, and renders configurations from `.env` only where none exist;
   - it starts `net`, `issuer`, `lore` and `api`, waits for the API, creates the runner record
     (`runner add`), writes its token and starts `runner`.
4. **Access LoreHub.**
   - With Cloudflare: `https://<public origin>`, signed in with Google through Access.
   - In development mode: `ssh -L 4300:127.0.0.1:4300 host`, then `http://127.0.0.1:4300`
     (profile `local`).
   - The first administrator is assigned with `./lorehub admin access …` (existing commands).
5. **Repository, push, report.**
   - `./lorehub mint-token alice --actions read,write --days 90` produces a token; hand it over
     with `lore-ca.pem`.
   - Create the repository:
     - **with Cloudflare Access** and provisioning enabled (below): from LoreHub's New
       repository action (self-service S2, which enrolls it in discovery: S3), after the
       administrator has allowed the person on the server;
     - **otherwise**: with the Lore CLI, then `./lorehub admin discovery enroll`, or as a
       configured discovery target.
   - Push to `lores://<host>:41337/<repository>`. Discovery enqueues it; the runner produces the
     report.

The helper (OD-10) is a short POSIX shell script around `docker compose`: `setup`, `admin`,
`mint-token`, `backup`, `snapshot-lore`, `restore`, `upgrade`, `rollback`, `unlock`. Everything
it does stays expressible as documented raw `docker compose` commands.

**Provisioning in a fresh install (OD-12, F135).** `setup` enables `provisioning` for the bundled
server **only if all** of these hold:
1. `AUTH_MODE=cloudflare-access`;
2. `publicOrigin` is set and is an `https://` origin, without a path;
3. the team domain and audience are set;
4. a separate provisioning token was minted (`lorehub-provisioner` subject, its own file,
   §9.1), and its file and value differ from the browsing token's.

Otherwise the configuration has no `provisioning` section, `setup` says why, and repositories are
created with the Lore CLI. `setup` never writes `provisioning` into a development-mode
configuration. The API refuses that anyway (repository-provisioning.md), and the
`ingress-check` refuses a tunnel to development mode (§7.2). Enabling it by default at all, even
under these conditions, is still the owner's decision (OD-12).

## 11. Resource containment

| systemd today | Compose | Status |
|---|---|---|
| Runner `MemoryMax=2G` (runner + every worker) | `mem_limit: 2g`, `memswap_limit: 2g` on `runner`; workers are in its cgroup | verified on cgroup v1 (`memory.limit_in_bytes` 2147483648); cgroup v2 `memory.max` assumed |
| Runner `MemoryHigh=1536M` | none: Compose has no `memory.high` | lost; the hard limit stays. Accept (OD-14) |
| API `MemoryMax=1G`, `MemoryHigh=768M` | `mem_limit: 1g` | as above |
| `CPUQuota=400%`, `CPUWeight=50` | `cpus: 4`, `cpu_shares: 512` | configured; scheduler effect not measured |
| `Nice=10`, idle I/O priority | the wrapper starts the runner with `nice -n 10` (allowed without privileges); the producer already lowers each worker's priority; no I/O class | partial; I/O priority lost (`blkio_weight` only with BFQ) |
| `TasksMax=256`, `LimitNOFILE=4096` | `pids_limit: 256`, `ulimits: nofile` | pids verified |
| `KillMode=control-group`, `TimeoutStopSec=60/90` | `stop_grace_period: 60s/90s`. The wrapper forwards SIGTERM to the service (§12.2). After the grace period Docker sends SIGKILL to the container's PID 1; when PID 1 of a PID namespace exits, the kernel kills every process left in it, detached worker groups included. | Docker and kernel semantics. Graceful stop with no job verified; a stop during a running job not probed (C1 gate) |
| `RestartPreventExitStatus=2 3 4` (runner), `2` (API) | **no equivalent** in restart policies → entry-point wrapper (§12.2), which also holds on a lock found at start, for both services | design |
| Memory exhaustion | systemd: the kernel OOM killer acts inside the unit's cgroup | the same inside the runner container's cgroup. Two cases, both C1 gates (§18): a **worker** is killed (the largest process, usually) and its attempt fails; or the **runner process** (or the wrapper) is killed, so the container exits, `runner.lock` stays, and the restarted container is held (§12.2, §12.3) | not probed |
| Wall clock (10 min), worker heap (1 GiB), PD-10 (2 GiB), file limits, 16 MiB report, `minFreeMiB` | unchanged: inside the application | unchanged |
| Disk, network | not bounded, as today | unchanged |

Profile A's forced-stop verification (F060) is not used: the runner is always its own container.
The runner's own worker kill on cancel, lease end or wall clock is unchanged.

What an OOM kill must never cause, under either case: a job marked `succeeded` without a
published, valid report. That holds by construction today, because only the API publishes, and
only on a complete result from an attempt whose lease it still accepts. A killed worker or runner
can only fail or abandon an attempt: the lease then expires and the job is retried (operations.md,
Stopping). C1 checks it rather than assuming it.

## 12. Readiness, restart and stale locks

### 12.1 Start order and health

| Service | Readiness (healthcheck) | Depends on |
|---|---|---|
| `issuer` | `node -e fetch(jwks.json)` (verified) | `net` |
| `lore` | a TCP probe of 41339 with bash's `/dev/tcp`, since the image has no curl (not probed) | `issuer` healthy (verified: Lore reads keys at its start) |
| `api` | the wrapper's status is `running` **and** 4300 gives any HTTP answer. `/api/health` needs auth in access mode, so a 401 still means alive | `lore` started. The API doesn't need Lore ready: its first discovery pass failed with code 28 and the next succeeded (verified) |
| `runner` | the wrapper's status is `running` and the pid it names is alive. It has no listener; whether it claims shows in `lorehub-admin status` | `api` started. Claims back off on ECONNREFUSED (verified) |

A `start_period` keeps a starting service from counting as unhealthy. A held service (§12.2) is
`unhealthy` in `docker compose ps`, and `docker compose logs` shows why.

### 12.2 The entry-point wrapper (OD-7)

Docker restart policies (`no`, `always`, `unless-stopped`, `on-failure[:n]`) can't exclude exit
codes. The probe's runner refused and restarted 21 times in about 6 minutes (exit 3). In the
same probe, the API also looped on a stale data directory lock (exit 1). Proposed: a small
entry-point wrapper, the image's `ENTRYPOINT` for the `api` and `runner` roles. It is a POSIX
`sh` script or a short Node script: no new dependency.

**Process tree.** `init: true` makes Docker's `docker-init` (tini) PID 1. tini reaps every
orphaned process in the container and forwards SIGTERM and SIGINT to its child, the wrapper. The
wrapper starts the service as its own child. It writes its state to `/run/lorehub/status` on a
tmpfs, so no status survives the container: `starting`, `running <pid>`, or `held <reason>`.

**Start.** In order; the first that applies decides:
1. Unset `LOREHUB_TEST_FAULT`, mirroring `UnsetEnvironment=`. For the runner, `nice -n 10`.
2. The hold flag for this role exists (`/run/lorehub-hold/api` or `/run/lorehub-hold/runner`,
   a read-only mount of `hold/`, §8): **held** `maintenance`. The service is not started. So while
   a helper operation keeps the flag set (§13), nothing can start the service during an unlock,
   restore, upgrade or migration (§§12.3, 13, 14). The wrapper reads only the flag, never the
   operation guard.
3. API only: a `.restore-staging-*` directory exists in the state directory, which means a
   restore failed or was interrupted (§12.3): **held** `incomplete restore`.
4. The service's lock exists: `data/lorehub.lock` for the API, `runner.lock` for the runner:
   **held** `lock`, with the lock's recorded pid, host and time. In a new container no process of
   that container can hold it. So either the lock is stale, or another process holds it (a
   one-off restore, a second API). In both cases the service would refuse to start anyway.
   Holding gives the same result without a loop. The wrapper never deletes a lock.
5. Otherwise start the service: `running <pid>`.

**Exits of the service.**

| Exit | API | Runner | Wrapper |
|---|---|---|---|
| 0, after a stop the wrapper forwarded | drained | stopped | exits 0; Docker doesn't restart a container that was stopped |
| 0, with no stop forwarded | — | stopped on the API's request | **held** `stopped by the API` (systemd doesn't restart exit 0 either) |
| 1 | start failed (`cannot start: …`) or crashed | unexpected error | if the service's lock now exists: **held** `lock`. Otherwise exits 1, and Docker restarts it |
| 2 | usage or configuration | usage or configuration | **held** |
| 3, 4 | — | refused (lock, token, protocol, processor version); a worker may still run | **held** |
| killed by a signal (128+n, OOM 137) | | | exits with that code, so Docker restarts the container. The next start then holds at step 4 if the lock was left |

So an API exit 1 is held only when the lock explains it. Every other exit 1 is restarted with
Docker's restart delay, which doubles from 100 ms (documented). The probe's 21 restarts in about
6 minutes suggest a cap near one minute; the cap was not checked in Docker's documentation. That
matches systemd's `Restart=on-failure` for exit 1 today, and is documented as such.

**Held.** The wrapper:
1. sends SIGKILL to every other process in the container: `kill -KILL -1` reaches every process
   in its PID namespace except itself and PID 1. So no worker survives a held runner, as
   `KillMode=control-group` would ensure when the systemd unit stops;
2. writes `held <reason>` and logs one line: `held: <reason>; see operations-compose.md`;
3. waits for a signal without exiting (`sleep` in the background, then `wait`, so a trap runs at
   once).

The container stays up, so the restart policy never fires. The operator fixes the cause, then
`docker compose restart <service>`, or runs `lorehub unlock`, which restarts it (§12.3).

**Stop.** SIGTERM from `docker stop`, `compose stop/down` or a daemon shutdown reaches tini, then
the wrapper:
- **running**: the wrapper notes that a stop was requested, forwards SIGTERM to the service, waits
  for it, and exits with its code. The API drains; the runner stops its worker tree.
- **held**: it exits 0 at once.

If the service hasn't exited within `stop_grace_period`, Docker sends SIGKILL to PID 1, and the
kernel kills the rest of the PID namespace. The lock is then left, as after systemd's stop
timeout, and the next start holds. The wrapper never exits before its service, and never
swallows a signal.

**One-off tools** (`docker compose run … api <tool>`) get the wrapper's pass-through mode, which
runs the command and nothing else. Only the helper runs them, and only while it holds the
operation guard (§13).

### 12.3 Stale locks and `lorehub unlock`

**Observed.** WSL terminated the distro between two probe commands, which killed every container
without a graceful stop, as a power loss or a host OOM would. After the daemon restarted them:
- **API:** "the LoreHub data directory is in use by process 7 on lorehub, since …" (exit 1),
  in a restart loop.
- **Runner:** "the work root is in use by process 7 on lorehub" (exit 3), in a restart loop.

Pid 7 was each one's own new pid: PID namespaces restart numbering, so a liveness check is
meaningless across container lifetimes. Stopping both, checking, deleting both locks and starting
them recovered, and the queued jobs were processed. Under this design both would have been held
(start step 4) instead of looping.

This is **pre-existing**. Under systemd an unclean stop leaves the same locks. The API's exit 1
also loops there (`RestartPreventExitStatus` lists only 2); the runner's exit 3 is held.

**Not every lock is stale.** A restore that fails while putting the originals back keeps three
things on purpose (operations.md, F077): the `pre-restore-…` rollback directory, the
`.restore-staging-…` directory and `data/lorehub.lock`. Its lock looks like any other: the restore
ran in a one-off container with the namespace hostname. Deleting it before the repair described
in operations.md would start the API on a mixed job store and report store. A restore killed
outright leaves the same signs. So the staging directory, not the lock, is what tells the cases
apart.

`./lorehub unlock api` or `./lorehub unlock runner`: one lock at a time. Every check below must
pass; any failure refuses and changes nothing.

1. **Root on the host**, because it must inspect other processes and containers.
2. **Exclusive operation guard and hold flags** (§13). It takes the guard `control/operation`
   with `O_EXCL` (shell `set -C`), recording the operation `unlock <service>`, its pid and the
   time. If the guard exists, it refuses: another operation is running, or one failed or died
   (§13). It then sets the hold flag of the service being unlocked (`hold/api` or
   `hold/runner`). While it exists, the wrapper holds that service at start (§12.2 step 2).
   Neither a restart policy, nor a `docker compose
   up` from another shell, nor a daemon restart can start the service during the unlock.
3. **Stop the service:** `docker compose stop <service>`.
4. **Exclusive access to the real mount root.** It takes the host path from the stopped
   container's mount (`docker inspect`), not from `.env`:
   - **No container** of any project, Compose or not, running or paused, has a bind mount whose
     source is that path, a parent of it or a path inside it.
   - **No host process** has a file open, a working directory or a root below it. Paths seen in
     `/proc/<pid>/fd` belong to each process's own mount namespace. So the comparison is by
     device and inode: the inodes under the root against `stat -L` of every fd, `cwd` and
     `root`. This also covers a systemd LoreHub during a migration, a copy in progress, or a
     shell in the directory.
   - If either check can't be completed (no permission, Docker unreachable), it refuses.
5. **State of the API lock** (`unlock api`):
   - The lock is a regular file, not a link, with a complete record: pid, hostname and token. A
     partial or unreadable record is ambiguous, so it refuses and points to operations.md.
   - The hostname is the namespace's own (`LOREHUB_HOSTNAME`, default `lorehub`). A lock written
     on another host or by the systemd installation is refused.
   - No `.restore-staging-*` directory exists, and `data/jobs.db` exists. Otherwise it refuses,
     names the restore's leftovers and prints operations.md's repair procedure. `unlock` never
     removes a failed restore's lock.
   - The job store passes the existing non-mutating check (`lorehub-jobs backup --db
     data/jobs.db --out <scratch>`), run in a one-off container with `--network none`.
6. **State of the runner lock** (`unlock runner`):
   - The same file, record and hostname checks.
   - Attempt directories and owner records are listed, never touched. The runner's own start
     judges them (F062). An exit 4 stays operator work, as in runner.md. Check 4 already shows
     that no process of the old container can still run.
7. **Confirmation.** It shows the lock's record and the results of the checks, and asks the
   operator to type the service's name. There is no default `--yes`.
8. **Delete exactly that file.** It first checks that the file is still the inode it showed, then
   appends an audit line to `control/maintenance.log`.
9. **Finish.** It clears that hold flag, runs `docker compose start <service>` and waits for
   health. Then it logs completion and removes the guard. If the service doesn't become healthy, the guard stays and the operation is marked
   failed (§13).

If the helper dies midway, the guard and the hold flag stay and the service stays held: fail
closed. Nothing deletes a lock automatically (OD-8).

| Option for later | Safety | Change |
|---|---|---|
| (b) Record the kernel boot id (`/proc/sys/kernel/random/boot_id`, the host's, also inside containers) in `lorehub.lock`, `runner.lock` and the owner records. A lock from an earlier boot is provably stale (no process survives a reboot) and may be removed at start, **unless** a restore's staging directory exists. | Covers reboot and power loss exactly. Not an OOM kill or `docker kill` of one container, which stay manual. | Small code change in `DataDirLock`, the work root and their tests. Owner decision (OD-8), later stage. |
| (c) Clear the runner's work root whenever its container starts (a new PID namespace means no earlier worker survives) | Safe only while nothing else mounts the work root: a concurrent one-off `docker compose run runner` would break it | **Not recommended.** |

Locks are released on every graceful stop: `docker compose down`/`up`, `restart` and the
API-only recreate all restarted cleanly. A clean host reboot should stop containers with their
grace period too; that was **not** verified, and depends on the Docker unit's own stop timeout.

## 13. Backup, recovery, upgrades and rollback

Every helper operation that stops a service or changes stored state uses **two separate
mechanisms**:

- **The operation guard**, `control/operation`. It is host-side and root-only, so containers
  never see it.
  - It is created with `O_EXCL`, so only one operation runs at a time.
  - It records the operation, an id, the helper's pid, the start time, the current step and a
    state: `running`, or `failed at step N: <reason>`.
  - Every state-changing command refuses while it exists: `unlock`, `restore`, `resume`,
    `upgrade`, `rollback`, `restore-config` into this root, and the migration steps. The one
    exception is an explicit continuation of the same operation, named below.
  - It is removed only as the operation's **last** step, after every check has passed and
    ingress is running again. On failure it is never removed: the operator removes it by hand,
    and only after inspection.
- **Hold flags**, `hold/api` and `hold/runner`. Only the guard's holder sets or clears them. The
  wrapper reads them (§12.2 step 2). A flag only stops a service from **starting**; the helper
  stops services explicitly. Clearing a flag to start one role doesn't end the operation.

**Ingress.** An operation that stops the API or changes stored state first stops `cloudflared`
**and** `local-access`, whichever run, and records which ones did. It starts them again only as
its final step, before releasing the guard. `unlock` is the exception: it stops only the
service it unlocks.

**Failure** puts the installation in one defined held state, whatever the step:
1. The helper stops at the first failed check, and keeps the guard with state `failed at step N:
   <reason>`.
2. It sets both hold flags.
3. It stops, in this order, `cloudflared`, `local-access`, `runner` and `api`.
4. `net`, `lore` and `issuer` keep running. Lore keeps serving pushes, and nothing in LoreHub
   writes.
5. It prints the step, the reason and the continuations allowed for that operation.

A helper that was killed leaves the guard in state `running`, with a pid that no longer exists.
The next command treats it as failed at the recorded step. It offers the same continuations,
and never takes over by itself.

This exclusivity holds between helper operations. It is not a guarantee against someone with
root or `docker` group access acting by hand (§17). Nothing here rolls back or deletes a lock
automatically.

### 13.1 Backups

| Data | Command | Status |
|---|---|---|
| Job store and report store (online) | `docker compose exec -w /opt/lorehub/app/scripts/ops api sh backup.sh /backup`, which runs `backup.sh` unchanged | verified (with LF scripts): `jobs.db`, `reports.tar`, `SHA256SUMS`, 0600, in `backup/` on the host |
| Job store and report store (offline, for upgrades and migration) | the same `backup.sh` in a one-off container with `api` and `runner` stopped, so no writer runs and the backup's time is an exact loss boundary | design (the online form was verified) |
| Lore store (server stopped) | `lore-snapshot.sh`, with its `systemctl stop/start` made configurable (for example `LORE_STOP` / `LORE_START` = `docker compose stop lore` / `start lore`). Same staging, `--link-dest`, atomic `latest`, pruning. | Stopping `lore` alone, copying `data/lore` and starting it was verified; the script change is not implemented |
| Configuration and keys | `config-backup.sh` as root on `$LOREHUB_ROOT/config`, `secrets`, `.env`, `compose.yaml` (host paths; unchanged script). Its member names are the absolute paths without the leading `/`, for example `srv/lorehub/secrets/...` | unchanged tool; not rerun |
| Off-host | unchanged requirement: an encrypted copy elsewhere | — |

Scheduling uses the host's systemd timer or cron calling `./lorehub backup` and
`./lorehub snapshot-lore` (OD-11). A scheduler container would be an unnecessary service.

### 13.2 Restore

**LoreHub stores** (`./lorehub restore <backup>`):
1. Take the guard (`restore`); set both hold flags.
2. Stop `cloudflared`, `local-access`, `runner`, then `api`.
3. Check exclusive access to the state directory's mount root (§12.3 step 4).
4. Run `lorehub-restore <backup> /var/lib/lorehub` in a one-off pass-through container
   (`docker compose run --rm --no-deps api …`). The tool takes the data directory's lock itself.
   The one-off shares the namespace hostname, so the publisher registration check passes
   unchanged (verified in place).
5. **If the restore reports that the originals "could not all be put back"**, the helper enters
   the failed held state (§13) and prints operations.md's repair procedure. The wrapper also holds
   the API while `.restore-staging-*` exists (§12.2 step 3). `unlock` refuses that state (§12.3
   step 5). After the manual repair, two continuations exist; both refuse while
   `.restore-staging-*` or the data directory's lock remains:
   - `./lorehub restore --continue <backup>` runs the restore again under the same guard;
   - `./lorehub resume` brings the repaired original state back up.
6. **On success**, the existing precautions apply. The helper saves the configuration as
   `lorehub.config.json.pre-restore`, then writes one without `discovery` and `provisioning`. It
   clears the `api` hold flag and starts `api`, with `runner` and ingress still stopped. The guard
   stays, with state `reconciling`. The operator reconciles discovery decisions, targets and
   authorization as operations.md and repository-provisioning.md describe.
7. `./lorehub resume`, the continuation under the same guard:
   - puts the saved configuration back, restarts `api` and checks it is healthy;
   - clears the `runner` flag, starts `runner` and checks it is healthy;
   - starts the ingress that was running before;
   - only then removes the guard.

   A failed check enters the held state.

**Lore store and disaster recovery.** Same steps as operations.md, with
`docker compose stop/start lore`. `lore-restore-drill.ts` needs a `loreserver` to serve the copy:
run the official image on other ports, in its own throwaway namespace (implementation stage).

**Configuration and keys, in place** (the same `LOREHUB_ROOT`, services stopped): the documented
`(cd <backup> && sha256sum -c SHA256SUMS) && tar -C / --numeric-owner -xpf config.tar`. It
overwrites the listed files of **this** installation, which is the intent here.

**Configuration and keys into a different `LOREHUB_ROOT`** (a drill, a new host, a second root):
never `tar -C /`, because that writes to the original installation's paths. C3 implements
`./lorehub restore-config <backup> <new root>`, as root:
1. `sha256sum -c SHA256SUMS` in the backup.
2. List the members (`tar -tvf`). Refuse:
   - absolute names, `..` components, links (symbolic or hard), devices and FIFOs;
   - more than one common root prefix;
   - any member outside `<old root>/{config,secrets,.env,compose.yaml}`.
3. Refuse if the new root already holds any of those entries. Nothing is overwritten.
4. Extract, as root, into a new empty staging directory on the same filesystem as the new root:
   `tar -C <staging> --numeric-owner -xpf config.tar`. Owners and modes are kept by number.
5. `tar -C <staging> --numeric-owner --compare -f config.tar` must report no difference.
6. Rename `<staging>/<old root>/…` entries into the new root. One filesystem, so owners, modes
   and times are kept. Then remove the empty staging directory.
7. Set `LOREHUB_ROOT` in the new `.env`. The configuration files hold container paths only
   (§8), so nothing else is rewritten. The numeric owners are right because the UIDs are fixed
   (10001–10005), and `setup`'s UID check (§8) runs on the new host before anything starts.

A configuration backup from a systemd installation (paths under `/etc`) is not restored into a
Compose root. It is an input to migration (§14).

### 13.3 Upgrades

A Compose project does not switch images atomically. `up -d` recreates each service on its own,
so a failure, a one-service command or an interrupted helper can leave `api` and `runner` on
different images. The upgrade is therefore ordered and checked at each step, all under one
operation guard (§13). `./lorehub upgrade <image>`, for the same processor version:

**Preflight.** Nothing is stopped yet, and no guard is taken.
1. Resolve the new image to its local image ID. Read its `io.lorehub.processor-version` label and
   run its constant (§6.2). Refuse if they differ.
2. Read the running API's `processorVersion` (`lorehub-admin status`). Refuse if the new image's
   differs: that needs the processor-version procedure below.
3. Record the image IDs of the running `api`, `runner`, `issuer` and `local-access`
   (`docker inspect -f '{{.Image}}'`). Refuse if `api` and `runner` already differ, and report
   the mixed state.

**Quiesce.**
4. Take the guard (`upgrade`, refused if any guard exists). Record the old and new image IDs in
   it, and set both hold flags.
5. Stop `cloudflared` and `local-access`, whichever run, and record which. That ends people's
   writes: grants, access changes, repository creation. Lore pushes go on, into the Lore store,
   which an upgrade doesn't touch. Discovery finds them afterwards.
6. Stop `runner` first. Its worker tree stops; an attempt in flight is abandoned and retried
   after its lease (operations.md, Stopping). With `--drain`, it first waits, up to a bound,
   until no job is `running` or `publishing`.
7. Stop `api`, which drains its requests.
8. Take an **offline backup** with the old image (§13.1). Next to it, write `upgrade.json`:
   - the guard's operation id;
   - old and new image IDs;
   - the processor version;
   - the job store's schema version (from the backup's own check);
   - the time.

   The guard records the backup's path. The backup's time is the loss boundary for any rollback
   that needs it.

**Switch, in order, checking each step.** The guard stays through all of it.
9. Set `LOREHUB_IMAGE` to the new image in `.env`, and keep the old value in `.env.previous`.
10. Record in the guard that new code is about to run. Clear the `api` hold flag. `docker compose
    up -d --no-deps api`. Wait until it is healthy, then check:
    - `docker inspect -f '{{.Image}}'` of the container equals the new image ID;
    - `lorehub-admin status` shows the expected `processorVersion`;
    - `otherProcessorVersionJobs.total` is 0, and `blocked` is empty.
11. Clear the `runner` hold flag. `docker compose up -d --no-deps runner`. Wait until it is
    healthy, check its image ID, and check that it claims: no `processor_version_mismatch` in its
    log, and its record is seen in `lorehub-admin status`.
12. `up -d --no-deps issuer` (stateless: Lore only reads the keys at its own start), and check its
    image ID. If `local-access` is configured, recreate it without starting it (`up --no-start
    --no-deps local-access`) and check its image ID.
13. **Ingress activation**, still under the guard. Start `local-access` and `cloudflared` if they
    were running at step 5; `cloudflared` passes through `ingress-check`. Check:
    - both run;
    - `api` is still healthy;
    - every LoreHub-image container (`api`, `runner`, `issuer`, `local-access`) runs the new
      image ID.
14. Log completion in `control/maintenance.log`, then remove the guard. Only now can another
    operation start.

**On failure** at any step from 4 on, the helper enters the held state of §13:
- guard kept, failed at step N;
- both flags set;
- ingress, `runner` and `api` stopped.

It doesn't roll back. Three continuations exist, each refused unless the guard is this upgrade's:
the same operation id, which `upgrade.json` also carries once step 8 has written it.
- `./lorehub upgrade --resume`, at any step:
  1. checks again that the recorded new image is present and that its label equals its
     constant;
  2. if the offline backup of step 8 wasn't completed, does steps 5 to 8 again (the services
     are already stopped);
  3. repeats steps 9 to 14 from the start, in order, with every check (recreating a service on
     the image it already runs changes nothing).

  If the cause wasn't fixed, it fails at the same step and stays held.
- `./lorehub upgrade --abort`, **only if step 10 never started**, so no new code ran:
  1. puts `.env.previous` back and clears the flags;
  2. starts the old `api`, then `runner`, checking each one's old image ID and health;
  3. starts the recorded ingress;
  4. removes the guard.

  Nothing is lost.
- **Once step 10 has started**, `--abort` refuses: the new API may have migrated the job store.
  Going back is `./lorehub rollback <upgrade backup>`, which continues under the same guard
  (§13.4).

**Processor version change.** The helper refuses unless `--processor-change` is given. With it,
the existing 8-step procedure runs under the same guard and ordered switch:
1. step 4 (the guard), then discovery off and `api` restarted (the `api` flag is cleared for
   this one restart);
2. drain or cancel;
3. steps 5 to 9 above;
4. step 10, also checking that `otherProcessorVersionJobs.total` is 0, cancelling what it
   counts;
5. step 11;
6. discovery back on (an `api` restart);
7. steps 12 to 14;
8. regenerate chosen revisions by hand, after the guard is released.

Failure and continuations are as above.

**Lore.** Snapshot first, while the checkout still has the old digest: the identity check refuses
every helper command once `compose.yaml` differs from the containers. Then change the pinned digest
(also `net`'s) and run `docker compose up -d`. Everything restarts; that is a brief full outage, as
with any Lore upgrade today. Lore upgrades stay owner-approved. The steps are in
[operations-compose.md, Upgrading the Lore server](../operations-compose.md#upgrading-the-lore-server).

### 13.4 Rollback

Never automatic. `./lorehub rollback <upgrade backup>`:
1. Read `upgrade.json`. The target is its old image ID, which must still be on the host (or be
   pulled again by its recorded registry digest). Refuse a backup without a manifest, or whose
   image is gone.
2. **The guard.**
   - If a guard exists, rollback continues under it only when it is a failed or interrupted
     upgrade with the same operation id as `upgrade.json`. Any other guard refuses.
   - Without a guard, it takes a new one (`rollback`).

   Then it sets both hold flags and stops `cloudflared`, `local-access`, `runner`, then `api`.
3. **Image-only rollback** is allowed only if the old code accepts the live job store unchanged.
   The check runs the old image's non-mutating job store check against the live store, in a
   one-off container. It passes only when the newer version made no migration. Reports published
   since are kept: same processor version, same report contract.
4. **Otherwise, a restore rollback.** The helper shows the loss boundary, the backup's time.
   Everything LoreHub recorded after it is lost:
   - jobs and reports made since (discovery redoes them after reconciliation);
   - grants, access changes and community marks;
   - runner records, enrollments, checkpoints and provisioning intents.

   Repositories pushed or created in Lore since then stay in Lore, because the Lore store isn't
   touched. Any created through LoreHub lose their LoreHub owner grant and enrollment, and are
   reconciled by hand (repository-provisioning.md, Backup and restore). The operator confirms by
   typing the backup's time. The helper then restores that backup with the old image, as in
   §13.2 steps 3 to 5.
5. Set `LOREHUB_IMAGE` to the old image ID. Then:
   - clear the `api` flag and start `api` with discovery and provisioning off and ingress
     stopped;
   - check its image ID and `processorVersion`, and reconcile;
   - `./lorehub resume` (§13.2 step 7) starts `runner` (checking its image ID) and the recorded
     ingress, then releases the guard.

   A failure at any point enters the held state.

An older API already refuses a newer job store schema. The helper checks first, so it never
switches to an image that would refuse. A rollback across a processor version is a processor
version change in reverse: owner-approved, with the same drain and cancel steps.

## 14. Migration from an existing installation

Goal: keep repositories, jobs, reports, grants, enrollments, checkpoints, runner records and team
tokens. **Rehearsed in C4** on a synthetic installation, never on the persistent server: the
runbook is [migration-compose.md](../migration-compose.md), which lists where it differs from this
section (masking moved unit files, `setup --restore` as the validation window instead of a
`migrate` guard, the stores through `backup.sh` and `lorehub-restore`, quiet jobs required
instead of a drain, the cutover order and its marker, manual fail-closed gates).

| Kept by | How |
|---|---|
| Server key `lores://127.0.0.1:41337` | unchanged inside the namespace (constraint 3), so every keyed record still matches |
| Repository ids and content | the Lore store directory is copied unchanged |
| Team tokens | the issuer keys and URL are copied unchanged (constraint 4); same CA and certificate (SANs already include `127.0.0.1` and the LAN address) |
| Jobs, reports, grants, enrollments, checkpoints, admin token, runner records | `/var/lib/lorehub` is copied to `data/lorehub` (same container path); the runner's existing token file is reused |
| Publisher registration | records `dataDir` (unchanged path) and the hostname. Either set `net`'s hostname to the old host's (`LOREHUB_HOSTNAME`, OD-13), or delete the registration **on the copy** as the documented "restoring somewhere else" step |
| Cloudflare | `cloudflared` moves into the namespace with the same tunnel token; the dashboard's origin `http://127.0.0.1:4300` and Host header are unchanged |

**Phase 1: fence every writer.** This is the start of an announced maintenance window.
1. Pause discovery, then drain or cancel, as for a processor version change.
2. Stop `cloudflared`. That ends people's writes through LoreHub, including repository creation.
3. Stop `lorehub-runner`, then `lorehub-api`. The operator runs no admin commands until
   cutover.
4. Stop `loreserver`, which fences direct Lore clients: pushes, and repository creation with the
   CLI. Then stop `lore-issuer`.
5. `systemctl disable` and `mask` all five units, so that nothing starts them during the window,
   and nothing writes to the source after cutover.
6. Check that the source was stopped cleanly:
   - no `lorehub.lock` and no `runner.lock`. If either exists, follow operations.md first;
   - no process has a file open below the source directories (the inode check, §12.3).
7. Take the three existing backups of the source.

**Phase 2: copy.** The source is never moved or changed.

8. Copy into the new root with `rsync -aHAX --numeric-ids` or `cp -a`, preserving owners and
   modes:
   - the Lore store;
   - `/var/lib/lorehub`, without `runner.lock` or work directories.

   Record the source's checksums or file counts and its job store check. Apply `chown` to the
   container UIDs **on the copy only**.
9. Write the new configuration with container paths and unchanged values:
   - the same server URL, issuer URL, CA, certificate, issuer keys and tokens;
   - the hostname per OD-13.

**Phase 3: validate, still before cutover.** The new stack accepts no writes from anyone. The
first start of the API runs start-up recovery and the publisher check, on the copy only.

10. Take the operation guard (`migrate`, §13) and set the `runner` hold flag. The guard stays
    until step 13 has finished. Start the project with:
    - Lore published on `127.0.0.1` only (`LORE_BIND=127.0.0.1`);
    - no `cloudflared` and no `local-access`, no runner;
    - no `discovery` and no `provisioning` in the configuration.

    `unlock`, `restore` and `upgrade` refuse while the migration's guard exists.
11. Compare against the records from step 7:
    - `lorehub-admin status` (job counts by state);
    - `access list` and grant counts;
    - enrollments and checkpoints;
    - repository ids through the API;
    - a sample of reports opened;
    - an existing team token accepted by the new Lore, with a read-only `lore` list from the host.

    These are reads only: no push, no repository creation, no grant.
12. Any difference leads to the pre-cutover rollback below.

**Cutover** is the first moment the new stack can accept a write from anyone else:
- Lore published to the LAN;
- the runner started;
- discovery or provisioning enabled;
- `cloudflared` started.

The helper records the time in `control/maintenance.log`.
13. Publish Lore on the LAN address. Clear the `runner` flag and start the runner. Enable
    discovery, then provisioning if configured, then start the configured ingress. Check every
    service's health, then release the guard. A failure enters the held state (§13); after
    cutover, recovery is forward (below). A push-to-report smoke uses a scratch repository only
    if the owner agrees, because it is a write.

**Pre-cutover rollback** (before step 13): `docker compose down`, then unmask, enable and start
the systemd units. The source was fenced and masked, so it was never written. Nothing is lost.
The copy is discarded or kept for diagnosis.

**After cutover**, the Compose installation is authoritative, and going back to systemd would
lose everything written since:
- **The default is forward recovery.** Fix the Compose installation, using its own backups and
  procedures (§13).
- **A return to systemd** needs a separately owner-approved reconciliation, for example a reverse
  migration with its own fence, copy and validation. Never restart the old units on their stale
  source; they stay masked to prevent exactly that.

**Source retention.** The old directories, keys and units (masked) stay unchanged until the owner
confirms the migration, for example after a backup of the new installation has been restored in
a drill. Removing them is a separate, explicit step.

## 15. Owner decisions

All fifteen remain **open owner decisions**. The review of `ee651e7` recommended OD-1 to OD-6,
OD-9 to OD-11, OD-14 and OD-15 in principle, and made OD-7, OD-8, OD-12 and OD-13 conditional on
F134 to F138. That is a reviewer recommendation, not approval: none is treated as decided here.
The recommendations below are the author's.

| ID | Decision | Recommendation |
|---|---|---|
| OD-1 | Network model | One private namespace held by an inert `net` (§7.1). Host networking is the documented fallback. Deviates from PD-4's `service:api`. |
| OD-2 | Image for `net` | The pinned Lore image running `sleep` as uid 65534: no extra image, and it changes only on Lore upgrades |
| OD-3 | Lore server packaging | Epic's official `ghcr.io/epicgames/lore/loreserver`, pinned by digest, non-root uid 10004. Self-build from the release tarball only as a fallback. |
| OD-4 | Supported platform | linux/amd64, rootful Docker Engine with Compose v2 on Ubuntu LTS, without user namespace remapping. Not arm64 (no baseline arm64 Lore build), rootless Docker, Podman or Docker Desktop. |
| OD-5 | LoreHub image source and identity | Local build from a release tag first, identified by its local image ID and verified on the running containers (§6.2). GHCR publishing by registry digest, with signing, later, as its own step. |
| OD-6 | Storage | Bind mounts under `LOREHUB_ROOT`, fixed host UIDs 10001–10005 (refused if already in use), local filesystem only |
| OD-7 | Operator-required exits | The entry-point wrapper of §12.2: holds on exits 2, 3, 4, on a lock found at start or left by an exit 1, on a failed restore and during maintenance. Restarts other exits with Docker's delay. Health reflects held. |
| OD-8 | Stale locks after an unclean stop | Fail closed. A guarded `lorehub unlock api` or `unlock runner` (§12.3): exclusive maintenance, a mount-root check, refusal of failed restores and ambiguous locks, typed confirmation. No automatic deletion. Boot-id staleness (code change) later, still refusing a failed restore. No automatic work-root clearing. |
| OD-9 | UI access without Cloudflare | Only the `local` profile, published on the host's loopback, which host processes also reach on the bridge address (§7.2); no LAN UI. Ingress guard: `ingress-check` refuses a tunnel to development mode. |
| OD-10 | Helper script | Yes: POSIX `lorehub` wrapper over `docker compose`, with raw commands documented |
| OD-11 | Backup scheduling | Host systemd timer or cron; no scheduler container |
| OD-12 | Repository creation in a fresh install | Enable provisioning by default **only** with `cloudflare-access`, a valid `publicOrigin` and a separately minted provisioning token (§10). Otherwise off, with repositories created by the Lore CLI. Never in development mode. Alternatively: never by default. |
| OD-13 | Migration | Fence every writer, copy (never move), validate read-only before cutover, pre-cutover rollback to the untouched source, forward recovery after cutover, source kept until the owner confirms (§14). Keep the old hostname through `LOREHUB_HOSTNAME`, or delete the registration on the copy. |
| OD-14 | Lost systemd knobs | Accept no `MemoryHigh`, no I/O priority class, broader address families (§9.2, §11) |
| OD-15 | Tunnel token | `--token-file` only, never `TUNNEL_TOKEN` |

## 16. Feasibility evidence

**Status of this evidence.** V1–V16 are **author-reported** observations from one run. They have
not been independently executed, and no CI ran them. The scripts of that run printed their
results and did not assert them. After review (F139), `build.sh` and `checks.sh` were corrected:
- `build.sh` uses a new directory and never deletes one;
- `checks.sh` asserts each intended result and exits non-zero on failure;
- after re-review (revision 3), each probe directory has its own Compose project and image tag
  (`lhprobe-<random>`), which every script and README command passes explicitly;
- `setup.sh` and `checks.sh` refuse busy host ports, and `checks.sh` refuses a project that runs
  from another directory or doesn't own the published ports, instead of taking it down;
- every script uses absolute paths and quoted bind arguments.

The corrected scripts were checked for syntax and for their refusals and exit codes. The probe
was **not** run again (no rerun was required for the design correction).

**Probe environment.**
- WSL2 Ubuntu 22.04: 16 vCPU, 15 GiB, Docker Engine 29.1.3, Compose 2.40.3, buildx 0.30.1,
  **cgroup v1** with the cgroupfs driver.
- The LoreHub image was built from `git archive 3d6b6ab`.
- Data was synthetic: the committed Godot fixtures in `packages/godot-diff/test/fixtures/` and
  throwaway keys and tokens.
- Docker was installed for the probe and purged afterwards.
- Probe files are in [`scripts/compose-probe/`](../../scripts/compose-probe/): disposable, not
  the distribution.

| # | Check | Result |
|---|---|---|
| V1 | Official Lore image facts (§3) | verified from the registry and `docker run` |
| V2 | Lore image as uid 10004, read-only, our TLS + JWT `local.toml`, issuer in the namespace | started, `authenticated: true`, TLS on QUIC and gRPC |
| V3 | LoreHub image: Node 22.23.5 trixie-slim, Linux SDK native package, web build | built in 16 s, 441 MB, runs as 10001 |
| V4 | `api` and `runner` in separate containers over the shared loopback; unchanged loopback rules | runner claimed through `127.0.0.1:4301`; a foreign Host got 403 |
| V5 | Push from the host network through published 41337/tcp+udp (`createRepository`, then push) → discovery → runner container → worker → publication | job succeeded, processor version 5, `godot-diff`: "node ScoreLabel: renamed from Score" |
| V6 | Browser path through `local-access` on host 127.0.0.1:4300 | web index 200, repository list, report JSON |
| V7 | `docker compose down` (containers removed), then `up` | API up in about 1 s, no lock or registration refusal, report still served |
| V8 | API-only recreate | API back in about 1 s; `lore` and `net` not restarted; runner reconnected; new pushes processed. This shows recreating one service is cheap. It is **not** evidence of a safe upgrade (§13.3) |
| V9 | Runner isolation and limits | API state unreadable; memory limit 2 GiB; pids 256; read-only rootfs; admin listener 401 with a wrong token. Observation, not a property to keep: browser listener 200 from the runner (development mode) |
| V10 | `backup.sh` online and `lorehub-restore` in place through a one-off container | backup with 6 jobs (schema 7) checked; `pre-restore-…` made; API restarted, reports served |
| V11 | `lore` stopped, store copied, started | namespace intact; report reads 504 meanwhile; later pushes processed |
| V12 | `net` recreated / killed | joined containers split off; `up -d` heals a recreate; `restart` heals a kill |
| V13 | Unclean stop (WSL distro terminated) | stale `lorehub.lock` and `runner.lock`; restart loops (API exit 1, runner exit 3); deleting both by hand after checking recovered, and queued jobs ran. The design replaces the loop with a hold and the hand deletion with `unlock` (§12) |
| V14 | CRLF in the build context | `backup.sh` fails; LF copy works |
| V15 | Hostname inside joined containers | the holder's `lorehub` |
| V16 | Final state | 6 of 6 jobs succeeded, 0 failed, `otherProcessorVersionJobs` 0, publisher registered. Idle memory: API 128 MiB, runner 60 MiB, Lore 113 MiB, issuer 26 MiB, forwarder 8 MiB, `net` 0.5 MiB |

**Verified from source only.**
- `cloudflared` has `--token-file` / `TUNNEL_TOKEN_FILE`, and its images are distroless non-root
  (release notes, `subcommands.go`).
- LoreHub's contracts that this revision relies on, read at `3d6b6ab`:
  - `lorehub-restore` keeps its staging directory, rollback directory and lock after a failed
    put-back;
  - the API refuses `provisioning` in development mode and a provisioning token equal to the
    browsing token;
  - the claim route answers 409 `processor_version_mismatch`, and the runner then exits 3;
  - the API exits 1 on every start failure, its lock refusal included;
  - `PROCESSOR_VERSION` is in `packages/report-store/src/key.ts`;
  - `config-backup.sh` names members relative to `/`.

**Assumed, not verified.**
- cgroup v2 limits (`memory.max`); a worker OOM kill failing its attempt; a runner OOM kill being
  held and recovered (C1 gates).
- `docker stop` during a running job killing the worker tree (C1 gate).
- A clean host reboot stopping containers gracefully.
- The wrapper as designed: holding, health, signal forwarding (C1 tests).
- Docker's restart delay cap (the doubling from 100 ms is documented).
- The peer address of connections arriving through the published `127.0.0.1:4300`, which the
  forwarder's filter relies on, and whether other machines can reach the bridge address.
- `cloudflared` in the namespace against a real Access application.
- A LAN client on another machine reaching QUIC through the published UDP port: only the host
  was tested.
- The Lore healthcheck through `/dev/tcp`.
- Docker's default seccomp equivalence.
- Cosign signatures of the Lore image.
- Load, large assets and performance parity with systemd.
- The helper's procedures (unlock, restore, upgrade, rollback, configuration restore,
  migration): designed, not built or run.

Probe time was about 35 minutes, including the stale-lock detour. Nothing was deployed and no
real data was used.

## 17. Unresolved risks and limitations

- **No baseline arm64.** amd64 only, until Epic publishes a baseline arm64 Linux build.
- **Holder coupling.** If `net` is recreated or dies, the other containers keep running but are
  unreachable until `up -d` or `restart` (§7.3). Rare (`sleep`), but an outage needs an operator
  to notice it.
- **Stale locks after power loss** still need an operator (OD-8), as on systemd today. A helper
  that fails or dies during an operation leaves its guard, with the services held and stopped
  (§13), until a continuation or the operator resolves it. That is deliberately fail-closed.
- **Docker trust.** The Docker daemon is root, and `docker` group membership equals root. There
  are no separate user namespaces (§9.2). Anyone with that access can bypass every guard here:
  the ingress check, the operation guard and hold flags, the published addresses. Image supply chain: pin
  digests, verify the Lore image's cosign signature at release time.
- **Development mode on the host.** With the `local` profile, every local user and process of
  the host can read every repository, as with systemd today (§7.2).
- **Non-atomic upgrades.** Compose can leave services on different images. The helper orders and
  checks the switch, but a raw `docker compose up -d` bypasses it. The claim check still refuses
  a runner of another processor version.
- **Rollback loses data** whenever the newer version migrated the job store. The loss boundary is
  the upgrade backup's time, shown before confirmation (§13.4).
- **Migration is one-way after cutover**, unless the owner approves a reverse migration (§14).
- **Not yet ported:**
  - `lore-snapshot.sh` and `lore-restore-drill.ts` still assume systemd and a host `loreserver`;
  - the upgrade, rollback, unlock, restore and setup helpers are new code to review. The
    mount-root inode check (§12.3) is the most involved part;
  - the entry-point wrapper is new code and must not mask genuine failures.
- **Image size and npm dependencies.** The production image should drop web runtime
  dependencies. `npm ci --ignore-scripts` assumes no dependency needs install scripts (true
  today).
- **Lost systemd knobs:** MemoryHigh, I/O priority, address families (OD-14).
- **Evidence limits.** The probe ran on WSL2 with cgroup v1. Target-host evidence (Ubuntu
  cgroup v2, systemd-managed `docker.service`) is the first acceptance item of stage C1.

## 18. Implementation stages and acceptance criteria

Each stage is a separate PR, reviewed and owner-authorized. Testing follows D028 and D030:
- targeted checks;
- one smoke on a clean Ubuntu LTS host (cgroup v2), with no platform matrix;
- the 30-minute stop rule.

No stage changes the semantic diff packages, report contracts, processor version or runner
protocol. The real-data and operational gates in operations.md stay in force.

**C1. Image and Compose project (no migration).**
- Deliverables:
  - production `Dockerfile` (pinned digests, server-only dependencies, processor-version label
    from the constant, §6.1);
  - `.gitattributes` for LF;
  - `compose.yaml` with `net` (uid 65534, own network), `lore`, `issuer`, `api`, `runner`, the
    profiles `cloudflare` (with `ingress-check`) and `local`;
  - the entry-point wrapper (§12.2); healthchecks; `.env.example`; the `local-access`
    forwarder with its peer filter;
  - docs in `docs/operations-compose.md`.
- Acceptance, on a clean Ubuntu host. Each item is a pass or fail check that the PR reports:
  1. `docker compose build` and `up` from the docs, with manual secret setup allowed.
  2. Push-to-report for one Godot and one Unreal fixture (committed or generated, no private
     assets).
  3. Persistence across `down`/`up` and across a host reboot.
  4. The V9 isolation checks, asserted.
  5. **Worker-only OOM.** The runner's `memory.max` is 2 GiB. A synthetic worker pushed over the
     container limit is killed. Its attempt ends failed or is retried by the existing policy. The
     runner keeps claiming. No job is `succeeded` without a valid published report.
  6. **Whole-runner OOM.** The runner process itself is OOM-killed while a job runs, on a
     throwaway test host only. The kill is induced by a test-only allocation in the runner
     process, or with `kill -KILL <runner pid>` from the host if a real OOM can't be
     targeted reliably, and the PR reports which was used. The container exits and
     restarts, then is **held** on the stale `runner.lock`, not looped. After the lease expires,
     the API makes the job claimable again (lease recovery). The manual recovery (stop, check,
     remove the lock; `unlock` itself comes in C2) brings the runner back. The job then succeeds
     or fails with a classified code; there is never a false success.
  7. **Ordinary stop during an active synthetic job.** `docker compose stop runner` while a job
     runs: the worker tree is gone, no lock is left, and the job is retried after its lease and
     succeeds.
  8. **Namespace recovery.** `net` recreated, then `docker compose up -d`: every service is
     reachable again (one check, not a matrix).
  9. **Holding.** An exit 3, a stale API lock (the V13 case) and a hold flag are each
     held: the container stays up, shows unhealthy, and restarts no more. An exit 1 without a
     lock is restarted. `docker compose stop` of a held container returns promptly.
  10. **Ingress guard.** `--profile cloudflare up` with a development-mode configuration does not
      start `cloudflared`.
  11. **Forwarder reach.** A host process reaches `local-access` (expected). A container on
      another network does not. The peer address it filters on is confirmed.
  12. `docker inspect` and `docker history` show no secret.
  13. Wrapper unit tests: every exit code, the start checks, SIGTERM while running and while
      held, the status file.

**C2. Initialization, credentials and the helper.**
- Deliverables: one-shot `init`; `lorehub setup`, `mint-token`, `admin`, `unlock`.
- Acceptance:
  1. From an empty directory to a report in at most the five documented steps (§10).
  2. Rerunning `setup` changes no secret. It refuses UIDs already in use.
  3. Every file's owner and mode match §8.
  4. `setup` writes `provisioning` only under the §10 conditions, and never in development mode.
  5. `unlock` recovers the V13 case. It refuses:
     - while the service runs;
     - while a one-off container or a host process uses the mount root;
     - while another operation's guard exists;
     - with a failed restore's staging directory present;
     - for an unreadable lock or one from another host.

     Each refusal changes nothing.
  6. `cloudflared` with a real Access application (owner-authorized), or explicitly reported as
     not verified.

**C3. Backup, restore, upgrade and rollback.**
- Deliverables:
  - configurable stop/start for `lore-snapshot.sh`;
  - a containerized restore drill;
  - `lorehub backup`, `snapshot-lore`, `restore`, `resume`, `restore-config`, `upgrade`,
    `rollback`, and their docs.
- Acceptance:
  1. A drill restores all three backups into a fresh `LOREHUB_ROOT` on the same host. The
     original installation's files are byte-for-byte unchanged afterwards. The drill reproduces
     jobs, reports, grants and repositories, with numeric owners kept.
  2. An upgrade between two image builds, with every running container's image ID checked. One
     of the builds has a job store migration; rolling it back goes through the backup, with the
     loss boundary shown. An image-only rollback is accepted only without a migration.
  3. `upgrade` refuses:
     - a label that differs from the image's constant;
     - a processor-version change without `--processor-change`;
     - an already mixed `api`/`runner` pair.
  4. A failed restore leaves both services held; `unlock` and `resume` refuse until it is
     repaired.
  5. **Guard lifetime.** An upgrade made to fail at step 11 (runner check) and, separately, at
     step 13 (ingress check) ends in the held state of §13: guard kept, both flags set, ingress,
     `runner` and `api` stopped. A second `upgrade`, `restore` or `unlock` started meanwhile is
     refused. `upgrade --resume` then completes it. `upgrade --abort` is refused after step 10 and
     works before it. The guard is removed only after ingress is running and every image ID
     matches.

**C4. Migration from systemd** (needs separate owner authorization for any pilot data).
- Acceptance: a rehearsal on a **copy** of an installation, never on the source:
  1. every writer is fenced (units stopped and masked, and no open files, checked) before the
     copy;
  2. the same server key, repository ids, grants, jobs, reports and enrollments;
  3. existing team tokens accepted;
  4. the Cloudflare origin unchanged;
  5. a pre-cutover rollback to the systemd units with the source unchanged (checksums);
  6. the cutover time recorded.

**Optional, later:** GHCR publishing and signing (OD-5); boot-id lock staleness (OD-8).
