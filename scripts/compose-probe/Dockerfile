# Feasibility probe only (docs/design/docker-compose-distribution.md): not the distribution.
# One LoreHub image for the API (with the web build), the runner, the issuer and the CLI tools.
FROM node:22.23.5-trixie-slim AS build
WORKDIR /src
COPY . .
RUN npm ci --ignore-scripts --no-audit --no-fund && npm run web:build

FROM node:22.23.5-trixie-slim
WORKDIR /opt/lorehub/app
COPY . .
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --from=build /src/apps/web/dist apps/web/dist
RUN groupadd -g 10001 lorehub && useradd -u 10001 -g 10001 -M -d /var/lib/lorehub -s /usr/sbin/nologin lorehub \
 && groupadd -g 10002 lorehub-runner && useradd -u 10002 -g 10002 -M -d /var/lib/lorehub-runner -s /usr/sbin/nologin lorehub-runner \
 && install -d -m 0700 -o 10001 -g 10001 /var/lib/lorehub \
 && install -d -m 0700 -o 10002 -g 10002 /var/lib/lorehub-runner
ARG LOREHUB_REVISION=unknown
LABEL org.opencontainers.image.revision=$LOREHUB_REVISION org.opencontainers.image.licenses=AGPL-3.0-only
USER 10001:10001
