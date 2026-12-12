#!/bin/sh
# Builds the probe image in a NEW, disposable directory (run as root). Never deletes anything.
#
#   sh build.sh [<new directory>]
#
# With no argument, it makes a fresh directory with mktemp -d. A path that already exists (file,
# directory or link) is refused: choose a new one. Needs src.tar (a git archive of the commit to
# probe) next to this script.
#
# Each probe directory gets its own Compose project name and image tag, `lhprobe-<random>`,
# recorded in <dir>/.lhprobe and <dir>/.env (COMPOSE_PROJECT_NAME, LHPROBE_TAG). Every probe
# command uses that name explicitly, so one probe's commands never reach another's containers.
# Remove the directory yourself when the probe is done (README, Clean up).
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
[ -f "$here/src.tar" ] || { echo "build: put a git archive of the commit to probe at $here/src.tar" >&2; exit 2; }

if [ "$#" -ge 1 ] && { [ -e "$1" ] || [ -L "$1" ]; }; then
  echo "build: $1 already exists; give a new path (nothing was changed)" >&2
  exit 2
fi

docker info > /dev/null 2>&1 || { echo "build: Docker is not reachable (nothing was changed)" >&2; exit 1; }

# A project name no container, network, volume or image already uses.
project=""
for _ in 1 2 3 4 5; do
  candidate="lhprobe-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  if [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$candidate")" ] \
    && [ -z "$(docker network ls -q --filter "label=com.docker.compose.project=$candidate")" ] \
    && [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$candidate")" ] \
    && ! docker image inspect "lorehub-probe:$candidate" > /dev/null 2>&1; then
    project=$candidate
    break
  fi
done
[ -n "$project" ] || { echo "build: could not find an unused project name (is Docker running?)" >&2; exit 1; }

if [ "$#" -ge 1 ]; then
  dir=$1
  # Not -p: the parent must exist, and mkdir fails if the path appeared meanwhile.
  mkdir -m 0700 -- "$dir"
else
  dir=$(mktemp -d "${TMPDIR:-/tmp}/lhprobe.XXXXXX")
fi
dir=$(cd "$dir" && pwd -P)

# The marker holds the project name; checks.sh and setup.sh refuse a directory without it.
printf '%s\n' "$project" > "$dir/.lhprobe"
printf 'COMPOSE_PROJECT_NAME=%s\nLHPROBE_TAG=%s\n' "$project" "$project" > "$dir/.env"

mkdir "$dir/ctx"
tar -xf "$here/src.tar" -C "$dir/ctx"
cp "$here/Dockerfile" "$dir/ctx/Dockerfile"
cp "$here/compose.yaml" "$here/forward.mjs" "$here/seed.ts" "$here/setup.sh" "$here/checks.sh" "$dir/"
# LF only (design §16, V14): a git archive made on Windows with core.autocrlf carries CRLF, and
# the shell scripts then fail inside the image.
find "$dir/ctx/scripts" -name '*.sh' -exec sed -i 's/\r$//' {} +
sed -i 's/\r$//' "$dir/setup.sh" "$dir/checks.sh" "$dir/compose.yaml" "$dir/ctx/Dockerfile"

start=$(date +%s)
rc=0
DOCKER_BUILDKIT=1 docker build --progress=plain --build-arg LOREHUB_REVISION=probe \
  -t "lorehub-probe:$project" "$dir/ctx" > "$dir/build.log" 2>&1 || rc=$?
echo "build: exit $rc after $(( $(date +%s) - start )) s; log in $dir/build.log"
if [ "$rc" -ne 0 ]; then
  tail -20 "$dir/build.log" >&2
  exit 1
fi
docker image inspect "lorehub-probe:$project" --format 'image {{.Id}} size {{.Size}}'
echo "probe directory: $dir"
echo "compose project: $project (docker compose -p $project --project-directory $dir ...)"
