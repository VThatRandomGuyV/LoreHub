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
| 1. Fence | schedules suspended, jobs quiet, every systemd writer stopped, disabled and masked; the baseline taken; the source recorded and backed up | yes: [pre-cutover rollback](#pre-cutover-rollback) |
| 2. Copy | the source copied into a **new** root, never changed | yes: pre-cutover rollback |
| 3. Validate | the copy starts with nothing that can write: Lore on loopback only, no runner, no discovery, no provisioning, no tunnel; everything compared | yes: [pre-cutover rollback](#pre-cutover-rollback) |
| Cutover | a durable marker written, Lore published on the LAN, then runner, discovery, provisioning and tunnel started | no: [forward recovery only](#after-cutover) |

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

## Rules for the whole migration

- **One operator, one shell.** Everything runs as root from a single shell on the host, inside
  `tmux` or `screen` so a dropped connection doesn't end it. That shell holds the migration lock
  (below); every block checks it and refuses to run from any other shell. Nobody else runs
  `./lorehub`, `lorehub-admin`, `lore`, Docker or systemd commands on this host until the
  migration has ended.
- **Blocks fail closed.** Each block runs in `bash -euo pipefail` and begins with the shared
  settings and the lock check. A failed command, a failed comparison or an empty result ends the
  block, with `STOP: …` where the block checks for it, before the next step. A block that passes
  writes the file the next phase requires (`fence.passed`, `copy.passed`, `validation.passed`).
  An empty result counts as "nothing found" only when the inspection itself succeeded: a Docker,
  socket, process, crontab or open-file query that fails is a STOP, never an empty answer.
  **A block that ends without its closing line in capitals is a STOP.** STOP means: run nothing
  further, start no systemd unit, leave the source fenced as it is, and ask the owner.
- **No writes to the copy before cutover.** The operation guard of phase 3 refuses the helper's
  other commands, but it does **not** make LoreHub read-only: the API's admin listener still
  accepts changes, and Lore on loopback still accepts pushes. Until the cutover, run only the
  reads this runbook lists: no `./lorehub admin` command that changes anything, no push,
  repository creation or grant, no other container or script against `$R`.
- **The cutover is one-way.** Before it, the [pre-cutover rollback](#pre-cutover-rollback)
  restores systemd exactly as it was; once the cutover block has written its marker, only forward
  recovery remains.

## Before the window

Nothing here stops or changes the running installation.

1. **The host** must meet the supported target: Ubuntu LTS, cgroup v2, linux/amd64, **one**
   rootful Docker Engine with Compose v2 or v5 (for example Ubuntu's `docker.io`, `docker-compose-v2`,
   `docker-buildx`), no snap `docker` ([operations-compose.md](operations-compose.md)). Also
   `jq`, `rsync`, `sqlite3`, `flock`, `tmux` and the `lore` command-line client.
2. **The same LoreHub release.** Clone the checkout at the commit the systemd installation runs
   (for example to `/opt/lorehub-compose/src`) and build the image: `deploy/container/build.sh`
   ([Build the image](operations-compose.md#build-the-image)). Migrating and upgrading are
   separate steps: upgrade afterwards with `./lorehub upgrade`.
3. **Inventory every writer of the source.** The five units are not the only ones:

   ```sh
   systemctl list-units --all --no-legend --plain | grep -Ei 'lore|backup|snapshot|cloudflared'
   systemctl list-timers --all --no-legend
   grep -lE 'lore|backup\.sh|config-backup' /etc/crontab /etc/cron.d/* /etc/cron.hourly/* \
     /etc/cron.daily/* /etc/cron.weekly/* /etc/cron.monthly/* /var/spool/cron/crontabs/* 2>/dev/null
   pgrep -af 'loreserver|lorehub|lore-|cloudflared|backup\.sh|restore\.sh|snapshot'
   ```

   Write down:
   - every timer, and the service it starts, that runs `backup.sh`, `lore-snapshot.sh`,
     `config-backup.sh`, a restore drill or anything else that touches the source (`SCHED`
     below);
   - every file in `/etc/cron.d` or `/etc/cron.<period>` that does (`CRON_FILES`). A line in
     `/etc/crontab` itself: move it, unchanged, into its own file in `/etc/cron.d` before the
     window, and list that file;
   - every user whose crontab does (`CRONTAB_USERS`);
   - every process that isn't one of the five units. A Lore server, API or runner started by hand
     must become a unit or be stopped for good before the window: the fence stops on any such
     process.
4. **The settings file**, in a new working directory. Read the values from the unit files
   (`systemctl cat <unit>`), the configurations and the Lore server's `local.toml`:

   ```sh
   [ ! -e /root/migration ] && install -d -m 0700 /root/migration
   cat > /root/migration/env.sh <<'EOF'
   W=/root/migration                     # this directory (every block reads it from here)
   R=/srv/lorehub                        # LOREHUB_ROOT: must not exist yet
   C=/opt/lorehub-compose/src            # the Compose checkout
   UNITS="cloudflared.service lorehub-runner.service lorehub-api.service loreserver.service lore-issuer.service"
   SCHED=""                              # from the inventory, e.g. "lore-snapshot.timer lore-snapshot.service"
   CRON_FILES=""                         # e.g. "/etc/cron.d/lorehub-backup"
   CRONTAB_USERS=""                      # e.g. "lorehub"
   STATE=/var/lib/lorehub                # the API's state directory (dataDir's parent)
   RUNNER_WORK=/var/lib/lorehub-runner/work
   LORE_STORE=/var/lib/loreserver/store  # [immutable_store.local] and [mutable_store.local] path
   LORE_CONF=/opt/loreserver/config      # the Lore server's configuration directory
   LORE_CERTS=/opt/loreserver/certs      # holds server-chain.pem and server-key.pem
   TEAM_TOKEN=/root/lore-tokens/alice.token   # one team member's existing token (read access)
   SOURCE="$STATE $LORE_STORE /etc/lorehub /etc/lorehub-runner /etc/lore-issuer $LORE_CONF $LORE_CERTS"
   N="/opt/lorehub/node/bin/node --experimental-strip-types --no-warnings"
   APP=/opt/lorehub/app
   WRITERS='loreserver|apps/api/src/main|apps/runner/src/main|lore-issuer|lore-token|lorehub-(admin|jobs|lore|restore)|lore-restore-drill|snapshot-copy|lore-snapshot|config-backup|backup\.sh|restore\.sh|cloudflared'
   PORTS=':(41337|41339|41340|4300|4301|4302)$'
   shopt -s inherit_errexit              # a failure inside $(…) fails the assignment too
   stop_here() { echo "STOP: $*" >&2; exit 1; }
   scan() { "$@" || [ $? = 1 ]; }        # grep, pgrep: exit 1 = nothing found; any other failure stays one
   listening() { s=$(ss -Hltnu) || stop_here "cannot list listening sockets"
     printf '%s\n' "$s" | awk '{print $5}' | scan grep -E "$1"; }
   docker_ok() { d=$(docker info -f '{{.ID}} {{.DockerRootDir}}') && [ -n "$d" ] || stop_here "cannot reach the Docker daemon"
     [ "$d" = "$(cat $W/docker.daemon)" ] || stop_here "the Docker CLI reaches [$d], not the daemon the preflight recorded"; }
   open_below() { # processes with a file or working directory below $1 (a process that ends meanwhile is no error)
     o=$(find /proc/[0-9]*/fd /proc/[0-9]*/cwd -maxdepth 1 \( -lname "$1" -o -lname "$1/*" \) 2>$W/find.err) || {
       u=$(scan grep -v 'No such file or directory' $W/find.err); [ -z "$u" ] || stop_here "cannot inspect open files: $u"; }
     printf '%s' "$o"; }
   locked() { flock -n 8 2>/dev/null || stop_here "run this from the migration's shell (it holds $W/operator.lock)"; }
   admin_sd() { sudo -u lorehub env LOREHUB_CONFIG=/etc/lorehub/lorehub.config.json $N $APP/apps/cli/src/lorehub-admin.ts "$@"; }
   admin_c() { (cd $C && ./lorehub admin "$@" </dev/null); }
   jobs_active() { jq -e '[.jobs.queued, .jobs.running, .jobs.publishing] | if map(type) == ["number","number","number"] then add else null end'; }
   lore_list() { LORE_ACCESS_TOKEN=$(cat $TEAM_TOKEN) SSL_CERT_FILE=$1 lore repository list lores://127.0.0.1:41337 | sort; }
   tree_sums() { (cd "$1" && find . -xdev -type f -print0 | sort -z | xargs -0 -r sha256sum); }
   src_sums() { find $SOURCE -xdev -type f -print0 | sort -z | xargs -0 -r sha256sum; }
   src_stat() { find $SOURCE -xdev -printf '%y %U:%G %m %s %T@ %p\n' | sort -k7; }
   saved_sums() { (cd $W && find units cron -type f -print0 | sort -z | xargs -0 -r sha256sum); }
   unit_states() { for u in $SCHED $UNITS; do   # is-enabled and is-active exit non-zero for a valid "disabled" or "inactive"
     e=$(systemctl is-enabled $u 2>/dev/null) || true; a=$(systemctl is-active $u 2>/dev/null) || true
     [ -n "$e" ] && [ -n "$a" ] || stop_here "cannot read the state of $u"
     printf '%s %s %s\n' $u "$e" "$a"; done; }
   overlap() { case "$1/" in "$2/"*) return 0;; esac; case "$2/" in "$1/"*) return 0;; esac; return 1; }
   project_ids() { docker ps -aq --filter label=com.docker.compose.project=lorehub; }
   reconciling() { grep -qx operation=restore $R/control/operation && grep -qx state=reconciling $R/control/operation \
     && grep -qx phase=reconciling $R/control/operation; }
   dump() { # every table of a job store: name, row count, hash of its rows
     tables=$(sqlite3 -readonly "$1" "select name from sqlite_master where type='table' order by name")
     [ -n "$tables" ] || stop_here "no tables in $1"
     for t in $tables; do
       c=$(sqlite3 -readonly "$1" "select count(*) from \"$t\"")
       h=$(sqlite3 -readonly "$1" "select * from \"$t\" order by rowid" | sha256sum)
       printf '%s %s %s\n' "$t" "$c" "${h%% *}"
     done
   }
   EOF
   ```

5. **The migration shell.** Open it (for example `tmux new -s migration`, then `sudo -i`) and take
   the lock. It stays held for the life of this shell:

   ```sh
   exec 8>>/root/migration/operator.lock && flock -n 8 && echo "lock held"
   ```

6. **Preflight**, reads only; it records the Docker daemon it reached in `$W/docker.daemon`, and
   every later Docker check requires that same daemon. It must print `PREFLIGHT PASSED`:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   for p in $W $R $C $SOURCE; do [ "$p" = "$(realpath -m "$p")" ] || stop_here "$p is not an absolute path without links"; done
   [ ! -e $R ] || stop_here "$R exists: the copy goes into a new root"
   [ ! -e $W/units.state ] || stop_here "$W was used before: use a new working directory"
   [ "$(stat -c '%U %a' $C/.env)" = "root 600" ] || stop_here "$C/.env must be root's, mode 0600"
   for a in $W $R $C; do for b in $W $R $C $SOURCE /etc/systemd/system; do
     [ "$a" = "$b" ] || ! overlap $a $b || stop_here "$a and $b overlap: the paths must be disjoint"; done; done
   d=$(docker info -f '{{.ID}} {{.DockerRootDir}}') && [ -n "$d" ] || stop_here "cannot reach the Docker daemon"
   [ ! -f $W/docker.daemon ] || [ "$d" = "$(cat $W/docker.daemon)" ] || stop_here "another Docker daemon than at the last preflight"
   printf '%s\n' "$d" > $W/docker.daemon
   ids=$(project_ids) || stop_here "cannot list the Docker containers"
   [ -z "$ids" ] || stop_here "a Compose project named lorehub already has containers"
   grep -qx "LOREHUB_ROOT=$R" $C/.env && grep -qx 'LORE_BIND=127.0.0.1' $C/.env || stop_here "$C/.env: LOREHUB_ROOT or LORE_BIND"
   [ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] || stop_here "not cgroup v2"
   ! snap list docker >/dev/null 2>&1 || stop_here "snap docker is installed: one Docker daemon only"
   for i in 10001 10002 10003 10004 10005 10006 65532; do for db in passwd group; do
     r=0; getent $db $i >/dev/null || r=$?; [ $r = 2 ] || stop_here "$db $i is in use, or getent failed ($r)"; done; done
   hostname | grep -Eqx '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?' || stop_here "the host name can't be LOREHUB_HOSTNAME"
   [ "$(jq -r .dataDir /etc/lorehub/lorehub.config.json)" = $STATE/data ] || stop_here "dataDir is not $STATE/data"
   [ "$(jq -r .reportsDir /etc/lorehub/lorehub.config.json)" = $STATE/reports ] || stop_here "reportsDir is not $STATE/reports"
   [ "$(grep -c "^path = \"$LORE_STORE\"" $LORE_CONF/local.toml)" = 2 ] || stop_here "the Lore store paths are not both $LORE_STORE"
   for u in $UNITS $SCHED; do systemctl cat $u >/dev/null 2>&1 || stop_here "no unit $u"; done
   for f in $CRON_FILES; do [ -f $f ] || stop_here "no cron file $f"; done
   for u in $CRONTAB_USERS; do crontab -l -u $u >/dev/null || stop_here "$u has no crontab"; done
   [ -s $TEAM_TOKEN ] || stop_here "no team token at $TEAM_TOKEN"
   need=$(du -sk --total $STATE $LORE_STORE | tail -1 | cut -f1)
   free=$(df -Pk $(dirname $R) | tail -1 | awk '{print $4}')
   [ "$free" -gt $((need * 3)) ] || stop_here "less than three times the source's size is free"
   echo "PREFLIGHT PASSED"
   EOF
   ```

   A source that doesn't fit these assumptions (another
   `dataDir`, two Lore store paths, another host name) needs the procedure adapted with the owner
   first: those cases were not rehearsed.
7. **`.env`** in the checkout (create it before the preflight), root-owned, mode 0600, with the
   source's values:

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
8. **Announce the window.** From phase 1 until the cutover nobody pushes, creates repositories,
   uses LoreHub or administers the host.

## Phase 1: fence every writer

Run each block in the migration shell, in order. From the first block on, the
[pre-cutover rollback](#pre-cutover-rollback) is how to go back.

1. **Record the original state, and suspend the schedules.** The state file is what the rollback
   restores. Timers stop; a run already in progress finishes, it is never killed:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   [ ! -e $W/units.state ] || stop_here "$W/units.state exists: phase 1 already began"
   unit_states > $W/units.state
   install -d -m 0700 $W/units $W/cron $W/records $W/records/source
   for u in $SCHED; do case $u in *.timer) systemctl stop $u ;; esac; done
   for f in $CRON_FILES; do mv $f $W/cron/; done
   for u in $CRONTAB_USERS; do crontab -l -u $u > $W/cron/$u.crontab; done
   saved_sums > $W/saved.sha256
   date -u +"%FT%TZ schedules suspended" >> $W/timeline
   echo "SCHEDULES SUSPENDED"
   EOF
   ```

   Then remove the source's lines from the crontab of each user in `CRONTAB_USERS`
   (`crontab -e -u <user>`), keeping at least a comment line: the next block must still be able to
   read it. The copy in `$W/cron` is what the rollback puts back.
2. **Wait for scheduled and administrative work, stop people's writes, let the jobs finish.** A
   migration never starts with a job queued, running or publishing:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   for i in $(seq 1 120); do
     busy=$(scan pgrep -af 'lore-snapshot|config-backup|backup\.sh|restore\.sh|lore-restore-drill|snapshot-copy|lorehub-(admin|jobs|lore|restore)')
     for u in $SCHED; do a=$(systemctl is-active $u) || true
       case $a in inactive|failed) ;; active|activating|deactivating|reloading) busy="$busy $u";; *) stop_here "cannot read the state of $u";; esac
     done
     [ -z "$busy" ] && break; sleep 5
   done
   [ -z "$busy" ] || stop_here "still running after 10 minutes: $busy"
   for u in $CRONTAB_USERS; do
     c=$(crontab -l -u $u) || stop_here "cannot read the crontab of $u"
     l=$(printf '%s\n' "$c" | scan grep -E 'backup\.sh|lore-snapshot|config-backup|lorehub|loreserver')
     [ -z "$l" ] || stop_here "the crontab of $u still has: $l"
   done
   systemctl stop cloudflared.service
   for i in $(seq 1 360); do
     n=$(admin_sd status | jobs_active) || stop_here "cannot read the API's job counts"
     [ "$n" = 0 ] && break; sleep 5
   done
   [ "$n" = 0 ] || stop_here "$n jobs still active after 30 minutes: postpone (pre-cutover rollback)"
   date -u +"%FT%TZ cloudflared stopped; no active job" >> $W/timeline
   echo "QUIET"
   EOF
   ```

3. **Stop pushes, then take the baseline** that phase 3 compares against. The repository list is
   taken just before Lore stops; LoreHub's records once Lore, the tunnel and the runner are
   stopped. Every record must be obtained and readable:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   S=$W/records/source
   lore_list /etc/lorehub/lore-ca.pem > $S/lore-list.txt
   systemctl stop loreserver.service lorehub-runner.service
   admin_sd status > $S/status.json
   [ "$(jobs_active < $S/status.json)" = 0 ] || stop_here "a job became active: postpone (pre-cutover rollback)"
   admin_sd jobs --limit 1000 > $S/jobs.json
   [ "$(jq '.total' $S/jobs.json)" -le 1000 ] || stop_here "more than 1000 jobs: compare with --state, per state, instead"
   admin_sd access list > $S/access.json
   admin_sd access creators list > $S/creators.json
   admin_sd discovery list > $S/discovery.json
   admin_sd runner list > $S/runners.json
   admin_sd provisioning list --limit 1000 > $S/provisioning.json
   for f in $S/*; do [ -s $f ] || stop_here "empty record $f"; done
   for f in $S/*.json; do jq -e . $f >/dev/null || stop_here "unreadable record $f"; done
   systemctl stop lorehub-api.service lore-issuer.service
   date -u +"%FT%TZ baseline recorded; every unit stopped" >> $W/timeline
   echo "BASELINE RECORDED"
   EOF
   ```

4. **Disable, move aside and mask** every fenced unit. `systemctl mask` refuses a unit whose file
   is in `/etc/systemd/system` (where operations.md installs them), and a runtime mask doesn't
   override it, so each such file is moved into `$W/units` first:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   for u in $SCHED $UNITS; do
     systemctl disable --quiet $u 2>/dev/null || true
     f=/etc/systemd/system/$u
     if [ -f $f ] && [ ! -L $f ]; then mv $f $W/units/; fi
   done
   saved_sums > $W/saved.sha256
   systemctl daemon-reload
   for u in $SCHED $UNITS; do systemctl mask --quiet $u 2>/dev/null; done
   echo "MASKED"
   EOF
   ```

5. **Check the fence, and record the source.** It must print `FENCE PASSED`:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   for u in $SCHED $UNITS; do
     a=$(systemctl is-active $u) || true; e=$(systemctl is-enabled $u) || true   # checked for exact values below
     [ "$a" = inactive ] || [ "$a" = failed ] || stop_here "$u is $a"
     [ "$e" = masked ] || stop_here "$u is $e"
   done
   for f in $CRON_FILES; do [ ! -e $f ] || stop_here "$f is back"; done
   [ ! -e $STATE/data/lorehub.lock ] || stop_here "$STATE/data/lorehub.lock: operations.md, Recovery"
   [ ! -e $RUNNER_WORK/runner.lock ] || stop_here "$RUNNER_WORK/runner.lock: docs/runner.md"
   p=$(scan pgrep -af "$WRITERS"); [ -z "$p" ] || stop_here "still running: $p"
   l=$(listening "$PORTS"); [ -z "$l" ] || stop_here "still listening: $l"
   for d in $SOURCE /var/lib/lorehub-runner; do o=$(open_below $d); [ -z "$o" ] || stop_here "open below $d: $o"; done
   src_sums > $W/source.sha256; src_stat > $W/source.stat
   [ -s $W/source.sha256 ] && [ -s $W/source.stat ] || stop_here "the source record is empty"
   date -u +"%FT%TZ fence passed; source recorded ($(wc -l < $W/source.sha256) files)" | tee -a $W/timeline > $W/fence.passed
   echo "FENCE PASSED"
   EOF
   ```

6. **Back up the source.** None of these opens it for writing:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   [ -f $W/fence.passed ] || stop_here "the fence has not passed"
   $APP/scripts/ops/config-backup.sh $W/backups /etc/lorehub /etc/lorehub-runner /etc/lore-issuer $LORE_CONF $LORE_CERTS $W/units $W/cron
   install -d -m 0700 $W/backups/lore
   LORE_STOP=true LORE_START=true $APP/scripts/ops/lore-snapshot.sh $LORE_STORE $W/backups/lore 7   # the server is already stopped
   echo "SOURCE BACKED UP"
   EOF
   ```

   The job store and report store are backed up from a copy in phase 2.

## Phase 2: copy into a new root

The copy first checks its destination and the project's identity again, then copies; the source
is only read. It must print `COPY PASSED`:

```sh
bash -euo pipefail <<'EOF'
. /root/migration/env.sh; locked
[ -f $W/fence.passed ] || stop_here "the fence has not passed"
[ ! -e $R ] && [ ! -e $W/state-copy ] || stop_here "$R or $W/state-copy exists"
[ "$R" = "$(realpath -m $R)" ] || stop_here "$R is not an absolute path without links"
for b in $W $C $SOURCE /etc/systemd/system; do ! overlap $R $b || stop_here "$R and $b overlap"; done
docker_ok; ids=$(project_ids) || stop_here "cannot list the Docker containers"
[ -z "$ids" ] || stop_here "a Compose project named lorehub has containers"
grep -qx "LOREHUB_ROOT=$R" $C/.env && grep -qx 'LORE_BIND=127.0.0.1' $C/.env || stop_here "$C/.env: LOREHUB_ROOT or LORE_BIND"
# The job store, first: a private copy; no job may be active in it.
rsync -aHAX --numeric-ids $STATE/ $W/state-copy/
a=$(sqlite3 -readonly $W/state-copy/data/jobs.db "select count(*) from jobs where state in ('queued','running','publishing')")
[ "$a" = 0 ] || stop_here "$a active jobs in the fenced job store"
NODE=${N%% *} $APP/scripts/ops/backup.sh $W/stores $W/state-copy
# The directories (operations-compose.md, Manual setup, step 1).
install -d -m 0755 $R $R/config $R/config/lore $R/data $R/hold
install -d -m 0750 -o 0 -g 10001 $R/config/api
install -d -m 0750 -o 0 -g 10002 $R/config/runner
install -d -m 0700 $R/secrets $R/secrets/issuer $R/secrets/people $R/control
install -d -m 0700 -o 10004 -g 10004 $R/secrets/lore-tls $R/data/lore
install -d -m 0700 -o 10001 -g 10001 $R/secrets/api $R/data/lorehub $R/backup
install -d -m 0700 -o 10002 -g 10002 $R/secrets/runner $R/data/runner
# The Lore store, owned by the lore container's user on the copy only, then compared.
rsync -aHAX --numeric-ids $LORE_STORE/ $R/data/lore/
chown -R 10004:10004 $R/data/lore; chmod 0700 $R/data/lore
tree_sums $LORE_STORE > $W/lore.sha256; tree_sums $R/data/lore > $W/lore-copy.sha256
[ -s $W/lore.sha256 ] && cmp -s $W/lore.sha256 $W/lore-copy.sha256 || stop_here "the Lore store copy differs"
# Keys, certificates and tokens, unchanged.
install -m 0644 -o 0 -g 0 /etc/lorehub/lore-ca.pem $R/config/lore-ca.pem
install -m 0600 -o 10004 -g 10004 $LORE_CERTS/server-chain.pem $LORE_CERTS/server-key.pem $R/secrets/lore-tls/
install -m 0600 -o 0 -g 0 /etc/lore-issuer/issuer-key.pem $R/secrets/issuer/
cp -r /etc/lore-issuer/public $R/secrets/issuer/public; chown -R 0:0 $R/secrets/issuer/public
find $R/secrets/issuer/public -type d -exec chmod 0755 {} +; find $R/secrets/issuer/public -type f -exec chmod 0644 {} +
install -m 0600 -o 10001 -g 10001 /etc/lorehub/lore.token $R/secrets/api/
if [ -f /etc/lorehub/lore-provisioner.token ]; then install -m 0600 -o 10001 -g 10001 /etc/lorehub/lore-provisioner.token $R/secrets/api/; fi
install -m 0600 -o 10002 -g 10002 /etc/lorehub-runner/runner.token /etc/lorehub-runner/lore.token $R/secrets/runner/
# The configurations: the same values, the containers' paths.
jq '.loreAccessTokenFile = "/run/secrets/lorehub/lore.token"
    | if .provisioning then .provisioning.servers[].loreAccessTokenFile = "/run/secrets/lorehub/lore-provisioner.token" else . end' \
  /etc/lorehub/lorehub.config.json > $W/lorehub.config.json
install -m 0640 -o 0 -g 10001 $W/lorehub.config.json $R/config/api/lorehub.config.json
jq '.tokenFile = "/run/secrets/runner/runner.token" | .loreAccessTokenFile = "/run/secrets/runner/lore.token"
    | .workRoot = "/var/lib/lorehub-runner/work"' /etc/lorehub-runner/runner.config.json > $W/runner.config.json
install -m 0640 -o 0 -g 10002 $W/runner.config.json $R/config/runner/runner.config.json
install -m 0644 -o 0 -g 0 $C/deploy/container/config/local.toml $R/config/lore/local.toml
strip() { jq -S 'del(.loreAccessTokenFile, .provisioning.servers[]?.loreAccessTokenFile)' "$1"; }
[ "$(strip /etc/lorehub/lorehub.config.json)" = "$(strip $R/config/api/lorehub.config.json)" ] || stop_here "the API configuration differs beyond its token paths"
auth() { sed -n '/^\[server.auth\]/,$p' "$1" | scan grep -v -e '^#' -e '^$'; }
[ -n "$(auth $LORE_CONF/local.toml)" ] && [ "$(auth $LORE_CONF/local.toml)" = "$(auth $R/config/lore/local.toml)" ] || stop_here "the Lore auth settings differ"
date -u +"%FT%TZ copy passed" | tee -a $W/timeline > $W/copy.passed
echo "COPY PASSED"
EOF
```

Team tokens not handed over yet can go to `$R/secrets/people/` (root, 0600). If the CA key is on
this host, put it at `$R/secrets/ca/ca.key` (0600) with `ca.pem`; otherwise leave it offline. Any
other setting in the source's `local.toml` besides the store and certificate paths (which the
Compose image sets itself) must be added to `$R/config/lore/local.toml` by hand.

## Phase 3: validate, before cutover

1. **Start the copy with nothing that can write:**

   ```sh
   cd /opt/lorehub-compose/src && ./lorehub setup --restore /root/migration/stores/lorehub-<time>
   ```

   `setup --restore` ([Restore onto a new host](operations-compose.md#restore-onto-a-new-host))
   checks the imported tree against the host layout and keeps every key, token, certificate and
   configuration as found. Then it:
   - restores the stores with their checks;
   - replaces the API configuration with a copy without `discovery` and `provisioning` (the
     original is kept as `lorehub.config.json.pre-restore`);
   - starts `net`, `issuer`, `lore` (on `LORE_BIND=127.0.0.1`) and `api`;
   - checks the runner's token against the restored runner record and holds the runner;
   - ends with the operation guard `restore` in `reconciling`.

   Neither the runner nor the tunnel starts. What to do next depends on the guard file
   `$R/control/operation`, not on the message alone:

   | Guard file after `setup --restore` | Means | Do |
   |---|---|---|
   | none (it refused) | a preflight refusal, before the guard: nothing in `$R` was changed | fix what it names (for example a mode the copy carried), then run the same `setup --restore` again |
   | `operation=setup` | it failed or was killed **after** taking its guard (it writes from its step 1) | fix the cause the message and `$R/control/maintenance.log` name, then `./lorehub setup --resume`. Never `setup --restore` again: it refuses under the guard, and `--resume` doesn't restore the stores twice. Then look at the guard file again |
   | `operation=restore`, `state=reconciling`, `phase=reconciling` | the validation window | step 2 |
   | anything else | | STOP. The [pre-cutover rollback](#pre-cutover-rollback) is open until the cutover |

2. **Compare.** Reads only. It must print `VALIDATION PASSED`; only then does it write
   `$W/validation.passed`, which the cutover requires:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   [ -f $W/copy.passed ] || stop_here "the copy has not passed"
   [ ! -e $W/CUTOVER ] && [ ! -e $W/rollback.checked ] || stop_here "a cutover or a rollback has begun"
   reconciling || stop_here "the guard is not restore, reconciling"
   S=$W/records/source; T=$W/records/target; rm -rf $T; install -d -m 0700 $T
   admin_c status > $T/status.json
   admin_c jobs --limit 1000 > $T/jobs.json
   admin_c access list > $T/access.json
   admin_c access creators list > $T/creators.json
   admin_c discovery list > $T/discovery.json
   admin_c runner list > $T/runners.json
   admin_c provisioning list --limit 1000 > $T/provisioning.json
   lore_list $R/config/lore-ca.pem > $T/lore-list.txt
   for f in $T/*; do [ -s $f ] || stop_here "empty record $f"; done
   for f in jobs access discovery runners provisioning; do cmp -s $S/$f.json $T/$f.json || stop_here "$f differs"; done
   nop='walk(if type == "object" then del(.provisioningEnabled) else . end)'
   [ "$(jq -S "$nop" $S/creators.json)" = "$(jq -S "$nop" $T/creators.json)" ] || stop_here "creators differ"
   [ "$(jq -S .jobs $S/status.json)" = "$(jq -S .jobs $T/status.json)" ] || stop_here "job counts differ"
   cmp -s $S/lore-list.txt $T/lore-list.txt || stop_here "the team token's repository list differs"
   dump $W/state-copy/data/jobs.db > $W/tables-source.txt
   dump $R/data/lorehub/data/jobs.db > $W/tables-target.txt
   cmp -s $W/tables-source.txt $W/tables-target.txt || stop_here "the job store differs"
   tree_sums $STATE/reports > $W/reports.sha256; tree_sums $R/data/lorehub/reports > $W/reports-copy.sha256
   [ -s $W/reports.sha256 ] && cmp -s $W/reports.sha256 $W/reports-copy.sha256 || stop_here "the report store differs"
   l=$(listening ':41337$' | sort -u)
   [ "$l" = 127.0.0.1:41337 ] || stop_here "Lore listens on: $l"
   reconciling || stop_here "the guard changed during validation"
   date -u +"%FT%TZ validation passed" | tee -a $W/timeline > $W/validation.passed
   echo "VALIDATION PASSED"
   EOF
   ```

   The only differences it allows: `provisioningEnabled` in the creators record (off until
   cutover), and everything in `status` but the job counts (discovery and provisioning off, no
   runner connected, a new start). The job store must be identical table by table, row by row:
   the jobs were quiet at the fence. If the repository list differs, someone wrote to Lore after
   the baseline: the baseline isn't stable, so roll back and start again.
3. **Decide.** `VALIDATION PASSED`: the cutover. Anything else, including a STOP or a block that
   ended without that line: the [pre-cutover rollback](#pre-cutover-rollback).

## Pre-cutover rollback

Open from phase 1 until the cutover block writes `$W/CUTOVER`. The source was fenced, so it was
never written and nothing is lost. Two blocks: the checks, which start nothing on the source, then
the restore, which runs only once the checks have passed.

1. **Checks.** It must print `ROLLBACK CHECKS PASSED`. On STOP the source stays fenced and masked
   and nothing is started: find the cause with the owner.

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   [ -f $W/units.state ] && [ -f $W/saved.sha256 ] || stop_here "phase 1 did not record the original state"
   [ ! -e $W/CUTOVER ] || stop_here "the cutover began ($W/CUTOVER): forward recovery only"
   log=$R/control/maintenance.log
   if [ -f $log ] && grep -qE 'migrate cutover| restore resumed| restore completed' $log; then
     stop_here "$log records a cutover or a resume"; fi
   docker_ok                              # the daemon answers, and is the one the preflight recorded
   ids=$(project_ids) || stop_here "cannot list the project's containers"
   if [ ! -f $W/fence.passed ]; then
     # Phase 1 stopped before its fence passed: no copy, no project may exist.
     [ ! -e $R ] && [ -z "$ids" ] || stop_here "a copy exists without a passed fence"
   else
     grep -qx 'LORE_BIND=127.0.0.1' $C/.env || stop_here "LORE_BIND in $C/.env is no longer 127.0.0.1"
     grep -qx "LOREHUB_ROOT=$R" $C/.env || stop_here "$C/.env names another root"
     exec 9>>/run/lock/lorehub.lock; flock -n 9 || stop_here "a lorehub command is running"
     if [ -e $R/control/daemon ]; then
       [ "$(cat $R/control/daemon)" = "$(cat $W/docker.daemon)" ] || stop_here "$R was set up on another Docker daemon"
     fi
     for id in $ids; do
       wd=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' $id) || stop_here "cannot inspect $id"
       [ "$wd" = "$C" ] || stop_here "container $id belongs to the checkout $wd"
       svc=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' $id) || stop_here "cannot inspect $id"
       case $svc in net|issuer|lore|api) ;; *) stop_here "$svc exists: only setup's services may";; esac
       if [ "$svc" = api ]; then
         m=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/lorehub"}}{{.Source}}{{end}}{{end}}' $id) || stop_here "cannot inspect $id"
         [ "$m" = $R/data/lorehub ] || stop_here "api mounts $m"
       fi
       pb=$(docker inspect -f '{{range $p, $c := .HostConfig.PortBindings}}{{range $c}}[{{.HostIp}}] {{end}}{{end}}' $id) || stop_here "cannot inspect $id"
       for b in $pb; do [ "$b" = '[127.0.0.1]' ] || stop_here "$svc publishes on $b: Lore may have been reachable"; done
     done
     if [ -n "$ids" ]; then
       (cd $C && docker compose -p lorehub -f compose.yaml --project-directory . down) || stop_here "the project could not be stopped"
     fi
     docker_ok; ids=$(project_ids) || stop_here "cannot confirm that the project is down"
     [ -z "$ids" ] || stop_here "the project still has containers"
     l=$(listening "$PORTS"); [ -z "$l" ] || stop_here "still listening: $l"
     src_sums > $W/rollback.sha256; src_stat > $W/rollback.stat
     cmp -s $W/source.sha256 $W/rollback.sha256 || stop_here "the source's content changed"
     cmp -s $W/source.stat $W/rollback.stat || stop_here "the source's owners, modes, sizes or times changed"
   fi
   saved_sums | cmp -s - $W/saved.sha256 || stop_here "a saved unit, timer or cron file changed, appeared or is missing"
   date -u +"%FT%TZ rollback checks passed" | tee -a $W/timeline > $W/rollback.checked
   echo "ROLLBACK CHECKS PASSED"
   EOF
   ```

2. **Restore** systemd, timers and cron exactly as `units.state` and `$W/cron` recorded them. It
   must print `ROLLBACK DONE`:

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   [ -f $W/rollback.checked ] && [ ! -e $W/CUTOVER ] || stop_here "the rollback checks have not passed"
   for u in $SCHED $UNITS; do systemctl unmask --quiet $u; done
   for f in $W/units/*; do if [ -f "$f" ]; then mv "$f" /etc/systemd/system/; fi; done
   for f in $CRON_FILES; do if [ -f $W/cron/${f##*/} ]; then mv $W/cron/${f##*/} $f; fi; done
   for u in $CRONTAB_USERS; do crontab -u $u $W/cron/$u.crontab; done
   systemctl daemon-reload
   while read -r u e a; do if [ "$e" = enabled ]; then systemctl enable --quiet $u; fi; done < $W/units.state
   was_active() { grep -q "^$1 [^ ]* active$" $W/units.state; }
   for u in lore-issuer.service loreserver.service lorehub-api.service; do if was_active $u; then systemctl start $u; fi; done
   if was_active lorehub-api.service; then
     for i in $(seq 1 60); do if admin_sd status >/dev/null 2>&1; then break; fi; sleep 2; done
     admin_sd status >/dev/null || stop_here "the API doesn't answer"
   fi
   for u in lorehub-runner.service cloudflared.service; do if was_active $u; then systemctl start $u; fi; done
   for u in $SCHED; do case $u in *.timer) if was_active $u; then systemctl start $u; fi;; esac; done
   unit_states | diff $W/units.state - || stop_here "a unit's state differs from before the window (lines above)"
   date -u +"%FT%TZ rollback done" >> $W/timeline
   echo "ROLLBACK DONE"
   EOF
   ```

   Then check LoreHub as before the window: `admin_sd status`, the records, a team member's
   `lore repository list`. Keep `$R` for diagnosis, or delete it (`rm -rf $R`: it holds copies of
   every key). A new attempt starts with a new working directory and a new root.

## Cutover

The cutover is the first moment someone else can write to the new installation. The block
requires `validation.passed`, and writes the durable marker `$W/CUTOVER` **before** its first
change; from then on the rollback refuses.

1. **Mark, then publish Lore on the LAN.** `LORE_BIND` is a port of `net`, so `net` and the
   services in its namespace are recreated (a plain Compose command; the helper refuses to
   recreate containers):

   ```sh
   bash -euo pipefail <<'EOF'
   . /root/migration/env.sh; locked
   [ -f $W/validation.passed ] || stop_here "validation has not passed"
   [ ! -e $W/rollback.checked ] || stop_here "a rollback has begun"
   reconciling || stop_here "the guard is not restore, reconciling"
   docker_ok
   (set -C; date -u +%FT%TZ > $W/CUTOVER) 2>/dev/null || stop_here "$W/CUTOVER exists"
   printf '%s %s - migrate cutover: Lore published on the LAN\n' "$(date -u +%FT%TZ)" root >> $R/control/maintenance.log
   cd $C && sed -i 's/^LORE_BIND=.*/LORE_BIND=0.0.0.0/' .env
   docker compose -p lorehub -f compose.yaml --project-directory . up -d net issuer lore api
   echo "CUTOVER: Lore published"
   EOF
   ```

   Wait until `docker compose -p lorehub ps` shows `api` healthy.
2. **`./lorehub resume`.** It does the following, and `maintenance.log` records `restore resumed`
   and `restore completed`:
   - fences again;
   - puts the configuration back, with discovery and provisioning;
   - starts `api`, then `runner`, and checks that it claims;
   - aligns the ingress containers to the image;
   - starts the tunnel (`cloudflared` through `ingress-check`);
   - checks every image ID, and releases the guard.

   If it fails, the installation is held: fix the cause and run `./lorehub resume` again
   ([Restore](operations-compose.md#restore)). A failure anywhere after the marker is recovered
   forward, never by the rollback.

## After cutover

1. Check: `docker compose -p lorehub ps` (everything healthy), `./lorehub admin status`, LoreHub
   through its public origin (sign in through Access), and a team member's `lore repository list`
   on the LAN address. A push-to-report smoke writes, so push only to a scratch repository the
   owner agrees to.
2. Take the three backups of the new installation at once: `./lorehub backup`,
   `./lorehub backup --config` and `./lorehub snapshot-lore` ([Backups](operations-compose.md#backups)),
   and schedule them.
3. **The old writers stay off.** The five units and every timer and service in `SCHED` stay
   masked, with their files in `$W/units`; the cron files stay in `$W/cron`, and the crontab
   lines removed. Never unmask, re-enable or restore them, and never start a unit on the stale
   source.
4. **Forward recovery only.** From the cutover on, the Compose installation is authoritative. A
   problem is fixed there, with its own procedures and backups. Returning to systemd would lose
   everything written since the cutover; it needs a separately approved reverse migration with its
   own fence, copy and validation.
5. **Keep the source** (its directories, keys, masked units and `$W`) unchanged until the owner
   confirms the migration, for example after a [restore drill](operations-compose.md#restore-drill)
   of the new installation's backups. Removing it is a separate, explicit step. `$W` holds copies
   of every key: root-only, deleted when no longer needed.

## Differences from design §14

For the owner's and reviewer's decision; none weakens a fence or a check of the design.

1. **Masking.** Design step 5 masks the units. `systemctl mask` refuses a unit file in
   `/etc/systemd/system`, and a runtime mask under `/run` doesn't override it (observed on systemd
   255: the unit still started). The unit files are moved into `$W/units` first, then masked; the
   rollback moves them back, checked unchanged. The same applies to the backup and snapshot
   timers; cron entries are moved aside or removed, and restored by the rollback.
2. **No `migrate` command or guard.** `setup --restore` already gives the validation window the
   design asks for: the operation guard (`restore`, `reconciling`) refuses `unlock`, `restore` and
   `upgrade`; the runner is held; discovery and provisioning are off; no ingress runs. Lore stays
   on loopback through `LORE_BIND=127.0.0.1`.
3. **The stores go through `backup.sh` and `lorehub-restore`** rather than a copy of
   `/var/lib/lorehub` into `data/lorehub`. The backup is taken from a private copy, so the source's
   `jobs.db` is never opened, and the restore's checks (checksums, integrity, schema, member
   names) apply. The browser's clones aren't carried (rebuilt on demand), and the admin token is
   made anew.
4. **Quiet jobs instead of a drain.** Design step 1 (pause discovery, drain or cancel) relied on
   the drain that C3 removed. Instead, the tunnel is stopped and the fence waits until no job is
   queued, running or publishing (at most 30 minutes, else postpone); the baseline and the copy
   are checked for that again, so the job store must compare equal row for row. A migration with
   jobs in flight is not a documented path.
5. **Cutover order.** Lore is published first (`net`, `issuer`, `lore` and `api` recreated with
   the new `LORE_BIND`, a plain Compose command inside the restore guard), then `./lorehub resume`
   starts the runner, discovery, provisioning and the tunnel. The cutover boundary is the file
   `$W/CUTOVER`, written before the first change, with an operator's line in `maintenance.log`
   and the helper's own `resume` entries after it; the rollback refuses once any of them exists.
6. **Manual, fail-closed gates.** The gates (preflight, fence, copy,
   validation, rollback checks, cutover) are shell blocks in this runbook that stop on the first
   failed check and leave a file the next gate requires. No helper command or guard was added.
7. **Lore configuration.** `config/lore/local.toml` comes from the Compose example; the
   `[server.auth…]` settings are compared with the source's, and any other source setting is
   carried by hand.
8. **Host name.** `LOREHUB_HOSTNAME` is the host's name (OD-13's first option), so the report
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

The rehearsal ran the procedure as first written (commit `ec99440`). The fail-closed gates added
after review F154 to F156 (the migration lock, schedule suspension, quiet jobs, the passed-gate
files, the rollback's checks before any unit starts, the setup outcome table, the cutover marker,
and inspections that must succeed before an empty result counts)
were checked with a shell-stub run of the blocks above, not on the virtual machine again: see the
pull request.

Not rehearsed: a real Cloudflare tunnel (`cloudflared` and the token installation), a Lore store
with separate immutable and mutable paths, a source whose state paths differ from operations.md,
real backup timers or cron entries (the synthetic source had none), a migration to another host,
and the real installation. A job running at the fence is no longer a path: the fence waits or the
migration is postponed.
