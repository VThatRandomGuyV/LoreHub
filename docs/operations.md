# Operating LoreHub on one Ubuntu host

How to run LoreHub for a small private team: service users, systemd containment, resource limits,
authenticated least-privilege Lore access over TLS, backup and restore, and the day-to-day
start, stop, recovery and deployment steps. Roadmap item 4 (operational readiness).

**Not covered yet:** managed human access. People reach the UI through SSH port forwarding
only. Every LoreHub listener binds loopback, and nothing here opens a network port. Cloudflare
Tunnel + Access with per-repository grants is a separate follow-up within item 4. Until it lands,
"protected human access" holds only because nothing is exposed. Read
[Security boundaries](#security-boundaries) before giving anyone access.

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

Example files: [deploy/lorehub.config.example.json](../deploy/lorehub.config.example.json),
[deploy/runner.config.example.json](../deploy/runner.config.example.json), units in
[deploy/systemd/](../deploy/systemd/), and the Lore server additions in
[deploy/lore/local.toml.auth-example](../deploy/lore/local.toml.auth-example).

Two Unix users, each with no login shell:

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
| `lorehub-api.service` | `apps/api/src/main.ts` | 127.0.0.1:4300 (browser/API), 4301 (runner), 4302 (admin) |
| `lorehub-runner.service` | `apps/runner/src/main.ts` | none (calls 4301) |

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

## Deploying a new version

```sh
sudo systemctl stop lorehub-runner lorehub-api
cd /opt/lorehub/app && sudo git fetch origin && sudo git checkout <reviewed commit>
sudo -u <builder> npm ci && npm run web:build      # or copy a dist built elsewhere into apps/web/dist
sudo systemctl start lorehub-api lorehub-runner
```

The API reads the web build only at start. Reports made by an older processor version stay
served; use `lorehub-admin replace <id>` to regenerate specific ones.

## Limits

Host used for the numbers: 8 cores, 11 GiB RAM, single disk. The defaults hold one runner doing
one job at a time beside interactive browsing.

| Limit | Value | Enforced by |
|---|---|---|
| Download per job (PD-10) | 2 GiB (`limits.maxDownloadMiB`) | core, from metadata sizes before each file is read. A file whose two sides don't fit the remainder is `download_limit` ("Not compared: over this report's download budget"), and later files still run while they fit. It bounds what is asked for, not network or disk usage. |
| Files compared per job | 500 | core (`file_limit`) |
| File size compared | 64 MiB per side | core (`size_limit`) |
| Wall clock per attempt | 10 min | runner kills the worker's tree |
| Worker JS heap | 1 GiB | `--max-old-space-size` |
| Runner + workers memory | `MemoryHigh=1536M`, `MemoryMax=2G` | cgroup v2 (`lorehub-runner.service`) |
| Runner CPU | `CPUQuota=400%` (half the cores), `Nice=10`, `CPUWeight=50`, idle-ish I/O priority | cgroup / scheduler |
| API memory | `MemoryHigh=768M`, `MemoryMax=1G` | cgroup (`lorehub-api.service`) |
| Tasks, open files | 256 tasks, 4096 files per unit | systemd |
| Concurrency | 1 runner × 1 job; browser: 8 Lore calls running, 32 queued; report reads: 4 queued | runner loop, `limits`, `reportLimits` |
| Free disk to claim | 2 GiB (`minFreeMiB`) | runner, statfs |
| Stored report | 16 MiB | worker, runner, API |

The memory limits are sized from the pilot: a 253-file job added about 550 MB of worker RSS. The
API's browsing stayed at 4–17 ms during that job. Tune `MemoryMax` from `systemctl status`
(memory peak) after real jobs; when the cgroup hits its limit the kernel kills the worker, and the
attempt fails and is retried.

**Disk is not hard-bounded.** These grow without a quota:
- the browser's identity-keyed clones in `data/`;
- the report store;
- the Lore server's own store.

Watch `df` and the journal. Retention is out of scope (roadmap 7b).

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
# LoreHub's API and runner: read only.
$N $T mint /etc/lore-issuer/issuer-key.pem --issuer http://127.0.0.1:41340 --audience lore \
  --subject lorehub --actions read --days 365 > /etc/lorehub/lore.token
chown lorehub:lorehub /etc/lorehub/lore.token && chmod 0600 /etc/lorehub/lore.token
# (the same for /etc/lorehub-runner/lore.token, owned by lorehub-runner; a separate subject is fine)
# A team member: read and write. Hand it over privately; it is a password.
$N $T mint /etc/lore-issuer/issuer-key.pem --issuer http://127.0.0.1:41340 --audience lore \
  --subject alice --actions read,write --days 90 > alice.token
```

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
- Tokens expire (`--days`). Re-mint and replace the file, then restart the unit.
- To revoke every token at once, replace the issuer key: run `keygen` into a fresh directory,
  swap it in, restart `lore-issuer` and `loreserver`, and re-mint.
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
| Browser → LoreHub | SSH port forwarding (`ssh -N -L 4300:127.0.0.1:4300 <user>@<host>`), encrypted by SSH. LoreHub opens no network listener. Managed ingress is the follow-up. |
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
| Lore repositories | the Lore server's own store; the Lore administrator's backup, outside LoreHub |
| `/etc/lorehub*`, `/etc/lore-issuer` | root's backup. Without the issuer key every token must be re-minted, and without the CA key every certificate re-issued. |
| Browser clones in `data/` | not needed: rebuilt on demand |

**Restore** with [scripts/ops/restore.sh](../scripts/ops/restore.sh) `<backup> [state dir]`, as
`lorehub`, with the API **stopped**. The script:
1. checks the checksums;
2. moves the current files aside (never deletes them);
3. puts the backup in place.

Then start the API. Start-up recovery ends every lease the backup held, and reconciliation
repairs differences between the job store and the report store. A cancellation committed after
the backup was taken is lost (docs/jobs-sqlite.md).

**Restoring somewhere else** (another state directory or another host): the restored report
store still names the original API as its publisher (`reports/.locks/api-publisher.json`, PD-15).
An API with a different data directory or host refuses to start and names that file. Delete the
file only once the original API no longer publishes to that store. An in-place restore keeps the
same registration and needs nothing more.

**Drill.** Restore into a scratch state directory and delete the restored registration (the
original API keeps its own). Then start a second API against it on other loopback ports, with
discovery off, and check that its job list and known reports match the live API. The target
smoke below did exactly this.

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

When repository grants arrive (follow-up), they live in the same SQLite job store and so are
in this backup.

## Security boundaries

What this installation enforces:
- every LoreHub listener on loopback;
- separate OS users for the API and the runner, with the runner unable to read the API's state;
- systemd containment and cgroup limits;
- read-only, token-authenticated Lore access for LoreHub over verified TLS;
- team tokens with only the actions granted;
- tokens never in environments, arguments, logs or reports;
- backups 0600 in a 0700 directory.

What it does **not** do yet:
- **No per-person identity or authorization in LoreHub.** Anyone who can forward port 4300
  sees every configured repository. Give SSH access only to people who may read all of them.
  Cloudflare Access + repository grants is the follow-up.
- **The admin listener (4302) trusts any local process holding the admin token**, which
  `lorehub` alone can read. Root and `lorehub` are trusted.
- **Lore tokens are bearer tokens with no revocation list.** Use short expiries for people.
- **The issuer has no login, MFA or audit.** It is a signing key on the server.
- **`LOREHUB_TEST_FAULT`** (test fault injection) still exists in the API's code. Under systemd
  the environment is clean, so it can't be armed by accident. The API prints a warning at start
  if it is set. Never set it here.
- **No public exposure.** Port 4300 and the admin and runner ports must never be forwarded
  beyond SSH.
