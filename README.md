# LoreHub

A self-hosted web app for [Lore](https://lore.org), Epic Games' open-source version control system.
Think of a small GitHub for Lore repositories that can read game files: it shows what changed inside a
scene, prefab or Blueprint, not just "binary file changed".

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/review-dark.png">
  <img alt="A revision in LoreHub: the changed files on the left, and on the right the old and new values of project settings and of nodes in a Godot scene" src="docs/images/readme/review-light.png">
</picture>

> [!NOTE]
> LoreHub is an unofficial community project. It is not made, endorsed or supported by Epic Games.
> For Lore itself, see [Lore's official links](#lores-official-links).

## What it does

- **Browse Lore repositories:** files, branches, commits, and the history of one file or folder.
- **Review game changes:** old and new values for each object, for Unreal, Unity and Godot. It reads
  the files directly, so it needs no editor and no AI. Blueprint graphs are drawn before and after.
- **Say what it could not read:** a file that was compared only in part, or not at all, is marked.
- **Build games (optional):** export a Godot game for Windows, Linux or the Web from a revision, and
  keep the last package that worked. See [docs/builds.md](docs/builds.md).
- **Answer your AI client (optional):** a read-only MCP endpoint, off by default, searches changes
  across history. See [docs/mcp.md](docs/mcp.md).
- **Import from Git:** copy one branch's history into a new Lore repository. See
  [docs/git-import.md](docs/git-import.md).

## Engine support

| Engine | Files | Good to know |
|---|---|---|
| Unreal | `.uasset`, `.umap`, `Config/*.ini` | Assets saved by UE 5.4 to 5.8, checked most with 5.8.4. Blueprints, Widget Blueprints and Blackboards are read in detail. Other assets, levels included, get a generic comparison. Cooked assets are not read. [Details](docs/format-support.md) · [config files](docs/unreal-config-diff.md) |
| Unity | `.unity`, `.prefab`, `.asset`, `.mat`, `.anim`, `.controller` | Files saved as text (Force Text). Verified with Unity 6000.3.19f1 only. [Details](docs/unity-diff.md) |
| Godot | `.tscn`, `.tres`, `project.godot` | Godot 4 text files. Binary `.scn` and `.res` files, and scenes and resources from Godot 3, are not read. [Details](docs/godot-diff.md) |

Scripts and other text files get an ordinary text diff.

## Status

LoreHub is under active development and has no release yet, so run it from `main` and expect changes.
It is made for small teams that host it themselves. It uses Lore 0.16.0, and Lore is itself pre-1.0.

Found a bug, or a file it reads wrongly? Please
[open an issue](https://github.com/VThatRandomGuyV/LoreHub/issues). Say which engine version saved the
file, and attach only files you may share publicly.

## Try it on your machine

You need [Node](https://nodejs.org) 22.13 or newer (the latest 22.x is recommended) on Windows x64,
Linux, or a Mac with Apple silicon.

**1. Have a Lore server with a repository.** If you have none, Epic's
[quickstart](https://epicgames.github.io/lore/tutorials/quickstart/) installs Lore, starts a local
server on port 41337 and creates `my-project`. That server keeps its data in a temporary folder.

**2. Get LoreHub and build the web app:**

```sh
git clone https://github.com/VThatRandomGuyV/LoreHub.git
cd LoreHub
npm install
npm run web:build
```

**3. Add the two configuration files** from [Turn on reports](#turn-on-reports), with your server's
address and your repository's name.

**4. Start it,** then open <http://127.0.0.1:4300/>:

```sh
# Linux, macOS, Git Bash
LOREHUB_CONFIG=lorehub.config.json npm run api
```

```powershell
# PowerShell
$env:LOREHUB_CONFIG = "lorehub.config.json"; npm run api
```

This setup has no sign-in. It listens on your own machine only, runs under your own account, and is
meant for private use.

### Turn on reports

Reports say what changed inside each asset. Without the `processing` section below you can still
browse, but every revision says "No semantic report for this revision".

1. Save this as `lorehub.config.json` in the LoreHub folder, with your Lore server's address, your
   repository's name and its branch. Git ignores both files.

   ```json
   {
     "listen": { "host": "127.0.0.1", "port": 4300 },
     "dataDir": ".lorehub-data",
     "reportsDir": ".lorehub-reports",
     "auth": { "mode": "development" },
     "servers": [{ "id": "local", "label": "Local Lore", "url": "lore://127.0.0.1:41337" }],
     "processing": {
       "runner": { "port": 4301, "supervise": { "config": "runner.config.json" } },
       "admin": { "port": 4302 },
       "discovery": { "targets": [{ "server": "local", "repository": "my-project", "branches": ["main"] }] }
     }
   }
   ```

2. Save this beside it as `runner.config.json`, with the same server address:

   ```json
   { "workRoot": ".lorehub-runner", "servers": [{ "url": "lore://127.0.0.1:41337" }] }
   ```

3. Start LoreHub, or restart it. It makes a report for the branch's newest revision, then checks every
   minute for new ones. For an older revision, give its full hash while LoreHub is running, with
   `LOREHUB_CONFIG` set as above:

   ```sh
   LOREHUB_CONFIG=lorehub.config.json npm run admin -- enqueue local my-project <revision hash>
   ```

If the start is refused because "the data directory is accessible to other users", an older
LoreHub created it: run `chmod 700 .lorehub-data` once. In WSL, keep the checkout in the Linux file
system (such as `~/LoreHub`): folders under `/mnt/c` stay open to other users whatever `chmod` says.

The settings are explained in [docs/processing.md](docs/processing.md),
[docs/runner.md](docs/runner.md) and [docs/discovery.md](docs/discovery.md).

## Run it for a team

Use one Linux x86-64 server. Docker Compose is the way to start: it runs LoreHub together with Epic's
official Lore server image, and people sign in through Cloudflare Access. Follow
[docs/operations-compose.md](docs/operations-compose.md). There is also a systemd installation
([docs/operations.md](docs/operations.md)).

LoreHub's permissions decide who sees a repository in LoreHub. They do not limit what a Lore token can
reach on the Lore server; see [docs/access-control.md](docs/access-control.md).

## Command-line tools

The differs also work without a server. `npm run diff` compares two files and prints one line per
change. With two test files from this repository (some lines left out):

```console
$ F=packages/godot-diff/test/fixtures/godot-4.6.3
$ npm run diff -- $F/main-01.tscn $F/main-05-props-signal.tscn
node Player: position Vector2(64, 32) → Vector2(80, 32)
node ScoreLabel: renamed from Score
node Sprite: moved from Player to Main
```

- `npm run diff -- --json <before> <after>` prints the same changes as JSON, with a `status` of `ok`,
  `partial`, `unsupported` or `error`. A file it can't read is never reported as "No changes".
- `npm run diff -- snapshot <file.uasset>` prints the snapshot an Unreal diff is computed from. The
  format is in [docs/mcp-research.md](docs/mcp-research.md#4-diff-output).
- `npm run lore -- report --url lore://127.0.0.1:41337/my-project --revision main@2` prints a JSON
  report of one Lore revision: each changed file, and what changed inside it
  ([docs/lore-integration.md](docs/lore-integration.md)). With `--store`, it goes to a report store
  instead ([docs/report-generator.md](docs/report-generator.md)).
- `npm run git-import` copies a Git branch's history into Lore ([docs/git-import.md](docs/git-import.md)).
- `npm run admin` manages a running LoreHub ([docs/processing.md](docs/processing.md)).

## Working on LoreHub

An npm workspaces monorepo in TypeScript. `npm test` runs the tests and `npm run typecheck` checks
types. Your own `.uasset` files for testing go in `samples/`, which Git ignores; tests that need a
missing sample are skipped.

| Path | What |
|---|---|
| `packages/core` | Shared contracts: file changes, the file handler interface, the commit report. |
| `packages/uasset-diff`, `packages/unreal-config-diff`, `packages/unity-diff`, `packages/godot-diff` | The differs. Each is standalone: no editor, no Lore, no network. |
| `packages/lore-client` | Reads Lore through Epic's official JavaScript SDK. The only code that knows Lore's API. |
| `packages/git-import` | Imports one Git branch's first-parent history into a new Lore repository. |
| `packages/report-store` | The stored report contract: layout, checks, validation. |
| `packages/jobs`, `packages/jobs-sqlite` | The queue of reports to make, and its SQLite store ([docs/jobs.md](docs/jobs.md)). |
| `packages/api-types` | The browser API's JSON contract (types only). |
| `packages/builds` | The rules of game builds ([docs/builds.md](docs/builds.md)). |
| `apps/api` | The browser API ([docs/browser-api.md](docs/browser-api.md)). It also serves the web app. |
| `apps/web` | The web app ([docs/web-app.md](docs/web-app.md)). |
| `apps/runner` | Makes the reports in separate, bounded worker processes ([docs/runner.md](docs/runner.md)). |
| `apps/builder` | Checks a revision out and runs the game engine in a separate process ([docs/builds.md](docs/builds.md)). |
| `apps/cli` | `lorehub-diff`, `lorehub-lore`, `lorehub-admin` and `lorehub-git-import`. |
| `compose.yaml`, `compose.builds.yaml`, `Dockerfile`, `lorehub`, `deploy/` | The Docker Compose and systemd installations. |
| `scripts/` | Development and operations scripts. |
| `docs/` | Design notes, format support and operating guides. |

## Lore's official links

These belong to Epic Games. Please send questions about LoreHub to
[LoreHub's issues](https://github.com/VThatRandomGuyV/LoreHub/issues) instead.

- Website: [lore.org](https://lore.org)
- Source, server and CLI: [EpicGames/lore](https://github.com/EpicGames/lore)
- Documentation: [epicgames.github.io/lore](https://epicgames.github.io/lore/)
- Community: [the official Lore Discord](https://discord.gg/E4SFJKRPbg)
- The SDK that LoreHub uses: [EpicGames/lore-js](https://github.com/EpicGames/lore-js)

## License and credits

LoreHub is licensed under [AGPL-3.0-only](LICENSE). The `.uasset` table parser is vendored from
[uassets](https://github.com/1danielcoelho/uassets) (MIT;
[details](packages/uasset-diff/vendor/uassets/README.md)), and Blueprint graphs are drawn with a
vendored copy of ueblueprint ([notice](apps/web/vendor/ueblueprint/NOTICE.md)). Lore, Unreal Engine,
Unity and Godot are the names and trademarks of their owners.
