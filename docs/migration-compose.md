# Migrating a systemd installation to Docker Compose

The runbook for moving a LoreHub installation that runs as systemd units
([operations.md](operations.md)) to the Docker Compose distribution
([operations-compose.md](operations-compose.md)) **on the same host**, without losing anything:
repositories and their ids, the Lore server key, jobs, reports, grants, community marks,
creator allowances, discovery enrollments and checkpoints, the runner's registration, and every
existing credential (team tokens, service tokens, the issuer key, the CA and the Lore certificate).
It implements design §14 ([design/docker-compose-distribution.md](design/docker-compose-distribution.md))
with the existing tools (`backup.sh`, `config-backup.sh`, `lore-snapshot.sh`, `./lorehub setup
--restore`, `./lorehub resume`). There is no dedicated migration command.

**Status (stage C4).** Rehearsed end to end on a disposable synthetic systemd installation in an
Ubuntu 24.04 LTS virtual machine (cgroup v2), including a pre-cutover rollback and a reboot after
cutover ([Rehearsal](#rehearsal-c4)). It has **not** been run on real data. Migrating the real
installation needs the owner's approval, and is a separate step. Where this procedure differs from
design §14 is listed under [Differences from design §14](#differences-from-design-14).

The shape of it:

| Phase | What happens | Can go back? |
|---|---|---|
| 1. Fence | every systemd writer stopped, disabled and masked; the source recorded and backed up | yes |
| 2. Copy | the source copied into a **new** root, never changed | yes |
| 3. Validate | the copy starts with nothing that can write: Lore on loopback only, no runner, no discovery, no provisioning, no tunnel; everything compared | yes: [pre-cutover rollback](#pre-cutover-rollback) |
| Cutover | Lore published on the LAN, then runner, discovery, provisioning and tunnel started | no: [forward recovery only](#after-cutover) |

## What is kept, and how

| Kept | How |
|---|---|
| Server key `lores://127.0.0.1:41337` | unchanged: every service shares one network namespace, so LoreHub still reaches Lore at that URL |
| Repositories and their ids | the Lore store copied file for file (compared) |
| Team and service tokens | the issuer key and its public keys copied; the issuer URL `http://127.0.0.1:41340` unchanged |
| TLS | the CA certificate and the Lore server's certificate and key copied; clients keep their CA file |
| Jobs, reports, grants, community marks, creators, enrollments, checkpoints, runner records | the job store and report store, through `backup.sh` on a private copy and `setup --restore` (compared table by table and file by file) |
| The runner's registration | the runner's token file copied; `setup --restore` checks it against the restored record |
| Report store publisher registration | `LOREHUB_HOSTNAME` set to the host's current host name, so the registration matches |
| Cloudflare | the same tunnel token; the dashboard's origin `http://127.0.0.1:4300` and its Host header are unchanged |

Not kept, on purpose: the browser's clones (rebuilt on demand) and the admin token (a new one is
made at the API's first start; the old one stays with the source).

## Before the window

Nothing here stops or changes the running installation.

1. **The host** must meet the supported target: Ubuntu LTS, cgroup v2 (`stat -fc %T /sys/fs/cgroup`
   prints `cgroup2fs`), linux/amd64, **one** rootful Docker Engine with Compose v2 (for example
   Ubuntu's `docker.io`, `docker-compose-v2`, `docker-buildx`), no snap `docker`
   ([operations-compose.md](operations-compose.md)). Also `jq`, `rsync` and `sqlite3`.
2. **The same LoreHub release.** Clone the checkout at the commit the systemd installation runs,
   outside `/srv/lorehub` (for example `/opt/lorehub-compose/src`), and build the image:
   `deploy/container/build.sh` ([Build the image](operations-compose.md#build-the-image)).
   Migrating and upgrading are separate steps: upgrade afterwards with `./lorehub upgrade`.
3. **Write down the source.** Read them from the unit files (`systemctl cat <unit>`), the
   configurations and the Lore server's `local.toml`. The commands below use these variables;
   set them in the root shell you migrate from:

   ```sh
   W=/root/migration                     # private working directory (root, 0700)
   R=/srv/lorehub                        # LOREHUB_ROOT: must not exist yet
   C=/opt/lorehub-compose/src            # the Compose checkout
   UNITS="cloudflared lorehub-runner lorehub-api loreserver lore-issuer"   # the units that exist
   STATE=/var/lib/lorehub                # the API's state directory (dataDir's parent)
   RUNNER_WORK=/var/lib/lorehub-runner/work
   LORE_STORE=/var/lib/loreserver/store  # [immutable_store.local] and [mutable_store.local] path
   LORE_CONF=/opt/loreserver/config      # the Lore server's configuration directory
   LORE_CERTS=/opt/loreserver/certs      # holds server-chain.pem and server-key.pem
   SOURCE="$STATE $LORE_STORE /etc/lorehub /etc/lorehub-runner /etc/lore-issuer $LORE_CONF $LORE_CERTS"
   N="/opt/lorehub/node/bin/node --experimental-strip-types --no-warnings"
   APP=/opt/lorehub/app
   admin_sd() { sudo -u lorehub env LOREHUB_CONFIG=/etc/lorehub/lorehub.config.json $N $APP/apps/cli/src/lorehub-admin.ts "$@"; }
   install -d -m 0700 $W $W/units $W/records
   ```

   Check these assumptions, and stop to adapt the procedure if one doesn't hold:
   - the API's `dataDir` is `/var/lib/lorehub/data` and `reportsDir` is `/var/lib/lorehub/reports`
     (the container paths are the same; the publisher registration records `dataDir`);
   - the Lore store has **one** path for both `immutable_store` and `mutable_store` (two different
     paths need two copies and path settings in `config/lore/local.toml`; not rehearsed);
   - `hostname` is lower-case letters, digits and hyphens (it becomes `LOREHUB_HOSTNAME`);
   - no host user or group has a UID or GID 10001–10006 or 65532 (`getent passwd 10001`, …);
   - free space for two more copies of the Lore store and of `$STATE`.
4. **`.env`** in the checkout, root-owned, mode 0600, with the source's values:

   ```sh
   LOREHUB_ROOT=/srv/lorehub
   LOREHUB_IMAGE=lorehub:local              # the tag build.sh made
   LOREHUB_HOSTNAME=<the output of hostname>
   LORE_BIND=127.0.0.1                      # until cutover: nobody else can reach Lore
   AUTH_MODE=cloudflare-access              # auth.mode of /etc/lorehub/lorehub.config.json
   CF_TEAM_DOMAIN=<auth.teamDomain>
   CF_AUDIENCE=<auth.audience>
   PUBLIC_ORIGIN=<auth.publicOrigin>
   LORE_HOSTS=<the LAN names and addresses in the Lore certificate>
   LOREHUB_RUNNER_NAME=<the name in lorehub-admin runner list>
   COMPOSE_PROFILES=cloudflare              # if the source runs cloudflared
   CLOUDFLARE_TUNNEL_TOKEN_FILE=/root/lorehub-tunnel.token
   ```

   The tunnel token: copy it from the Cloudflare dashboard (or from the `--token` argument in
   `systemctl cat cloudflared`) into that file, root-owned, mode 0600.
5. **Record the running installation** (reads only), for the comparisons in phase 3:

   ```sh
   record() { # directory admin-function
     d=$1; a=$2; mkdir -p $d
     $a status > $d/status.json; $a jobs --limit 100 > $d/jobs.json
     $a access list > $d/access.json; $a access creators list > $d/creators.json
     $a discovery list > $d/discovery.json; $a runner list > $d/runners.json
     $a provisioning list > $d/provisioning.json
   }
   record $W/records/source admin_sd
   curl -s -i -H 'Host: 127.0.0.1:4300' http://127.0.0.1:4300/api/me > $W/records/source/origin.txt
   ```

   With one team member's existing token (one kept in `/root/lore-tokens/`, or ask for it), list
   the repositories as they would, and keep the output:
   `LORE_ACCESS_TOKEN=$(cat <token>) SSL_CERT_FILE=/etc/lorehub/lore-ca.pem lore repository list
   lores://127.0.0.1:41337`. For branch heads, `lore history` in a fresh clone of each repository.
6. **Announce the window.** People can't push or use LoreHub from phase 1 until the cutover.

## Phase 1: fence every writer

```sh
date -u   # the window starts: note the time
```

1. Optionally, let running jobs finish: wait until `admin_sd status` shows `running` and
   `publishing` 0. A job stopped mid-run is retried after its lease on the new installation.
2. Stop the writers, outermost first:

   ```sh
   systemctl stop cloudflared                    # people's writes through LoreHub end
   systemctl stop lorehub-runner lorehub-api
   systemctl stop loreserver lore-issuer         # pushes end
   ```

3. Disable them, and mask them so that nothing starts them again. `systemctl mask` refuses a unit
   whose file is in `/etc/systemd/system` (where operations.md installs them), and a runtime mask
   doesn't override it, so move each unit file aside first:

   ```sh
   for u in $UNITS; do
     systemctl disable --quiet $u
     f=/etc/systemd/system/$u.service
     if [ -f $f ] && [ ! -L $f ]; then mv $f $W/units/; fi
   done
   systemctl daemon-reload
   for u in $UNITS; do systemctl mask --quiet $u; done   # "does not exist, proceeding anyway" is expected
   sha256sum $W/units/* > $W/units.sha256
   ```

4. Check the fence. Every line must hold:

   ```sh
   for u in $UNITS; do echo "$u $(systemctl is-active $u) $(systemctl is-enabled $u)"; done   # inactive masked
   ls $STATE/data/lorehub.lock $RUNNER_WORK/runner.lock     # both absent; else operations.md, Recovery
   pgrep -a -u lorehub,lorehub-runner                       # nothing (and nothing as the Lore server's user)
   for d in $STATE /var/lib/lorehub-runner $LORE_STORE; do
     find /proc/[0-9]*/fd /proc/[0-9]*/cwd -maxdepth 1 \( -lname "$d" -o -lname "$d/*" \) 2>/dev/null
   done                                                     # nothing: no process has a file open below the source
   ```

5. Record the source, content and metadata, to prove later that it never changed:

   ```sh
   find $SOURCE -xdev -type f -print0 | sort -z | xargs -0 sha256sum > $W/source.sha256
   find $SOURCE -xdev -printf '%y %U:%G %m %s %T@ %p\n' | sort -k7 > $W/source.stat
   ```

6. Back up the source. None of these opens it for writing:

   ```sh
   $APP/scripts/ops/config-backup.sh $W/backups /etc/lorehub /etc/lorehub-runner /etc/lore-issuer $LORE_CONF $LORE_CERTS $W/units
   install -d -m 0700 $W/backups/lore
   LORE_STOP=true LORE_START=true $APP/scripts/ops/lore-snapshot.sh $LORE_STORE $W/backups/lore 7   # the server is already stopped
   ```

   The job store and report store are backed up from a copy in phase 2.

## Phase 2: copy into a new root

The source is only read. As root, with `.env` in place:

1. The directories, as in [Manual setup](operations-compose.md#manual-setup-the-raw-commands):

   ```sh
   install -d -m 0755 $R $R/config $R/config/lore $R/data $R/hold
   install -d -m 0750 -o 0 -g 10001 $R/config/api
   install -d -m 0750 -o 0 -g 10002 $R/config/runner
   install -d -m 0700 $R/secrets $R/secrets/issuer $R/secrets/people $R/control
   install -d -m 0700 -o 10004 -g 10004 $R/secrets/lore-tls $R/data/lore
   install -d -m 0700 -o 10001 -g 10001 $R/secrets/api $R/data/lorehub $R/backup
   install -d -m 0700 -o 10002 -g 10002 $R/secrets/runner $R/data/runner
   ```

2. The Lore store, owned by the `lore` container's user **on the copy only**, then compared:

   ```sh
   rsync -aHAX --numeric-ids $LORE_STORE/ $R/data/lore/
   chown -R 10004:10004 $R/data/lore; chmod 0700 $R/data/lore
   diff <(cd $LORE_STORE && find . -type f -print0 | sort -z | xargs -0 sha256sum) \
        <(cd $R/data/lore && find . -type f -print0 | sort -z | xargs -0 sha256sum) && echo same
   ```

3. Keys, certificates and tokens, unchanged:

   ```sh
   install -m 0644 -o 0 -g 0 /etc/lorehub/lore-ca.pem $R/config/lore-ca.pem
   install -m 0600 -o 10004 -g 10004 $LORE_CERTS/server-chain.pem $LORE_CERTS/server-key.pem $R/secrets/lore-tls/
   install -m 0600 -o 0 -g 0 /etc/lore-issuer/issuer-key.pem $R/secrets/issuer/
   cp -r /etc/lore-issuer/public $R/secrets/issuer/public && chown -R 0:0 $R/secrets/issuer/public
   find $R/secrets/issuer/public -type d -exec chmod 0755 {} +; find $R/secrets/issuer/public -type f -exec chmod 0644 {} +
   install -m 0600 -o 10001 -g 10001 /etc/lorehub/lore.token $R/secrets/api/
   [ ! -f /etc/lorehub/lore-provisioner.token ] || install -m 0600 -o 10001 -g 10001 /etc/lorehub/lore-provisioner.token $R/secrets/api/
   install -m 0600 -o 10002 -g 10002 /etc/lorehub-runner/runner.token /etc/lorehub-runner/lore.token $R/secrets/runner/
   ```

   Team tokens not handed over yet can go to `$R/secrets/people/` (root, 0600). If the CA key is
   on this host, put it at `$R/secrets/ca/ca.key` (0600) with `ca.pem`; otherwise leave it offline.

4. The configurations: the same values, with the containers' paths:

   ```sh
   jq '.loreAccessTokenFile = "/run/secrets/lorehub/lore.token"
       | if .provisioning then .provisioning.servers[].loreAccessTokenFile = "/run/secrets/lorehub/lore-provisioner.token" else . end' \
     /etc/lorehub/lorehub.config.json > $W/lorehub.config.json
   install -m 0640 -o 0 -g 10001 $W/lorehub.config.json $R/config/api/lorehub.config.json
   jq '.tokenFile = "/run/secrets/runner/runner.token" | .loreAccessTokenFile = "/run/secrets/runner/lore.token"
       | .workRoot = "/var/lib/lorehub-runner/work"' /etc/lorehub-runner/runner.config.json > $W/runner.config.json
   install -m 0640 -o 0 -g 10002 $W/runner.config.json $R/config/runner/runner.config.json
   install -m 0644 -o 0 -g 0 $C/deploy/container/config/local.toml $R/config/lore/local.toml
   ```

   Then compare. The API configuration must differ only in its token paths, and the Lore
   `[server.auth…]` settings must be identical:

   ```sh
   diff <(jq -S 'del(.loreAccessTokenFile, .provisioning.servers[]?.loreAccessTokenFile)' /etc/lorehub/lorehub.config.json) \
        <(jq -S 'del(.loreAccessTokenFile, .provisioning.servers[]?.loreAccessTokenFile)' $R/config/api/lorehub.config.json)
   diff <(sed -n '/^\[server.auth\]/,$p' $LORE_CONF/local.toml | grep -v '^#' | grep -v '^$') \
        <(sed -n '/^\[server.auth\]/,$p' $R/config/lore/local.toml | grep -v '^#' | grep -v '^$')
   ```

   Any other setting in the source's `local.toml` besides the store paths and certificate paths
   (which the Compose image sets itself) must be added to `$R/config/lore/local.toml` by hand.
5. The job store and report store: a private copy of the state directory, backed up with the
   unchanged `backup.sh`. The source's `jobs.db` is never opened:

   ```sh
   rsync -aHAX --numeric-ids $STATE/ $W/state-copy/
   NODE=/opt/lorehub/node/bin/node $APP/scripts/ops/backup.sh $W/stores $W/state-copy
   ```

## Phase 3: validate, before cutover

1. Start the copy with nothing that can write:

   ```sh
   cd $C && ./lorehub setup --restore $W/stores/lorehub-<time>
   ```

   `setup --restore` ([Restore onto a new host](operations-compose.md#restore-onto-a-new-host))
   checks the imported tree against the host layout and keeps every key, token, certificate and
   configuration as found; restores the stores with their checks; replaces the API configuration
   by a copy without `discovery` and `provisioning` (the original is kept as
   `lorehub.config.json.pre-restore`); starts `net`, `issuer`, `lore` (on `LORE_BIND=127.0.0.1`)
   and `api`; checks that the runner's token matches the restored runner record; holds the runner;
   and ends with the operation guard `restore` in `reconciling`. Neither the runner nor the tunnel
   starts. Under that guard, `unlock`, `restore`, `upgrade` and the other commands refuse, and only
   `./lorehub admin` runs. If it refuses before its step 9, nothing was changed: fix what it names
   and run it again. A failure after that continues with `./lorehub setup --resume`.
2. Compare. These are reads only: no push, no repository creation, no grant.

   ```sh
   admin_c() { (cd $C && ./lorehub admin "$@" </dev/null); }
   record $W/records/target admin_c
   for f in jobs access creators discovery runners provisioning status; do
     cmp -s $W/records/source/$f.json $W/records/target/$f.json && echo "same: $f" || { echo "DIFFERS: $f"; diff $W/records/source/$f.json $W/records/target/$f.json; }
   done
   tables() { sqlite3 -readonly "$1" "select name from sqlite_master where type='table' order by name"; }
   dump() { for t in $(tables "$1"); do printf '%s %s %s\n' "$t" "$(sqlite3 -readonly "$1" "select count(*) from \"$t\"")" \
     "$(sqlite3 -readonly "$1" "select * from \"$t\" order by rowid" | sha256sum | cut -c1-16)"; done; }
   diff <(dump $W/state-copy/data/jobs.db) <(dump $R/data/lorehub/data/jobs.db) && echo "same: job store, every table, row for row"
   diff <(cd $STATE/reports && find . -type f -print0 | sort -z | xargs -0 sha256sum) \
        <(cd $R/data/lorehub/reports && find . -type f -print0 | sort -z | xargs -0 sha256sum) && echo "same: report store"
   ss -Hltnu | grep 41337      # 127.0.0.1 only
   ```

   And with the same team token as before, against the copy:
   `LORE_ACCESS_TOKEN=$(cat <token>) SSL_CERT_FILE=$R/config/lore-ca.pem lore repository list
   lores://127.0.0.1:41337`: the same repositories and ids (order may differ), and the same
   branch heads.

   **Expected differences**, and nothing else:

   | Where | Difference | Why |
   |---|---|---|
   | `creators` | `provisioningEnabled` false | provisioning is off until cutover |
   | `status` | discovery and provisioning sections, runner connection counters, `lastReconciliation` | discovery is off, no runner is connected, the API started anew |
   | job store | none in the rehearsal; if a job was running at the fence, its rows may differ | start-up recovery ends its lease (not rehearsed) |

3. Decide. **Any other difference: the [pre-cutover rollback](#pre-cutover-rollback).**
   Otherwise, the cutover.

## Pre-cutover rollback

Possible at any time before the cutover. The source was fenced, so it was never written:
nothing is lost.

```sh
cd $C && docker compose -p lorehub -f compose.yaml --project-directory . down
find $SOURCE -xdev -type f -print0 | sort -z | xargs -0 sha256sum | cmp - $W/source.sha256 && echo "source content unchanged"
find $SOURCE -xdev -printf '%y %U:%G %m %s %T@ %p\n' | sort -k7 | cmp - $W/source.stat && echo "source metadata unchanged"
for u in $UNITS; do systemctl unmask --quiet $u; done
mv $W/units/*.service /etc/systemd/system/
(cd /etc/systemd/system && sed "s#$W/units/##" $W/units.sha256 | sha256sum -c --quiet) && echo "unit files unchanged"
systemctl daemon-reload && systemctl enable --quiet $UNITS
systemctl start lore-issuer loreserver lorehub-api      # wait until the API answers, then:
systemctl start lorehub-runner cloudflared
```

Then compare `record $W/records/after-rollback admin_sd` with `$W/records/source`. Keep `$R` for
diagnosis, or delete it (`rm -rf $R`: it holds copies of every key). Delete `$W/state-copy` and
`$W/stores` too, or keep them root-only. A new attempt starts again at phase 1 with a new root.

## Cutover

The cutover is the first moment someone else can write to the new installation. Record it:

```sh
printf '%s %s - migrate cutover: Lore published on the LAN\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(id -un)" >> $R/control/maintenance.log
```

1. Publish Lore on the LAN. `LORE_BIND` is a port of `net`, so `net` and the services in its
   namespace are recreated (a plain Compose command; the helper refuses to recreate containers):

   ```sh
   cd $C && sed -i 's/^LORE_BIND=.*/LORE_BIND=0.0.0.0/' .env
   docker compose -p lorehub -f compose.yaml --project-directory . up -d net issuer lore api
   ```

   Wait until `docker compose -p lorehub ps` shows `api` healthy.
2. `./lorehub resume`. It fences again, puts the configuration back (with discovery and
   provisioning), starts `api`, then `runner` (and checks that it claims), aligns the ingress
   containers to the image, starts the tunnel (`cloudflared` through `ingress-check`), checks every
   image ID, and releases the guard. `maintenance.log` records `restore resumed` and
   `restore completed`. If it fails, the installation is held: fix the cause and run
   `./lorehub resume` again ([Restore](operations-compose.md#restore)).

## After cutover

1. Check: `docker compose -p lorehub ps` (everything healthy), `./lorehub admin status`, LoreHub
   through its public origin (sign in through Access), and a team member's `lore repository list`
   on the LAN address. A push-to-report smoke writes, so push only to a scratch repository the
   owner agrees to.
2. Take the three backups of the new installation at once: `./lorehub backup`,
   `./lorehub backup --config` and `./lorehub snapshot-lore` ([Backups](operations-compose.md#backups)),
   and set up their timers. Remove the systemd installation's backup timers (they would fail on
   masked units).
3. **Forward recovery only.** From the cutover on, the Compose installation is authoritative.
   A problem is fixed there, with its own procedures and backups. Returning to systemd would lose
   everything written since the cutover; it needs a separately approved reverse migration with
   its own fence, copy and validation. **Never** unmask the old units and start them on the stale
   source.
4. **Keep the source** (its directories, keys and masked units, and `$W/units`) unchanged until
   the owner confirms the migration, for example after a [restore drill](operations-compose.md#restore-drill)
   of the new installation's backups. Removing it is a separate, explicit step. `$W` holds copies
   of every key: root-only, deleted when no longer needed.

## Differences from design §14

For the owner's and reviewer's decision; none weakens a fence or a check of the design.

1. **Masking.** Design step 5 masks the units. `systemctl mask` refuses a unit file in
   `/etc/systemd/system`, and a runtime mask under `/run` doesn't override it (observed on systemd
   255: the unit still started). The unit files are moved into `$W/units` first, then masked; the
   rollback moves them back, checked unchanged.
2. **No `migrate` command or guard.** `setup --restore` already gives the validation window the
   design asks for: the operation guard (`restore`, `reconciling`) refuses `unlock`, `restore` and
   `upgrade`; the runner is held; discovery and provisioning are off; no ingress runs. Lore stays
   on loopback through `LORE_BIND=127.0.0.1`.
3. **The stores go through `backup.sh` and `lorehub-restore`** rather than a copy of
   `/var/lib/lorehub` into `data/lorehub`. The backup is taken from a private copy, so the source's
   `jobs.db` is never opened, and the restore's checks (checksums, integrity, schema, member
   names) apply. The browser's clones aren't carried (rebuilt on demand), and the admin token is
   made anew.
4. **No separate drain step.** Design step 1 (pause discovery, drain or cancel) relied on the
   drain that C3 removed. Waiting for running jobs is optional; a job stopped mid-run is retried
   after its lease (operations.md, Stopping).
5. **Cutover order.** Lore is published first (`net`, `issuer`, `lore` and `api` recreated with
   the new `LORE_BIND`, a plain Compose command inside the restore guard), then `./lorehub resume`
   starts the runner, discovery, provisioning and the tunnel. The cutover time is an operator's
   line in `maintenance.log`, followed by the helper's own `resume` entries.
6. **Lore configuration.** `config/lore/local.toml` comes from the Compose example; the
   `[server.auth…]` settings are compared with the source's, and any other source setting is
   carried by hand.
7. **Host name.** `LOREHUB_HOSTNAME` is the host's name (OD-13's first option), so the report
   store's publisher registration is kept rather than deleted.

## Rehearsal (C4)

A disposable synthetic systemd installation, built for the rehearsal by following operations.md
(Lore 0.15.0 from Epic's pinned image with TLS and JWT, the issuer, the API in
`cloudflare-access` mode with `provisioning`, the runner as profile B, a `cloudflared` stand-in
unit with a synthetic token), on an Ubuntu 24.04.5 LTS virtual machine (kernel 6.8.0-147, cgroup
v2, KVM), Docker Engine 29.1.3, Compose 2.40.3, LoreHub at `a2c5fe8`. Synthetic data only: two
repositories created with a team token (`c4-godot`, `c4-unreal`), Godot fixtures and the owner's
synthetic Blueprint pushed to reports, two enrollments, an owner and a read grant by subject, a
community mark, a creator allowance, `runner-1`, team tokens `alice` (read, write) and `bob` (read).

| Check | Result |
|---|---|
| Fence | five units inactive and masked; no lock, no process, no open file below the source |
| Copy | Lore store 337 files equal; stores backup schema 7, 4 jobs; configurations differ only in token paths; Lore auth settings equal |
| `setup --restore` | first refused, nothing changed: `rsync` had carried the source store's 0755 onto `data/lore` (the chmod above). Then reconciliation reached; runner token kept against the restored `runner-1` record |
| Validation | job store 14 tables row for row equal; report store 5 files equal (publisher registration included); jobs, every job's detail, grants, enrollments (same server key `4889c7f7c161da39`), runners, provisioning equal; both team tokens list the same repository ids and branch heads; Lore on 127.0.0.1 only; only the expected differences above |
| Pre-cutover rollback (first attempt) | source 462 files with identical content and 1,079 paths with identical owner, mode, size and time; unit files unchanged; every reading equal to before; a push to the source then made its report |
| Cutover (second attempt) | fence 10:08:32Z to cutover 10:09:23Z; `resume` completed 10:09:57Z: about 1.5 minutes of downtime for this small store, plus the operator's own time |
| After cutover | team token over the LAN address; a Godot and an Unreal push each made a `diffed` report through discovery and the runner |
| Cloudflare origin | `ingress-check` passed; from `cloudflared`'s namespace, `http://127.0.0.1:4300` with Host `127.0.0.1:4300` reached the API through relay and gate: the same 401 answer as the systemd origin. No tunnel was run (no credentials); `edge`, relay and gate were removed afterwards |
| Reboot | real guest reboot (new boot id): every service started by Docker, healthy and running, not held; no guard; the source units still masked; the same cgroup v2 limits (api 1 GiB, runner 2 GiB and 4 CPUs); a Godot and an Unreal push each made a report afterwards |
| Backups after cutover | `backup`, `backup --config` and `snapshot-lore` succeeded |

Not rehearsed: a real Cloudflare tunnel (`cloudflared` and the token installation), a Lore store
with separate immutable and mutable paths, a source whose state paths differ from operations.md,
a job running at the fence, a migration to another host, and the real installation.
