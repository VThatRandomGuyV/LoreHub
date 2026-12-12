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
| `build.sh` | Unpacks a `git archive` (`src.tar`) next to it into `/root/lhprobe` and builds the image |
| `checks.sh` | The second round of checks: push after restart, API-only recreate, isolation, backup, Lore stop and start |

How it was run (root, Docker Engine and Compose v2, a disposable directory):
1. `git archive -o src.tar <commit>`, then `sh build.sh`.
2. `cd /root/lhprobe && sh setup.sh`.
3. `docker compose up -d net issuer lore api`.
4. `docker compose exec -T api node --experimental-strip-types apps/cli/src/lorehub-admin.ts
   runner add runner-1 --servers main`. Write the printed token to
   `secrets/runner/runner.token`, 0600, owner 10002.
5. `docker compose up -d runner`.
6. Push with `seed.ts`:

   ```sh
   docker run --rm -u 0 --network host -e HOME=/seedwork/home -e SSL_CERT_FILE=/run/seed/ca.pem \
     -v $PWD/secrets/seed:/run/seed:ro -v $PWD/seedwork:/seedwork -v $PWD/seed.ts:/probe/seed.ts:ro \
     lorehub-probe:dev node --experimental-strip-types /probe/seed.ts \
     create|clone|push <dir> <fixture>
   ```
7. `sh checks.sh`.

The results, including what failed (stale locks after an unclean stop, CRLF scripts from a
Windows checkout, namespace splits), are in the design document.
