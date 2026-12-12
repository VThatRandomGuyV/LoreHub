#!/bin/sh
# Builds the probe image in a NEW, disposable directory (run as root). Never deletes anything.
#
#   sh build.sh [<new directory>]
#
# With no argument, it makes a fresh directory with mktemp -d. A path that already exists (file,
# directory or link) is refused: choose a new one. Needs src.tar (a git archive of the commit to
# probe) next to this script. Remove the directory yourself when the probe is done, after
# `docker compose down` in it (its data directories belong to the container UIDs).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
[ -f "$here/src.tar" ] || { echo "build: put a git archive of the commit to probe at $here/src.tar" >&2; exit 2; }

if [ "$#" -ge 1 ]; then
  dir=$1
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    echo "build: $dir already exists; give a new path (nothing was changed)" >&2
    exit 2
  fi
  # Not -p: the parent must exist, and mkdir fails if the path appeared meanwhile.
  mkdir -m 0700 -- "$dir"
else
  dir=$(mktemp -d "${TMPDIR:-/tmp}/lhprobe.XXXXXX")
fi
dir=$(cd "$dir" && pwd)
# Marks a directory made by this script; checks.sh refuses any other directory.
: > "$dir/.lhprobe"

mkdir "$dir/ctx"
tar -xf "$here/src.tar" -C "$dir/ctx"
cp "$here/Dockerfile" "$dir/ctx/Dockerfile"
cp "$here/compose.yaml" "$here/forward.mjs" "$here/seed.ts" "$here/setup.sh" "$here/checks.sh" "$dir/"
# LF only (design §16, V14): a git archive made on Windows with core.autocrlf carries CRLF, and
# the shell scripts then fail inside the image.
find "$dir/ctx/scripts" -name '*.sh' -exec sed -i 's/\r$//' {} +
sed -i 's/\r$//' "$dir/setup.sh" "$dir/checks.sh" "$dir/compose.yaml" "$dir/ctx/Dockerfile"

cd "$dir"
start=$(date +%s)
rc=0
DOCKER_BUILDKIT=1 docker build --progress=plain --build-arg LOREHUB_REVISION=probe \
  -t lorehub-probe:dev ctx > build.log 2>&1 || rc=$?
echo "build: exit $rc after $(( $(date +%s) - start )) s; log in $dir/build.log"
if [ "$rc" -ne 0 ]; then
  tail -20 build.log >&2
  exit 1
fi
docker image inspect lorehub-probe:dev --format 'image {{.Id}} size {{.Size}}'
echo "probe directory: $dir"
