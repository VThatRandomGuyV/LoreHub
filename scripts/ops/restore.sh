#!/bin/sh
# LoreHub restore (docs/operations.md, "Backup and restore"). Run as the API's user with the API
# STOPPED. Checks the backup's checksums, moves the current job store and report store aside
# (never deletes them), then puts the backup in place. Start the API afterwards: start-up
# recovery (R0) ends every lease the backup held, and reconciliation repairs job/report drift.
#
#   scripts/ops/restore.sh <backup directory> [state directory, default /var/lib/lorehub]
#
# Restoring into another state directory (a drill, or a new host) works the same way, except that
# the restored report store still names the original API as its publisher
# (reports/.locks/api-publisher.json), so an API with a different data directory or host refuses to
# start. Delete that registration only once the original API no longer uses the store.
set -eu
backup=${1:?usage: restore.sh <backup directory> [state directory]}
state=${2:-/var/lib/lorehub}
umask 077

(cd "$backup" && sha256sum -c SHA256SUMS)

aside="$state/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$state/data"
for f in data/jobs.db data/jobs.db-wal data/jobs.db-shm reports; do
  if [ -e "$state/$f" ]; then
    mkdir -p "$aside/data"
    mv "$state/$f" "$aside/$f"
  fi
done
[ -d "$aside" ] && echo "restore: the previous files are in $aside"

cp "$backup/jobs.db" "$state/data/jobs.db"
tar -C "$state" -xf "$backup/reports.tar"
chmod 0700 "$state/data" "$state/reports"
echo "restore: done; start the API (it runs start-up recovery)"
echo "restore: for a different data directory or host, first delete $state/reports/.locks/api-publisher.json"
