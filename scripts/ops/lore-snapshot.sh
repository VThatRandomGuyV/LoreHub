#!/bin/sh
# Nightly snapshot of the Lore server's store (docs/operations.md, "Lore server backup and
# restore"). Run as root, from a timer, at a quiet hour:
#
#   lore-snapshot.sh <store> <backup dir> [keep, default 7]
#
# The server is stopped for the copy (Lore holds recent writes in memory for
# flush_delay_seconds). The sequence fails closed:
#
#   1. stop the server; copy the store into a new private staging directory,
#      <backup>/.incoming-<date>, hard-linking unchanged files to the current snapshot;
#   2. only if the copy succeeded: rename the staging directory to <backup>/<date> and switch
#      <backup>/latest to it atomically;
#   3. start the server;
#   4. only if all of that succeeded: delete the oldest dated snapshots beyond <keep>.
#
# A failed copy removes the staging directory, leaves `latest` and every snapshot as they were,
# starts the server and exits non-zero. If the server does not start, the script tries once
# more, says so on stderr and exits non-zero without pruning; check `systemctl status`.
# LORE_SERVICE names the unit (default loreserver). GNU coreutils, rsync and flock (util-linux).
set -eu

if [ $# -lt 2 ] || [ $# -gt 3 ]; then
  echo "usage: lore-snapshot.sh <store> <backup dir> [keep]" >&2
  exit 2
fi
store=$1
keep=${3:-7}
service=${LORE_SERVICE:-loreserver}
case $keep in '' | *[!0-9]* | 0) echo "keep must be a positive integer" >&2; exit 2 ;; esac
[ -d "$store" ] || { echo "no store at $store" >&2; exit 2; }
[ -d "$2" ] || { echo "no backup directory at $2" >&2; exit 2; }
backup=$(cd "$2" && pwd -P)

# One run at a time; a staging directory left by an interrupted run is never published.
exec 9>"$backup/.lore-snapshot.lock"
flock -n 9 || { echo "another snapshot is running" >&2; exit 1; }
rm -rf -- "$backup"/.incoming-*

stamp=$(date +%Y-%m-%d_%H%M)
final=$backup/$stamp
staging=$backup/.incoming-$stamp
[ ! -e "$final" ] || { echo "$final exists already" >&2; exit 1; }
previous=
[ -L "$backup/latest" ] && previous=$(readlink -f "$backup/latest") && [ -d "$previous" ] || previous=

stopped=0
staged=0
finish() {
  status=$?
  [ "$staged" = 1 ] && rm -rf -- "$staging"
  if [ "$stopped" = 1 ] && ! systemctl start "$service"; then
    echo "lore-snapshot: $service did not start again: check systemctl status $service" >&2
    status=1
  fi
  [ "$status" = 0 ] || echo "lore-snapshot: failed (exit $status); latest is $(readlink "$backup/latest" 2>/dev/null || echo none)" >&2
  exit "$status"
}
trap finish EXIT
trap 'exit 130' HUP INT TERM

systemctl stop "$service"
stopped=1
staged=1
mkdir -m 0700 "$staging"
rsync -a --delete ${previous:+"--link-dest=$previous"} "$store/" "$staging/"
sync

# Publish: a complete copy only, then the link, each by rename.
mv -T "$staging" "$final"
staged=0
ln -sfn "$final" "$backup/.latest.new"
mv -T "$backup/.latest.new" "$backup/latest"

systemctl start "$service"
stopped=0

# Prune only now, and never the snapshot just published.
ls -1d "$backup"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]_[0-9][0-9][0-9][0-9] | sort | head -n -"$keep" |
  while IFS= read -r old; do
    [ "$old" = "$final" ] || rm -rf -- "$old"
  done
echo "lore-snapshot: $final"
