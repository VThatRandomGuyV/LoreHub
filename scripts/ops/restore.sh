#!/bin/sh
# LoreHub restore (docs/operations.md, "Backup and restore"). Run as the API's user, with the API
# stopped. The work is done by apps/cli/src/lorehub-restore.ts:
#   - it refuses a directory that is not a LoreHub state directory;
#   - it holds the data directory's own lock (data/lorehub.lock) throughout, so it refuses while
#     an API runs, and an API cannot start during it. A stale lock is never removed for you;
#   - it stages and checks the backup (checksums, job store integrity and schema, archive
#     members) before it touches anything current;
#   - it moves the current job store and report store into a new pre-restore-<time>-<random>
#     directory, and puts them back if the restore fails. If even that fails, it keeps the
#     rollback directory, the staging directory and the lock, so the API cannot start until an
#     operator has repaired the state by hand (docs/operations.md, "Backup and restore").
# Then start the API: start-up recovery (R0) ends every lease the backup held, and
# reconciliation repairs job/report drift.
#
#   scripts/ops/restore.sh <backup directory> [state directory, default /var/lib/lorehub]
#
# Restoring into another state directory (a drill, or a new host) works the same way, except
# that the restored report store still names the original API as its publisher
# (reports/.locks/api-publisher.json, PD-15), so an API with a different data directory or host
# refuses to start; the restore says so. Delete that registration only once the original API
# no longer uses the store.
set -eu
backup=${1:?usage: restore.sh <backup directory> [state directory]}
state=${2:-/var/lib/lorehub}
app=$(cd "$(dirname "$0")/../.." && pwd)
node=${NODE:-node}
umask 077
exec "$node" --experimental-strip-types --no-warnings "$app/apps/cli/src/lorehub-restore.ts" "$backup" "$state"
