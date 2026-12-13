#!/bin/sh
# Builds the LoreHub image (docs/operations-compose.md, design §6.1):
#
#   deploy/container/build.sh [extra docker build arguments]
#
# The build context is a staged copy of the checkout's committed tree (`git archive HEAD`) in a
# temporary directory, never the checkout itself (F141). Untracked files, uncommitted changes,
# ignored files, local data, secrets and backups can't enter the context or the image, wherever
# they lie. The image is built from exactly HEAD and labelled with it; uncommitted changes are
# reported and left out. The Dockerfile refuses a context without the marker written here.
#
# It refuses an installation root (LOREHUB_ROOT, from the environment or .env) that is the
# checkout, inside it or contains it: keep the two apart.
#
# Reads PROCESSOR_VERSION from packages/report-store/src/key.ts and passes it as a build argument.
# The Dockerfile fails the build unless the image's own constant equals it, so the
# io.lorehub.processor-version label always comes from the code. The tag is LOREHUB_IMAGE (from
# the environment or .env, default lorehub:local), the image compose.yaml runs.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$here"

# A value from the environment, else the last KEY= line of .env (as Compose does), else empty.
setting() {
  eval "v=\${$1-}"
  if [ -z "$v" ] && [ -f .env ]; then
    v=$(sed -n "s/^$1=//p" .env | tail -1 | sed 's/^"\(.*\)"$/\1/; s/^'"'"'\(.*\)'"'"'$/\1/')
  fi
  printf '%s' "$v"
}

root=$(setting LOREHUB_ROOT)
if [ -n "$root" ]; then
  case "$root" in /*) ;; *) echo "build: LOREHUB_ROOT must be an absolute path (it is '$root')" >&2; exit 1 ;; esac
  real_root=$(realpath -m "$root")
  [ "$real_root" != / ] || { echo "build: refused: LOREHUB_ROOT is /, which contains the checkout" >&2; exit 1; }
  case "$real_root/" in
    "$here"/*) echo "build: refused: LOREHUB_ROOT ($real_root) is the checkout or inside it ($here). Keep the installation root outside the checkout." >&2; exit 1 ;;
  esac
  case "$here/" in
    "$real_root"/*) echo "build: refused: the checkout ($here) is inside LOREHUB_ROOT ($real_root). Keep the checkout outside the installation root." >&2; exit 1 ;;
  esac
fi

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "build: $here is not a git checkout; the image is built from its committed tree" >&2; exit 1; }
revision=$(git rev-parse HEAD)
key=packages/report-store/src/key.ts
version=$(git show "HEAD:$key" | sed -n 's/^export const PROCESSOR_VERSION = "\([0-9][0-9]*\)";.*$/\1/p')
[ -n "$version" ] || { echo "build: cannot read PROCESSOR_VERSION from $key at HEAD" >&2; exit 1; }
image=$(setting LOREHUB_IMAGE)
image=${image:-lorehub:local}
case "$image" in
  sha256:*|*@sha256:*) echo "build: refused: LOREHUB_IMAGE is the image ID $image (./lorehub upgrade pins .env to the image it verified). Name the new build: LOREHUB_IMAGE=lorehub:<version> deploy/container/build.sh" >&2; exit 1 ;;
esac

if [ -n "$(git status --porcelain)" ]; then
  echo "build: note: uncommitted changes and untracked files are not built; the image is exactly HEAD ($revision)" >&2
fi

context=$(mktemp -d "${TMPDIR:-/tmp}/lorehub-build.XXXXXX")
trap 'rm -rf "$context"' EXIT INT TERM
git archive --format=tar HEAD | tar -x -C "$context"
printf '%s\n' "$revision" > "$context/.lorehub-build-context"

echo "build: $image from HEAD $revision (processor version $version), staged context $(du -sh "$context" | cut -f1)"
docker build --platform linux/amd64 \
  --build-arg "LOREHUB_PROCESSOR_VERSION=$version" \
  --build-arg "LOREHUB_REVISION=$revision" \
  -t "$image" "$@" "$context"
docker image inspect "$image" --format "build: $image is {{.Id}} (processor version {{index .Config.Labels \"io.lorehub.processor-version\"}}, revision {{index .Config.Labels \"org.opencontainers.image.revision\"}})"
