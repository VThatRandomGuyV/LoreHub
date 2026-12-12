#!/bin/sh
P=$(cd "$(dirname "$0")" && pwd)
rm -rf /root/lhprobe && mkdir -p /root/lhprobe/ctx && cd /root/lhprobe
tar -xf "$P/src.tar" -C ctx
cp "$P/Dockerfile" ctx/Dockerfile
cp "$P/compose.yaml" "$P/forward.mjs" "$P/seed.ts" "$P/setup.sh" .
sed -i 's/\r$//' setup.sh compose.yaml ctx/Dockerfile
start=$(date +%s)
DOCKER_BUILDKIT=1 docker build --progress=plain --build-arg LOREHUB_REVISION=3d6b6ab -t lorehub-probe:dev ctx > build.log 2>&1
echo "build=$? secs=$(( $(date +%s) - start ))"
tail -4 build.log
docker image inspect lorehub-probe:dev --format 'size={{.Size}}'
