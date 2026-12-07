#!/bin/sh
# LoreHub backup (docs/operations.md, "Backup and restore"). Run as the API's user while the API
# runs: the job store is copied with SQLite's VACUUM INTO (lorehub-jobs backup), then the report
# store is archived. The two can differ slightly (a report published between the two steps);
# a restore reconciles that at start-up (R0 and reconciliation, docs/jobs-sqlite.md).
#
#   scripts/ops/backup.sh <destination directory> [state directory, default /var/lib/lorehub]
#
# Writes <destination>/lorehub-<UTC time>/ (0700) with jobs.db, reports.tar and SHA256SUMS.
# Not included: Lore repositories (back up the Lore server's store separately), the browser's
# clones in data/ (rebuilt on demand), configuration and secrets under /etc (an administrator's
# backup; tokens can be re-minted, but keep the issuer key or plan to re-mint every token).
set -eu
dest=${1:?usage: backup.sh <destination directory> [state directory]}
state=${2:-/var/lib/lorehub}
app=$(cd "$(dirname "$0")/../.." && pwd)
node=${NODE:-node}
umask 077

out="$dest/lorehub-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dest"
mkdir "$out"

"$node" --experimental-strip-types --no-warnings "$app/apps/cli/src/lorehub-jobs.ts" backup --db "$state/data/jobs.db" --out "$out/jobs.db"
tar -C "$state" -cf "$out/reports.tar" reports
(cd "$out" && sha256sum jobs.db reports.tar > SHA256SUMS)
echo "backup: $out"
