#!/bin/sh
# Probe checks after the first push-to-report (run as root in /root/lhprobe).
cd /root/lhprobe
A="docker compose exec -T api node --experimental-strip-types --no-warnings apps/cli/src/lorehub-admin.ts"
R="docker run --rm -u 0 --network host -e HOME=/seedwork/home -e SSL_CERT_FILE=/run/seed/ca.pem -v $PWD/secrets/seed:/run/seed:ro -v $PWD/seedwork:/seedwork -v $PWD/seed.ts:/probe/seed.ts:ro lorehub-probe:dev node --experimental-strip-types --no-warnings /probe/seed.ts"
succeeded() { $A jobs 2>/dev/null | grep -c '"succeeded"'; }
wait_jobs() { i=0; until [ "$(succeeded)" -ge "$1" ] || [ $i -ge 60 ]; do i=$((i+1)); sleep 1; done; echo "  succeeded=$(succeeded) after ${i}s"; }
started() { docker inspect -f '{{.State.StartedAt}}' "lhprobe-$1-1"; }

echo "== 1. push r3 after full down/up"
$R push /seedwork/wc main-06-add-instance.tscn 2>&1 | tail -1
wait_jobs 6

echo "== 2. recreate api only (upgrade path); lore and net must keep running"
L0=$(started lore); N0=$(started net)
docker compose up -d --force-recreate --no-deps api 2>&1 | tail -1
i=0; until curl -sf http://127.0.0.1:4300/api/servers >/dev/null || [ $i -ge 30 ]; do i=$((i+1)); sleep 1; done; echo "  api back after ${i}s"
[ "$L0" = "$(started lore)" ] && echo "  lore not restarted" || echo "  lore RESTARTED"
[ "$N0" = "$(started net)" ] && echo "  net not restarted" || echo "  net RESTARTED"
$R push /seedwork/wc main-07-boss-override.tscn 2>&1 | tail -1
wait_jobs 5
docker compose logs --no-log-prefix runner | tail -3

echo "== 3. identity and isolation inside the runner"
docker compose exec -T runner sh -c 'echo "  hostname=$(hostname) uid=$(id -u)"; ls /var/lib/lorehub 2>&1 | sed "s/^/  api dir: /"; cat /sys/fs/cgroup/memory/memory.limit_in_bytes /sys/fs/cgroup/memory.max 2>/dev/null | sed "s/^/  memory limit: /"; cat /sys/fs/cgroup/pids/pids.max /sys/fs/cgroup/pids.max 2>/dev/null | sed "s/^/  pids max: /"; touch /opt/x 2>&1 | sed "s/^/  rootfs: /"'
docker compose exec -T runner node -e "fetch('http://127.0.0.1:4302/admin/v1/status',{headers:{authorization:'Bearer '+'0'.repeat(64)}}).then(r=>console.log('  admin listener from runner with a wrong token:',r.status))"
docker compose exec -T runner node -e "fetch('http://127.0.0.1:4300/api/servers').then(r=>console.log('  browser listener from runner (development mode):',r.status))"

echo "== 4. backup from the api container"
docker compose exec -T api sh scripts/ops/backup.sh /backup 2>&1 | tail -1
ls -la backup/*/ | head -6

echo "== 5. stop and start lore only (snapshot window); api keeps serving"
docker compose stop lore 2>&1 | tail -1
curl -s -o /dev/null -w "  report while lore stopped: %{http_code}\n" http://127.0.0.1:4300/api/repos/main/probe/revisions/6d517e23bd9e0f396dee3d6a6e9eb2716eb6fed9e18eda0355886be6a6238b2a/report
cp -a data/lore /root/lore-snapshot-probe && echo "  copied store: $(du -sh /root/lore-snapshot-probe | cut -f1)"
docker compose start lore 2>&1 | tail -1
$R push /seedwork/wc main-01.tscn 2>&1 | tail -1
wait_jobs 6
