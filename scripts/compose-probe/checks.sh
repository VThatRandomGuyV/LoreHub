#!/bin/sh
# Second round of probe checks (run as root), after the first push-to-report (README steps 1-6).
#
#   sh checks.sh <probe directory made by build.sh>
#
# Needs the `local` profile running (local-access on host 127.0.0.1:4300) and the seed working
# copy at seedwork/wc. Every "PASS/FAIL" line is an assertion: the script exits 1 if any fails
# and 2 on a usage error. "observe:" lines are printed for a person to read and are not
# asserted. It changes only containers and files of this probe directory.
set -u
dir=${1:?usage: checks.sh <probe directory made by build.sh>}
if [ ! -f "$dir/.lhprobe" ] || [ ! -f "$dir/compose.yaml" ]; then
  echo "checks: $dir is not a probe directory made by build.sh" >&2
  exit 2
fi
cd "$dir" || exit 2

failures=0
pass() { echo "  PASS $*"; }
fail() { echo "  FAIL $*"; failures=$((failures + 1)); }
expect() { # expect <description> <expected> <actual>
  if [ "$2" = "$3" ]; then pass "$1 ($3)"; else fail "$1: expected '$2', got '$3'"; fi
}

DC="docker compose --profile local"
R="docker run --rm -u 0 --network host -e HOME=/seedwork/home -e SSL_CERT_FILE=/run/seed/ca.pem -v $dir/secrets/seed:/run/seed:ro -v $dir/seedwork:/seedwork -v $dir/seed.ts:/probe/seed.ts:ro lorehub-probe:dev node --experimental-strip-types --no-warnings /probe/seed.ts"

# "<succeeded> <failed>" from the admin listener's status, or nothing (and status 1) on error.
counts() {
  $DC exec -T api node -e "
    const t = require('fs').readFileSync('/var/lib/lorehub/data/admin.token', 'utf8').trim();
    fetch('http://127.0.0.1:4302/admin/v1/status', { headers: { authorization: 'Bearer ' + t } })
      .then(r => { if (!r.ok) process.exit(1); return r.json(); })
      .then(j => console.log(j.jobs.succeeded + ' ' + j.jobs.failed))
      .catch(() => process.exit(1));" 2>/dev/null
}

# Pushes one fixture revision and asserts exactly one more succeeded job and no new failed one.
push_and_expect_report() { # <fixture> <description>
  before=$(counts) || { fail "$2: status unreadable before the push"; return; }
  s0=${before% *}; f0=${before#* }
  if ! $R push /seedwork/wc "$1" > push.log 2>&1; then
    fail "$2: push failed (push.log)"
    return
  fi
  i=0
  while [ "$i" -lt 90 ]; do
    now=$(counts) && {
      s=${now% *}; f=${now#* }
      [ "$f" -gt "$f0" ] && { fail "$2: a job failed ($f0 -> $f)"; return; }
      [ "$s" -gt "$s0" ] && { pass "$2: report produced after ${i}s ($s0 -> $s succeeded)"; return; }
    }
    i=$((i + 1)); sleep 1
  done
  fail "$2: no new succeeded job within 90 s"
}

wait_browser() { # asserts the browser path answers 200 within 30 s
  i=0
  while [ "$i" -lt 30 ]; do
    code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4300/api/servers) || code=000
    [ "$code" = 200 ] && { pass "$1: browser path 200 after ${i}s"; return; }
    i=$((i + 1)); sleep 1
  done
  fail "$1: browser path not 200 within 30 s (last $code)"
}

started() { docker inspect -f '{{.State.StartedAt}}' "$($DC ps -q "$1")" 2>/dev/null; }

echo "== 1. full down/up, then a push"
$DC down > /dev/null 2>&1 || fail "docker compose down"
$DC up -d > /dev/null 2>&1 || fail "docker compose up -d"
wait_browser "after down/up"
push_and_expect_report main-06-add-instance.tscn "push after down/up"

echo "== 2. recreate api only (the upgrade path); lore and net keep running"
L0=$(started lore); N0=$(started net)
$DC up -d --force-recreate --no-deps api > /dev/null 2>&1 || fail "recreate api"
wait_browser "after api recreate"
expect "lore not restarted" "$L0" "$(started lore)"
expect "net not restarted" "$N0" "$(started net)"
push_and_expect_report main-07-boss-override.tscn "push after api recreate"

echo "== 3. identity, isolation and limits inside the runner"
expect "runner hostname" lorehub "$($DC exec -T runner hostname)"
expect "runner uid" 10002 "$($DC exec -T runner id -u)"
if $DC exec -T runner ls /var/lib/lorehub > /dev/null 2>&1; then fail "runner can list the API's state directory"; else pass "runner cannot list the API's state directory"; fi
mem=$($DC exec -T runner sh -c 'cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes')
expect "runner memory limit" 2147483648 "$mem"
pids=$($DC exec -T runner sh -c 'cat /sys/fs/cgroup/pids.max 2>/dev/null || cat /sys/fs/cgroup/pids/pids.max')
expect "runner pids limit" 256 "$pids"
if $DC exec -T runner touch /opt/x > /dev/null 2>&1; then fail "runner root filesystem is writable"; else pass "runner root filesystem is read-only"; fi
code=$($DC exec -T runner node -e "fetch('http://127.0.0.1:4302/admin/v1/status',{headers:{authorization:'Bearer '+'0'.repeat(64)}}).then(r=>console.log(r.status),()=>console.log('error'))")
expect "admin listener from the runner with a wrong token" 401 "$code"
code=$($DC exec -T runner node -e "fetch('http://127.0.0.1:4300/api/servers').then(r=>console.log(r.status),()=>console.log('error'))")
echo "  observe: browser listener from the runner in development mode answered $code (no sign-in in this mode: design §7.4)"

echo "== 4. online backup from the api container"
if $DC exec -T -w /opt/lorehub/app/scripts/ops api sh backup.sh /backup > backup.log 2>&1; then
  latest=$(ls -1dt backup/*/ 2>/dev/null | head -1)
  if [ -n "$latest" ] && [ -f "$latest/jobs.db" ] && [ -f "$latest/reports.tar" ] && [ -f "$latest/SHA256SUMS" ]; then
    pass "backup written: $latest"
  else
    fail "backup directory incomplete: '$latest'"
  fi
else
  fail "backup.sh failed (backup.log)"
fi

echo "== 5. stop and start lore only (the snapshot window)"
$DC stop lore > /dev/null 2>&1 || fail "stop lore"
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4300/api/servers) || code=000
expect "API still answers while Lore is stopped" 200 "$code"
echo "  observe: report reads need Lore and answer 504 meanwhile (operations.md); not asserted here"
snap=$(mktemp -d "$dir/lore-snapshot.XXXXXX")
if cp -a data/lore/. "$snap/"; then pass "Lore store copied to $snap ($(du -sh "$snap" | cut -f1))"; else fail "copy the Lore store"; fi
$DC start lore > /dev/null 2>&1 || fail "start lore"
push_and_expect_report main-01.tscn "push after Lore stop/start"

echo "== $failures failed assertion(s)"
[ "$failures" -eq 0 ]
