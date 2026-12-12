# Compose feasibility probe (disposable)

These files are the probe behind
[docs/design/docker-compose-distribution.md](../../docs/design/docker-compose-distribution.md)
§16. **They are not the distribution.** Nothing installs, runs or tests them, and nothing in the
application refers to them. They use throwaway keys and tokens and synthetic data only: the
committed Godot fixtures in `packages/godot-diff/test/fixtures/`.

| File | Role |
|---|---|
| `Dockerfile` | One LoreHub image: API with the web build, runner, issuer, CLI |
| `compose.yaml` | `net` (namespace holder), `issuer`, `lore` (Epic's image, pinned), `api`, `runner`, `local-access` (profile `local`) |
| `setup.sh` | Directories with owners and modes; private CA and Lore certificate; issuer keys and tokens through the unchanged `scripts/ops/lore-token.ts`; configurations |
| `seed.ts` | Creates repository `probe` and pushes fixture revisions from the host network, through the published 41337/tcp+udp |
| `forward.mjs` | The `local-access` TCP forwarder |
| `build.sh` | Makes a **new** probe directory (the path you give, which must not exist, or a fresh `mktemp -d`), unpacks `src.tar` into it and builds the image. Never deletes anything |
| `checks.sh` | The second round of checks: push after `down`/`up`, API-only recreate, isolation and limits, backup, Lore stop and start. Each intended result is an assertion; it exits 1 if any fails. `observe:` lines are printed, not asserted |

How to run it (root, Docker Engine and Compose v2):
1. `git archive -o src.tar <commit>` next to these files, then `sh build.sh [<new directory>]`.
   It prints the probe directory; the steps below run in it.
2. `sh setup.sh`.
3. `docker compose up -d net issuer lore api`, and `docker compose --profile local up -d
   local-access`.
4. `docker compose exec -T api node --experimental-strip-types apps/cli/src/lorehub-admin.ts
   runner add runner-1 --servers main`. Write the printed token to
   `secrets/runner/runner.token`, 0600, owner 10002.
5. `docker compose up -d runner`.
6. Push with `seed.ts` (`create`, then `clone` into `/seedwork/wc`, then `push`):

   ```sh
   docker run --rm -u 0 --network host -e HOME=/seedwork/home -e SSL_CERT_FILE=/run/seed/ca.pem \
     -v $PWD/secrets/seed:/run/seed:ro -v $PWD/seedwork:/seedwork -v $PWD/seed.ts:/probe/seed.ts:ro \
     lorehub-probe:dev node --experimental-strip-types /probe/seed.ts \
     create|clone|push <dir> <fixture>
   ```
7. `sh checks.sh <probe directory>`.
8. Clean up: `docker compose --profile local down --rmi all` in the probe directory, then remove
   the directory yourself. The `lorehub-probe:dev` tag is reused by every build, and
   `compose.yaml` fixes the project name `lhprobe`: run one probe at a time.

**Record of the reviewed run.** The results in the design document (§16) came from the first
version of these scripts, which built in a fixed directory and printed its checks without
asserting them; they are author-reported observations. After review (F139), `build.sh` and
`checks.sh` were corrected as described above. The corrected scripts were checked for syntax
(`dash -n`), refusal of existing paths, links and foreign directories, and failure exit codes;
the full probe was **not** run again.
