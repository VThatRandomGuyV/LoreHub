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
| `build.sh` | Makes a **new** probe directory (the path you give, which must not exist, or a fresh `mktemp -d`), assigns it a unique Compose project and image tag `lhprobe-<random>` (recorded in `.lhprobe` and `.env`), unpacks `src.tar` into it and builds `lorehub-probe:<project>`. Never deletes anything |
| `checks.sh` | The second round of checks: push after `down`/`up`, API-only recreate, isolation and limits, backup, Lore stop and start. It acts only on the directory's own project. It refuses (exit 2, nothing changed) unless that project runs from that directory and owns every published probe port, and it refuses to start again if anything else took a port while it was down. Each intended result is an assertion; it exits 1 if any fails. `observe:` lines are printed, not asserted |

**Project identity.** Every probe directory is its own Compose project. Every command below names
it explicitly, so no command can reach another probe's containers. Set these once, in the probe
directory:

```sh
D=$(pwd -P)                 # the probe directory printed by build.sh, as an absolute path
P=$(cat "$D/.lhprobe")      # its project name, lhprobe-<random>
dc() { docker compose -p "$P" --project-directory "$D" "$@"; }
```

The host ports are fixed: Lore 41337 tcp+udp and 41339, and the browser on 4300, which the API's
Host check needs. So only one probe can run at a time. `setup.sh` and `checks.sh` refuse ports
that something else holds; they never stop it.

How to run it (root, Docker Engine and Compose v2):
1. `git archive -o src.tar <commit>` next to these files, then `sh build.sh [<new directory>]`.
   It prints the probe directory and its project; set `D`, `P` and `dc` as above.
2. `sh "$D/setup.sh"`. It refuses a directory that is already set up, or busy host ports.
3. `dc up -d net issuer lore api`, then `dc --profile local up -d local-access`.
4. `dc exec -T api node --experimental-strip-types apps/cli/src/lorehub-admin.ts runner add
   runner-1 --servers main`. Write the printed token to `"$D/secrets/runner/runner.token"`,
   0600, owner 10002.
5. `dc up -d runner`.
6. Push with `seed.ts` (`create`, then `clone` into `/seedwork/wc`, then `push`):

   ```sh
   docker run --rm -u 0 --network host -e HOME=/seedwork/home -e SSL_CERT_FILE=/run/seed/ca.pem \
     -v "$D/secrets/seed:/run/seed:ro" -v "$D/seedwork:/seedwork" -v "$D/seed.ts:/probe/seed.ts:ro" \
     "lorehub-probe:$P" node --experimental-strip-types /probe/seed.ts \
     create|clone|push <dir> <fixture>
   ```
7. `sh "$D/checks.sh" "$D"`.
8. Clean up: `dc --profile local down`, then `docker image rm "lorehub-probe:$P"` (that
   project's tag only), then remove the directory yourself.

**Record of the reviewed run.** The results in the design document (§16) came from the first
version of these scripts. That version built in a fixed directory under a fixed project name
and printed its checks without asserting them, so the results are author-reported observations.
After review (F139), the scripts were corrected as described above:
- a new directory per probe;
- a unique project and image tag per directory, used by every command;
- refusal of foreign projects and busy ports;
- absolute paths and quoted bind arguments;
- asserted checks.

The corrected scripts were checked for syntax (`dash -n`) and for their refusal and exit-code
paths without Docker. The full probe was **not** run again.
