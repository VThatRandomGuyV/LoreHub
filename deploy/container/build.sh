#!/bin/sh
# Builds the LoreHub image through Compose (docs/operations-compose.md, design §6.1):
#
#   deploy/container/build.sh [extra docker compose build arguments]
#
# Reads PROCESSOR_VERSION from packages/report-store/src/key.ts and the checkout's commit, and
# passes them as build arguments. The Dockerfile fails the build unless the image's own constant
# equals the argument, so the io.lorehub.processor-version label always comes from the code.
# Run it from a checkout on Linux (LF line endings), next to compose.yaml and .env.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd -P)
key="$here/packages/report-store/src/key.ts"
version=$(sed -n 's/^export const PROCESSOR_VERSION = "\([0-9][0-9]*\)";.*$/\1/p' "$key")
[ -n "$version" ] || { echo "build: cannot read PROCESSOR_VERSION from $key" >&2; exit 1; }
revision=$(git -C "$here" rev-parse HEAD 2>/dev/null || echo unknown)
if [ "$revision" != unknown ] && [ -n "$(git -C "$here" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  revision="$revision-modified"
fi
export LOREHUB_PROCESSOR_VERSION="$version" LOREHUB_REVISION="$revision"
echo "build: processor version $version, revision $revision"
cd "$here"
docker compose build "$@" api
image=$(docker compose config --images api | head -1)
docker image inspect "$image" --format "build: $image is {{.Id}} (processor version {{index .Config.Labels \"io.lorehub.processor-version\"}}, revision {{index .Config.Labels \"org.opencontainers.image.revision\"}})"
