# Design: single-host Docker Compose distribution

Status: **Proposed, not approved.** Research, feasibility probes and design only. No production
distribution, deployment or product change. Code baseline: main `3d6b6ab` (PR #47, processor
version 5). Planning read at `535aca7`. Choices marked **OD-n** need the owner's decision (§15).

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
  per container: mount, PID and user namespaces, root filesystem, capabilities and cgroup limits.
- **The official Lore image is reusable.** `ghcr.io/epicgames/lore/loreserver:0.15.0` exists,
  is MIT, is tied to the release asset's SHA-256 by a label, and runs unchanged as a non-root
  user on a read-only root filesystem with LoreHub's TLS and JWT configuration (probe).
- **API and runner share one image.** That also removes the mixed processor version hazard
  inside a Compose project: both always run the same `PROCESSOR_VERSION`.
- **A full push-to-report probe passed.**
  - Setup: Docker 29.1.3 and Compose 2.40.3 on WSL2 Ubuntu 22.04, synthetic data.
  - Flow: a push through the published QUIC/gRPC port, discovery, the runner container, a
    worker, publication, and the report read through the browser listener.
  - Persistence: the report survived a full `down`/`up`, an API-only recreate, a Lore stop and
    start, and a backup with an in-place restore.
- **Two problems surfaced** and are addressed in the design:
  1. Compose restart policies cannot express `RestartPreventExitStatus`, so operator-required
     exits loop (§12.1).
  2. An unclean stop leaves the data directory lock and `runner.lock` behind. The restarted
     containers then refuse forever until an operator removes them (§12.2). This was observed
     when WSL killed the distro.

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
│ local-access (profile local)      0.0.0.0:14300 → 127.0.0.1:4300 (host 127.0.0.1:4300) LoreHub image   │
└──────────────────────────────────────────────────────────────────────────────────────────────────────┘
   each container: own mount, PID, user and UTS view, read-only root filesystem, no capabilities,
   no-new-privileges, own memory/CPU/pids limits; only its own bind mounts
```

| Service | Image | Entry point | Mounts | Responsibility |
|---|---|---|---|---|
| `net` | Lore image (pinned digest) | `sleep infinity` under `init` | none | Holds the namespace, its published ports and the hostname `lorehub`. Never restarts on a LoreHub upgrade (§7.3). |
| `issuer` | LoreHub | `scripts/ops/lore-issuer.ts` | issuer public dir (ro) | Unchanged role. Healthcheck gates `lore`. |
| `lore` | Lore image (pinned digest) | `loreserver` | store (rw), `local.toml` (ro), TLS cert and key (ro) | The team's repositories. Unchanged configuration apart from certificate paths. |
| `api` | LoreHub | `apps/api/src/main.ts` | state (rw), config (ro), its Lore token (ro), backup dir (rw) | Browsing, web, jobs, discovery, grants, publication: unchanged. |
| `runner` | LoreHub | `apps/runner/src/main.ts` | work root (rw), config (ro), its tokens (ro) | Profile B semantics, in a container ("profile C" in the pipeline design, PD-17). |
| `cloudflared` | `cloudflare/cloudflared` (pinned digest) | `tunnel run --token-file …` | tunnel token (ro) | Optional. Replaces the host's `cloudflared`; dashboard origin unchanged. |
| `local-access` | LoreHub | a ~10-line TCP forwarder (new script) | none | Optional, development mode or a host-local check. Publishes to the **host's loopback only** (§7.2). |
| (one-shot) `tools` | LoreHub | `lorehub-admin`, `lore-token mint`, `lorehub-restore`, backups | as each command needs | Run with `docker compose run --rm` or `exec`; never long-running. |

The API and the web application stay one container. The API already serves the static build
(`webDir`), so an extra web server would be an unnecessary service. The supervised runner
(profile A) is not used: the API configuration has no `processing.runner.supervise`.

No new service was introduced beyond `net`, which runs no application code. There is no
database server, broker, scheduler or orchestrator.

## 6. Images, build and versioning

### 6.1 The LoreHub image

One multi-stage image, verified in the probe:

```dockerfile
FROM node:22.23.5-trixie-slim@sha256:<pinned> AS build      # npm ci (all workspaces) + npm run web:build
FROM node:22.23.5-trixie-slim@sha256:<pinned>               # npm ci --omit=dev --ignore-scripts, copy web dist
# users 10001 lorehub, 10002 lorehub-runner (no login shell); /var/lib/lorehub* 0700
LABEL org.opencontainers.image.revision=<commit> org.opencontainers.image.licenses=AGPL-3.0-only
LABEL io.lorehub.processor-version=5
```

- **Base image.** `node:22.23.5-trixie-slim`, the D026 Node version and the same Debian release
  as the Lore image. The SDK's native package `@lore-vcs/sdk-amd64-unknown-linux` needs glibc,
  so not Alpine. Pin it by digest.
- **No build step for TypeScript.** The services run with `--experimental-strip-types` exactly
  as today; the only build output is the web bundle.
- **One image, three runtime roles** (`api`, `runner`, `issuer`) plus the CLI tools.
  - The API and the runner can't drift apart in processor version within a project. That closes
    the "mixed versions do not stop by themselves" hazard in operations.md for the supported
    topology.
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
| LoreHub releases | Git tags `vX.Y.Z`. Image tags `X.Y.Z` and `sha-<commit>`. The release's `compose.yaml` refers to images by digest; `.env` holds `LOREHUB_IMAGE` so a rollback edits one line |
| Lore server | Each LoreHub release names the Lore version it was tested with and pins `loreserver@sha256:…`. Changing it is a separate, owner-approved Lore upgrade, as today |
| `cloudflared` | Pinned by digest; upgraded deliberately |
| Processor version | The image label `io.lorehub.processor-version` lets the upgrade helper detect a processor version change and require the drain procedure (§13.3) |
| Where images come from | OD-5: build locally from a tagged checkout (`docker compose build`) first; publish to GHCR from GitHub Actions later, signed |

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
| 4300/tcp → `local-access` 14300 | `127.0.0.1` only, profile `local` | Development mode over SSH forwarding to the host, or a host-local check. The host port must stay 4300, because the browser's `Host` header must name the API's own port. A foreign Host still gets 403 (verified). |

The runner (4301), admin (4302) and issuer (41340) listeners are never published. They can't be,
because they bind loopback. People reach the UI through `cloudflared` in the namespace, which
uses the existing Access setup with an unchanged origin. A UI on the LAN without Cloudflare is
**not** offered: development mode has no sign-in. LAN HTTPS with another identity provider would
need a new auth mode; that is a future owner decision, not part of this distribution.

### 7.3 Namespace lifecycle (verified)

| Event | Effect | Recovery |
|---|---|---|
| `api` or `runner` recreated (LoreHub upgrade) | The new container joins the existing namespace. Lore and `net` don't restart; the runner reconnects with backoff. | none needed |
| `lore` stopped and started (snapshot) | Namespace intact. Report reads answer 504 while Lore is down, as documented. | none needed |
| `net` recreated (Lore image change) | Joined containers stay in the old namespace; published ports reach the new, empty one. | `docker compose up -d` recreates every dependent (verified) |
| `net` killed (not recreated) | Same split. `up -d` only restarts `net`. | `docker compose restart` (verified) |
| Docker daemon or host restart | Containers came back in one consistent namespace (observed when WSL restarted the distro) | none, except stale locks (§12.2) |

The helper (§10) should make "Lore upgrade" a single command that runs `docker compose up -d`.

### 7.4 What a shared namespace does and doesn't share

- **Shared, as on today's host loopback:**
  - any process in the namespace can connect to any loopback listener;
  - the runner and admin listeners still need their tokens (a wrong admin token got 401 from
    inside the runner container);
  - the browser listener needs a verified Access token in `cloudflare-access` mode.
- **Development mode is wide open.** Every process, the runner's workers included, can read
  every configured repository through 4300 (verified 200 from the runner). That is the same on
  systemd today, and is why development mode is for synthetic sandboxes only.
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
```

- **Container paths match today's layout.** That keeps configuration files and the publisher
  registration (`dataDir`) valid across a migration.
- **Bind mounts, not named volumes**, because:
  - `lore-snapshot.sh` (rsync with `--link-dest`), `config-backup.sh` and off-host copies work
    on plain host paths;
  - an accidental `docker compose down -v` can't delete them;
  - an existing installation migrates by copying directories.
- **Fixed UIDs** 10001–10005. The existing checks are unchanged: the API refuses state directories
  that aren't 0700 and its own (A36.6), and both services refuse token files that are
  group/world-readable or owned by another user. They worked on bind mounts in the probe.
- **Temporary space.** The read-only root filesystem gets `tmpfs` on `/tmp`. Give it a small size
  cap, because tmpfs counts against the container's memory limit. Large temporary data already
  lives under the data directory and the work root.

## 9. Credentials and security boundaries

### 9.1 Provisioning

| Credential | Created by | Lives | Mounted into |
|---|---|---|---|
| Private CA key and Lore server certificate | init (`openssl`, as in operations.md), SANs `127.0.0.1` plus the configured host names/IPs | `secrets/ca`, `secrets/lore-tls` | `lore` (cert and key); CA certificate into `api`, `runner` and handed to the team |
| Issuer key pair | init: `lore-token.ts keygen` (unchanged) in a one-shot LoreHub container | `secrets/issuer` | public half only into `issuer`. The private key is never mounted into a long-running container |
| LoreHub read tokens (API, runner, optional provisioner) | init: `lore-token.ts mint --out … --owner <uid>:<gid>` (unchanged, 0600 from creation) | `secrets/api`, `secrets/runner` | the owning service only |
| Runner token | `lorehub-admin runner add` through the admin listener (`docker compose exec api …`; verified). The helper writes it 0600 for uid 10002. | `secrets/runner/runner.token` | `runner` only |
| Admin token | the API, in its data directory (unchanged) | `data/lorehub/data/admin.token` | `api`; admin commands run inside it |
| Team tokens | `lorehub mint-token <name> --actions read,write --days 90` | `secrets/people/` until handed over | none |
| Tunnel token | the Cloudflare dashboard | `secrets/cloudflared/tunnel.token` | `cloudflared` with `--token-file` / `TUNNEL_TOKEN_FILE`. Confirmed in cloudflared's source; not run. Never `TUNNEL_TOKEN` in the environment, which `docker inspect` shows. |

- **No secret is passed as an environment variable, a build argument or a Compose `secrets:`
  entry.** Compose file secrets outside Swarm are bind mounts that keep the host file's owner
  and mode, which plain read-only directory mounts already give. Docs say the `uid`/`gid`/`mode`
  options are not honoured there; that was not probed.
- **`LOREHUB_TEST_FAULT`** (F076). A container gets only the environment Compose declares,
  which never includes it. The entry-point wrapper (§12.1) also unsets it, mirroring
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
   - Create the repository either from LoreHub's New repository action (self-service S2, which
     enrolls it in discovery: S3) or with the Lore CLI and `./lorehub admin discovery enroll`.
   - Push to `lores://<host>:41337/<repository>`. Discovery enqueues it; the runner produces the
     report.

The helper (OD-10) is a short POSIX shell script around `docker compose`: `setup`, `admin`,
`mint-token`, `backup`, `snapshot-lore`, `restore`, `upgrade`, `unlock`. Everything it does stays
expressible as documented raw `docker compose` commands. Repository creation in a fresh install
needs a provisioning token and `provisioning` enabled for the server; whether the distribution
enables it by default is OD-12.

## 11. Resource containment

| systemd today | Compose | Status |
|---|---|---|
| Runner `MemoryMax=2G` (runner + every worker) | `mem_limit: 2g`, `memswap_limit: 2g` on `runner`; workers are in its cgroup | verified on cgroup v1 (`memory.limit_in_bytes` 2147483648); cgroup v2 `memory.max` assumed |
| Runner `MemoryHigh=1536M` | none: Compose has no `memory.high` | lost; the hard limit stays. Accept (OD-14) |
| API `MemoryMax=1G`, `MemoryHigh=768M` | `mem_limit: 1g` | as above |
| `CPUQuota=400%`, `CPUWeight=50` | `cpus: 4`, `cpu_shares: 512` | configured; scheduler effect not measured |
| `Nice=10`, idle I/O priority | the wrapper starts the runner with `nice -n 10` (allowed without privileges); the producer already lowers each worker's priority; no I/O class | partial; I/O priority lost (`blkio_weight` only with BFQ) |
| `TasksMax=256`, `LimitNOFILE=4096` | `pids_limit: 256`, `ulimits: nofile` | pids verified |
| `KillMode=control-group`, `TimeoutStopSec=60/90` | `stop_grace_period: 60s/90s`. When a container's init exits, the kernel kills every process left in its PID namespace, detached worker groups included. | Docker semantics. Graceful SIGTERM drain verified; a stop during a running job not probed |
| `RestartPreventExitStatus=2 3 4` (runner), `2` (API) | **no equivalent** in restart policies → entry-point wrapper (§12.1) | design |
| Wall clock (10 min), worker heap (1 GiB), PD-10 (2 GiB), file limits, 16 MiB report, `minFreeMiB` | unchanged: inside the application | unchanged |
| Disk, network | not bounded, as today | unchanged |

Profile A's forced-stop verification (F060) is not used: the runner is always its own container.
The runner's own worker kill on cancel, lease end or wall clock is unchanged.

## 12. Readiness, restart and stale locks

### 12.1 Start order, health and operator-required exits

| Service | Readiness | Depends on |
|---|---|---|
| `issuer` | healthcheck `node -e fetch(jwks.json)` (verified) | `net` |
| `lore` | healthcheck: a TCP probe of 41339 with bash's `/dev/tcp`, since the image has no curl (not probed) | `issuer` healthy (verified: Lore reads keys at its start) |
| `api` | healthcheck: any HTTP answer on 4300; `/api/health` needs auth in access mode, so a 401 still means alive | `lore` started. The API doesn't need Lore ready: its first discovery pass failed with code 28 and the next succeeded (verified) |
| `runner` | none | `api` started. Claims back off on ECONNREFUSED (verified) |

Docker restart policies (`no`, `always`, `unless-stopped`, `on-failure[:n]`) can't exclude exit
codes. The probe's runner refused and restarted 21 times in about 6 minutes (exit 3). Proposed (OD-7): a small entry-point
wrapper, the image's `ENTRYPOINT`, under `init: true`:
1. it unsets `LOREHUB_TEST_FAULT` and applies `nice` for the runner;
2. it runs the service;
3. on an operator-required exit (API 2; runner 2, 3, 4) it logs `held: operator required (exit
   N)`, kills any process left in the container (`kill -KILL -1`, as stopping the systemd unit
   would), marks itself unhealthy and sleeps instead of exiting;
4. on any other exit it exits with that code, so `restart: unless-stopped` restarts it.

`docker compose ps` then shows the service as unhealthy, not as restarting.

### 12.2 Stale locks after an unclean stop (observed)

WSL terminated the distro between two probe commands, which killed every container without a
graceful stop, as a power loss or OOM kill of the whole host would. After the daemon restarted
them:
- **API:** "the LoreHub data directory is in use by process 7 on lorehub, since …" (exit 1),
  in a restart loop.
- **Runner:** "the work root is in use by process 7 on lorehub" (exit 3), in a restart loop.

Pid 7 was each one's own new pid: PID namespaces restart numbering, so a liveness check is
meaningless across container lifetimes. The documented manual recovery fixed both:
1. stop `api` and `runner`;
2. check that nothing else uses the volumes;
3. delete `data/lorehub.lock` and `work/runner.lock`;
4. start them again.

The jobs queued meanwhile were then processed.

This is **pre-existing**. Under systemd an unclean stop leaves the same locks. The API's exit 1
also loops there (`RestartPreventExitStatus` lists only 2); the runner's exit 3 is held. Options:

| Option | Safety | Change |
|---|---|---|
| (a) Keep fail-closed; the wrapper holds instead of looping; `./lorehub unlock` stops both services, refuses while any project container or one-off run of `api`/`runner` is alive, shows each lock, and deletes on confirmation | as today | helper only. **Recommended for the first stage.** |
| (b) Record the kernel boot id (`/proc/sys/kernel/random/boot_id`, the host's, also inside containers) in `lorehub.lock`, `runner.lock` and the owner records. A lock from an earlier boot is provably stale (no process survives a reboot) and may be removed at start. | Covers reboot and power loss exactly. Not an OOM kill or `docker kill` of one container, which stay manual. | Small code change in `DataDirLock`, the work root and their tests. Owner decision (OD-8), later stage. |
| (c) Clear the runner's work root whenever its container starts (a new PID namespace means no earlier worker survives) | Safe only while nothing else mounts the work root: a concurrent one-off `docker compose run runner` would break it | **Not recommended.** |

Locks are released on every graceful stop: `docker compose down`/`up`, `restart` and the
API-only recreate all restarted cleanly. A clean host reboot should stop containers with their
grace period too; that was **not** verified, and depends on the Docker unit's own stop timeout.

## 13. Backup, recovery, upgrades and rollback

### 13.1 Backups

| Data | Command | Status |
|---|---|---|
| Job store and report store (online) | `docker compose exec -w /opt/lorehub/app/scripts/ops api sh backup.sh /backup`, which runs `backup.sh` unchanged | verified (with LF scripts): `jobs.db`, `reports.tar`, `SHA256SUMS`, 0600, in `backup/` on the host |
| Lore store (server stopped) | `lore-snapshot.sh`, with its `systemctl stop/start` made configurable (for example `LORE_STOP` / `LORE_START` = `docker compose stop lore` / `start lore`). Same staging, `--link-dest`, atomic `latest`, pruning. | Stopping `lore` alone, copying `data/lore` and starting it was verified; the script change is not implemented |
| Configuration and keys | `config-backup.sh` as root on `config/`, `secrets/`, `.env`, `compose.yaml` (host paths; unchanged script) | unchanged tool; not rerun |
| Off-host | unchanged requirement: an encrypted copy elsewhere | — |

Scheduling uses the host's systemd timer or cron calling `./lorehub backup` and
`./lorehub snapshot-lore` (OD-11). A scheduler container would be an unnecessary service.

### 13.2 Restore

- **LoreHub stores.**
  1. `docker compose stop runner api`.
  2. `docker compose run --rm --no-deps api node … apps/cli/src/lorehub-restore.ts
     /backup/<backup> /var/lib/lorehub`.
  3. `docker compose start api runner`.

  This was verified in place: staging, checks, a `pre-restore-…` directory, the API started, and
  reports were served. The one-off container shares the namespace hostname, so the publisher
  registration check passes unchanged. The existing precautions apply unchanged: start with
  discovery off, provisioning off and `cloudflared` stopped, then reconcile.
- **Lore store and disaster recovery.** Same steps as operations.md, with
  `docker compose stop/start lore`. `lore-restore-drill.ts` needs a `loreserver` to serve the
  copy: run the official image on other ports, in its own throwaway namespace (implementation
  stage).

### 13.3 Upgrades

- **LoreHub, same processor version.**
  1. `./lorehub upgrade <version>`: a backup first, then update `LOREHUB_IMAGE` in `.env`.
  2. `docker compose up -d` recreates `api`, `runner`, `issuer` and `local-access` only. It took
     about 1 s in the probe, with no Lore or namespace restart.
  3. Job store migrations run at the API's first start, as today.
- **Processor version change.** The existing 8-step procedure maps one-to-one:
  1. turn discovery off in the configuration and restart `api`;
  2. drain or cancel;
  3. `docker compose stop runner api`;
  4. back up and switch the image;
  5. `docker compose up -d api` alone and check `otherProcessorVersionJobs.total` = 0;
  6. start `runner`;
  7. turn discovery back on;
  8. regenerate chosen revisions by hand.

  Because both services use one image, step 3's "every runner of the old version" is just
  `runner`. The helper compares the old and new images' `io.lorehub.processor-version` labels and
  refuses a plain upgrade across a change.
- **Lore.** Change the pinned digest (also `net`'s), snapshot first, then `docker compose up -d`.
  Everything restarts; that is a brief full outage, as with any Lore upgrade today. Lore upgrades
  stay owner-approved.

### 13.4 Rollback

- Set the previous `LOREHUB_IMAGE` and `docker compose up -d`.
- If the newer version migrated the job store, an older API refuses it. Restore the backup the
  upgrade took first, as operations.md's Rollback describes; grants and jobs made since are lost
  with it.
- Older images stay on the host until pruned, so rolling back needs no rebuild.

## 14. Migration from an existing installation

Goal: keep repositories, jobs, reports, grants, enrollments, checkpoints, runner records and team
tokens. **Not rehearsed.** The persistent server was not touched; rehearsing is a separately
authorized stage (C4).

| Kept by | How |
|---|---|
| Server key `lores://127.0.0.1:41337` | unchanged inside the namespace (constraint 3), so every keyed record still matches |
| Repository ids and content | the Lore store directory is copied unchanged |
| Team tokens | the issuer keys and URL are copied unchanged (constraint 4); same CA and certificate (SANs already include `127.0.0.1` and the LAN address) |
| Jobs, reports, grants, enrollments, checkpoints, admin token, runner records | `/var/lib/lorehub` is copied to `data/lorehub` (same container path); the runner's existing token file is reused |
| Publisher registration | records `dataDir` (unchanged path) and the hostname. Either set `net`'s hostname to the old host's (`LOREHUB_HOSTNAME`, OD-13) or delete the registration as the documented "restoring somewhere else" step, once the systemd API is stopped for good |
| Cloudflare | `cloudflared` moves into the namespace with the same tunnel token; the dashboard's origin `http://127.0.0.1:4300` and Host header are unchanged |

Procedure (proposed):
1. Take all three existing backups.
2. Pause discovery and drain, as for a processor version change.
3. Stop and disable `lorehub-runner`, `lorehub-api`, `loreserver`, `lore-issuer` and `cloudflared`.
4. **Copy**, don't move, into `/srv/lorehub`:
   - the Lore store;
   - `/var/lib/lorehub`;
   - configuration, rewriting only the token and certificate paths;
   - keys and tokens.

   Then `chown` to the container UIDs. Don't copy `runner.lock` or work directories.
5. Start the project with discovery off and without `cloudflared`. Compare `lorehub-admin
   status`, `access list` and the repository list with the records from step 1.
6. Enable discovery, then `cloudflared`.

Rollback: `docker compose down`, then re-enable the systemd units. The original directories were
untouched. Anything pushed, granted or generated after step 5 exists only in the new copy.

## 15. Owner decisions

| ID | Decision | Recommendation |
|---|---|---|
| OD-1 | Network model | One private namespace held by an inert `net` (§7.1). Host networking is the documented fallback. Deviates from PD-4's `service:api`. |
| OD-2 | Image for `net` | The pinned Lore image running `sleep`: no extra image, and it changes only on Lore upgrades |
| OD-3 | Lore server packaging | Epic's official `ghcr.io/epicgames/lore/loreserver`, pinned by digest, non-root uid 10004. Self-build from the release tarball only as a fallback. |
| OD-4 | Supported platform | linux/amd64, rootful Docker Engine with Compose v2 on Ubuntu LTS. Not arm64 (no baseline arm64 Lore build), rootless Docker, Podman or Docker Desktop. |
| OD-5 | LoreHub image source | Local build from a release tag first; GHCR publishing with signing later, as its own step |
| OD-6 | Storage | Bind mounts under `LOREHUB_ROOT`, fixed UIDs 10001–10005, local filesystem only |
| OD-7 | Operator-required exits | Entry-point wrapper that holds (unhealthy) instead of restart-looping |
| OD-8 | Stale locks after an unclean stop | Keep fail-closed plus `lorehub unlock` now. Consider boot-id staleness (code change) later. No automatic work-root clearing. |
| OD-9 | UI access without Cloudflare | Only the `local` profile on the host's loopback (SSH forwarding); no LAN UI |
| OD-10 | Helper script | Yes: POSIX `lorehub` wrapper over `docker compose`, with raw commands documented |
| OD-11 | Backup scheduling | Host systemd timer or cron; no scheduler container |
| OD-12 | Repository creation in a fresh install | Mint a provisioning token and enable provisioning for the bundled server by default, so New repository → push → report works without editing JSON. Alternatively, configured targets only. |
| OD-13 | Migration | Copy (not move). Keep the old hostname through `LOREHUB_HOSTNAME`, or delete the registration. |
| OD-14 | Lost systemd knobs | Accept no `MemoryHigh`, no I/O priority class, broader address families (§9.2, §11) |
| OD-15 | Tunnel token | `--token-file` only, never `TUNNEL_TOKEN` |

## 16. Feasibility evidence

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
| V8 | API-only recreate (the upgrade path) | API back in about 1 s; `lore` and `net` not restarted; runner reconnected; new pushes processed |
| V9 | Runner isolation and limits | API state unreadable; memory limit 2 GiB; pids 256; read-only rootfs; admin listener 401 with a wrong token; browser listener 200 (development mode) |
| V10 | `backup.sh` online and `lorehub-restore` in place through a one-off container | backup with 6 jobs (schema 7) checked; `pre-restore-…` made; API restarted, reports served |
| V11 | `lore` stopped, store copied, started | namespace intact; report reads 504 meanwhile; later pushes processed |
| V12 | `net` recreated / killed | joined containers split off; `up -d` heals a recreate; `restart` heals a kill |
| V13 | Unclean stop (WSL distro terminated) | stale `lorehub.lock` and `runner.lock`; restart loops (API exit 1, runner exit 3); manual removal recovered and queued jobs ran |
| V14 | CRLF in the build context | `backup.sh` fails; LF copy works |
| V15 | Hostname inside joined containers | the holder's `lorehub` |
| V16 | Final state | 6 of 6 jobs succeeded, 0 failed, `otherProcessorVersionJobs` 0, publisher registered. Idle memory: API 128 MiB, runner 60 MiB, Lore 113 MiB, issuer 26 MiB, forwarder 8 MiB, `net` 0.5 MiB |

**Verified from source only.** `cloudflared` has `--token-file` / `TUNNEL_TOKEN_FILE`, and its
images are distroless non-root (release notes, `subcommands.go`).

**Assumed, not verified.**
- cgroup v2 limits (`memory.max`), and an OOM kill of a worker inside the runner container
  failing and retrying the attempt.
- `docker stop` during a running job killing the worker tree.
- A clean host reboot stopping containers gracefully.
- `cloudflared` in the namespace against a real Access application.
- A LAN client on another machine reaching QUIC through the published UDP port: only the host
  was tested.
- The Lore healthcheck through `/dev/tcp`.
- Docker's default seccomp equivalence.
- Cosign signatures of the Lore image.
- Load, large assets and performance parity with systemd.
- The migration as a whole.

Probe time was about 35 minutes, including the stale-lock detour. Nothing was deployed and no
real data was used.

## 17. Unresolved risks and limitations

- **No baseline arm64.** amd64 only, until Epic publishes a baseline arm64 Linux build.
- **Holder coupling.** If `net` is recreated or dies, the other containers keep running but are
  unreachable until `up -d` or `restart` (§7.3). Rare (`sleep`), but an outage needs an operator
  to notice it.
- **Stale locks after power loss** still need an operator (OD-8), as on systemd today.
- **Docker trust.** The Docker daemon is root, and `docker` group membership equals root. Image
  supply chain: pin digests, verify the Lore image's cosign signature at release time.
- **Not yet ported:**
  - `lore-snapshot.sh` and `lore-restore-drill.ts` still assume systemd and a host `loreserver`;
  - the upgrade, unlock and setup helpers are new code to review;
  - the entry-point wrapper is new code and must not mask genuine failures.
- **Image size and npm dependencies.** The production image should drop web runtime
  dependencies. `npm ci --ignore-scripts` assumes no dependency needs install scripts (true
  today).
- **Lost systemd knobs:** MemoryHigh, I/O priority, address families (OD-14).
- **Evidence limits.** The probe ran on WSL2 with cgroup v1. Target-host evidence (Ubuntu
  cgroup v2, systemd-managed `docker.service`) is the first acceptance item of stage C1.

## 18. Implementation stages and acceptance criteria

Each stage is a separate PR, reviewed and owner-authorized. Testing follows D028:
- targeted checks;
- one smoke on a clean Ubuntu LTS host (cgroup v2), with no platform matrix;
- the 30-minute stop rule.

No stage changes the semantic diff packages, report contracts, processor version or runner
protocol.

**C1. Image and Compose project (no migration).**
- Deliverables:
  - production `Dockerfile` (pinned digests, server-only dependencies, labels);
  - `.gitattributes` for LF;
  - `compose.yaml` with `net`, `lore`, `issuer`, `api`, `runner` and the profiles `cloudflare`
    and `local`;
  - the entry-point wrapper; healthchecks; `.env.example`; `local-access` forwarder;
  - docs in `docs/operations-compose.md`.
- Acceptance, on a clean Ubuntu host:
  1. `docker compose build` and `up` from the docs, with manual secret setup allowed.
  2. Push-to-report for one Godot and one Unreal fixture (committed or generated, no private
     assets).
  3. Persistence across `down`/`up` and across a host reboot.
  4. The V9 isolation checks.
  5. `memory.max` = 2 GiB in the runner's cgroup, and a worker over the limit fails and retries
     its attempt.
  6. An exit 3 is held, not looped.
  7. `docker inspect` and `docker history` show no secret.
  8. Wrapper unit tests.

**C2. Initialization, credentials and the helper.**
- Deliverables: one-shot `init`; `lorehub setup`, `mint-token`, `admin`, `unlock`.
- Acceptance:
  1. From an empty directory to a report in at most the five documented steps (§10).
  2. Rerunning `setup` changes no secret.
  3. Every file's owner and mode match §8.
  4. `unlock` refuses while services run, and recovers the V13 case.
  5. `cloudflared` with a real Access application (owner-authorized), or explicitly reported as
     not verified.

**C3. Backup, restore, upgrade and rollback.**
- Deliverables:
  - configurable stop/start for `lore-snapshot.sh`;
  - a containerized restore drill;
  - `lorehub backup`, `snapshot-lore`, `restore`, `upgrade` (backup first, processor-label
    check), and rollback docs.
- Acceptance:
  1. A drill restores all three backups into a fresh `LOREHUB_ROOT` and reproduces jobs,
     reports, grants and repositories.
  2. An upgrade between two image builds, one of them with a job store migration, then a rollback
     through the backup.
  3. `upgrade` refuses to cross a processor-version change without the drain procedure.

**C4. Migration from systemd** (needs separate owner authorization for any pilot data).
- Acceptance: a rehearsal on a copy of an installation:
  1. the same server key, repository ids, grants, jobs, reports and enrollments;
  2. existing team tokens accepted;
  3. the Cloudflare origin unchanged;
  4. a verified rollback to the systemd units.

**Optional, later:** GHCR publishing and signing (OD-5); boot-id lock staleness (OD-8).
