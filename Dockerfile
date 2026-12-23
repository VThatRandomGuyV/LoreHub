# LoreHub image: the API (with the web build), the runner, the builder and its engine process, the
# issuer, local-access and the CLI tools, one image with several entry points
# (docs/operations-compose.md; design docs/design/docker-compose-distribution.md §6). It holds no
# game engine (docs/builds.md). AGPL-3.0-only; the image holds the complete source it runs.
#
# Build it with deploy/container/build.sh, never `docker build .` in a checkout (F141). The script:
# - builds from a staged copy of the committed tree (`git archive HEAD`), so untracked files,
#   uncommitted changes, local data, secrets and backups can't enter the context; it writes the
#   .lorehub-build-context marker there, and both stages fail without it, before copying anything;
# - reads PROCESSOR_VERSION from the source and passes it as LOREHUB_PROCESSOR_VERSION. The build
#   fails if the two differ, so the image's io.lorehub.processor-version label is never
#   hand-written.
#
# linux/amd64 only (OD-4): Epic publishes no baseline arm64 Lore server.
ARG NODE_IMAGE=node:22.23.5-trixie-slim@sha256:f0960f8dc047f358e3fb428f36ccba21732194fa5f0cac849f401e63e62fb9e6

# ---- Build: every workspace's dependencies, then the static web bundle ----
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY .lorehub-build-context /tmp/
COPY . .
RUN npm ci --ignore-scripts --no-audit --no-fund && npm run web:build

# ---- Runtime: server workspaces' production dependencies only, plus the web bundle ----
FROM ${NODE_IMAGE}
WORKDIR /opt/lorehub/app
COPY .lorehub-build-context /tmp/
COPY . .
# No dependency needs an install script (design §17). The web workspace's runtime dependencies
# (React, Primer) are not installed: the API serves its bundle as static files.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
      --workspace=@lorehub/api --workspace=@lorehub/runner --workspace=@lorehub/builder --workspace=@lorehub/cli \
 && npm cache clean --force \
 && rm -rf /root/.npm
COPY --from=build /src/apps/web/dist apps/web/dist

# Fixed service UIDs (design §8): host UIDs too, as there is no user namespace remapping.
# 10004 is Lore's, in Epic's image. No login shells.
RUN set -eu; \
    for u in 10001:lorehub:/var/lib/lorehub 10002:lorehub-runner:/var/lib/lorehub-runner \
             10003:lorehub-issuer:/nonexistent 10005:lorehub-access:/nonexistent \
             10006:lorehub-ingress:/nonexistent 10007:lorehub-builder:/var/lib/lorehub-builder; do \
      id=${u%%:*}; rest=${u#*:}; name=${rest%%:*}; home=${rest#*:}; \
      groupadd -g "$id" "$name"; useradd -u "$id" -g "$id" -M -d "$home" -s /usr/sbin/nologin "$name"; \
    done; \
    install -d -m 0700 -o 10001 -g 10001 /var/lib/lorehub; \
    install -d -m 0700 -o 10002 -g 10002 /var/lib/lorehub-runner; \
    install -d -m 0700 -o 10006 -g 10006 /run/lorehub-ingress; \
    install -d -m 0700 -o 10007 -g 10007 /var/lib/lorehub-builder

# Processor-version identity: the label comes from the code. The build argument must equal the
# constant the image itself exports, or the build fails.
ARG LOREHUB_PROCESSOR_VERSION=
ARG LOREHUB_REVISION=unknown
RUN [ -n "$LOREHUB_PROCESSOR_VERSION" ] || { echo "build with deploy/container/build.sh (LOREHUB_PROCESSOR_VERSION is not set)" >&2; exit 1; }; \
    node --experimental-strip-types --no-warnings --input-type=module -e " \
      const { PROCESSOR_VERSION } = await import('/opt/lorehub/app/packages/report-store/src/key.ts'); \
      if (PROCESSOR_VERSION !== process.env.LOREHUB_PROCESSOR_VERSION) { \
        console.error('processor version: the source says ' + PROCESSOR_VERSION + ', the build argument ' + process.env.LOREHUB_PROCESSOR_VERSION); \
        process.exit(1); \
      }"
LABEL org.opencontainers.image.title="LoreHub" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/VThatRandomGuyV/LoreHub" \
      org.opencontainers.image.revision="${LOREHUB_REVISION}" \
      io.lorehub.processor-version="${LOREHUB_PROCESSOR_VERSION}"

ENV NODE_ENV=production
USER 10001:10001
ENTRYPOINT ["node", "--experimental-strip-types", "--no-warnings", "/opt/lorehub/app/deploy/container/entrypoint.ts"]
CMD ["api"]
