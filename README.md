# LoreHub
Github clone that uses Epic Games' open-source lore version control. With added support for diffing binary files so PRs and commits don't just say binary file changed lol.

## Layout

An npm workspaces monorepo:

| Path | What |
|---|---|
| `packages/core` | Shared contracts: file changes, the file handler interface, the commit report. |
| `packages/uasset-diff` | The `.uasset` differ. Standalone: no editor, no Lore, no network. |
| `packages/godot-diff` | The Godot `.tscn` / `.tres` differ ([docs/godot-diff.md](docs/godot-diff.md)). Standalone, like the `.uasset` differ. |
| `packages/unity-diff` | The Unity text-serialized `.unity` / `.prefab` / `.asset` / `.mat` / `.anim` / `.controller` differ ([docs/unity-diff.md](docs/unity-diff.md)). Standalone, like the others. |
| `packages/unreal-config-diff` | The Unreal config file (`Config/*.ini`) differ ([docs/unreal-config-diff.md](docs/unreal-config-diff.md)). Standalone, like the others. |
| `packages/lore-client` | Reads a Lore revision's changed files through Epic's official Lore SDK. |
| `packages/git-import` | Imports one Git branch's first-parent history into a new Lore repository (`lorehub-git-import`, [docs/git-import.md](docs/git-import.md)). |
| `packages/report-store` | The stored semantic report contract (store layout, checks, validation). |
| `packages/api-types` | The browser API's JSON contract (types only). |
| `packages/builds` | The rules of game builds: recipes, states, retention, the builder protocol ([docs/builds.md](docs/builds.md)). |
| `apps/api` | The read-only browser API (`docs/browser-api.md`); also serves the web app. |
| `apps/web` | The repository browser web app (`docs/web-app.md`). |
| `apps/builder` | Builds games: checks a revision out and runs the game engine in a separate, isolated process ([docs/builds.md](docs/builds.md)). |
| `apps/cli` | `lorehub-diff`, `lorehub-lore`, `lorehub-admin` and `lorehub-git-import`. |
| `scripts/` | Development scripts (seeding a Lore test repository, building a Git import demo repository); `scripts/ops/` operations tools. |
| `Dockerfile`, `compose.yaml`, `deploy/container/`, `lorehub` | The single-host Docker Compose distribution and its installation helper (`./lorehub setup`, `mint-token`, `admin`, `unlock`; [docs/operations-compose.md](docs/operations-compose.md)). `deploy/systemd/` is the systemd installation ([docs/operations.md](docs/operations.md)). `compose.builds.yaml` adds the builder. |
| `docs/` | Design notes, format support, the Lore integration. |

Requires Node 22.13 or newer (for `node:sqlite`, used by the job store; see
[docs/jobs-sqlite.md](docs/jobs-sqlite.md)); the latest 22.x patch release is
recommended. Run
`npm install` first. `npm test` runs the tests and `npm run typecheck` checks
types.

## Repository browser (private, loopback only)

```sh
cp apps/api/lorehub.config.example.json lorehub.config.json   # set your Lore server; git-ignored
npm run web:build
LOREHUB_CONFIG=lorehub.config.json npm run api                # open http://127.0.0.1:4300/
```

There is no authentication: the API and the dev server listen on loopback only.
See `docs/web-app.md` and `docs/browser-api.md`.

### Turn on reports

With only the steps above, every revision says "No semantic report for this revision". LoreHub
makes the reports, which say what changed inside each asset, once processing is configured.

1. Make `lorehub.config.json` look like this, with your Lore server's address, your repository's
   name and its branch:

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
       "discovery": { "targets": [{ "server": "local", "repository": "my-game", "branches": ["main"] }] }
     }
   }
   ```

2. Save this beside it as `runner.config.json`, with the same server address:

   ```json
   { "workRoot": ".lorehub-runner", "servers": [{ "url": "lore://127.0.0.1:41337" }] }
   ```

3. Start the API again. It makes a report for the branch's newest revision, then checks every
   minute for new ones. For an older revision, give its full hash:

   ```sh
   LOREHUB_CONFIG=lorehub.config.json npm run admin -- enqueue local my-game <revision hash>
   ```

If the start is refused because "the data directory is accessible to other users", an older
LoreHub created it: run `chmod 700 .lorehub-data` once. In WSL, keep the checkout in the Linux file
system (such as `~/LoreHub`): folders under `/mnt/c` stay open to other users whatever `chmod` says.

This runs everything under your own account and is meant for private use on one machine. To install
LoreHub on a server, see [docs/operations-compose.md](docs/operations-compose.md) (Docker Compose) or
[docs/operations.md](docs/operations.md) (systemd). The settings are explained in
[docs/processing.md](docs/processing.md), [docs/runner.md](docs/runner.md) and
[docs/discovery.md](docs/discovery.md).

## `lorehub-diff` (spike)

A deterministic CLI that diffs two versions of an Unreal `.uasset` (UE 5.8.4
Blueprints and Blackboards). It needs no editor and no LLM, and prints one
line per change:

```
$ npm run diff -- samples/BB_AI_Base-Before.uasset samples/BB_AI_Base-After.uasset
Key renamed: HasLineOfSight → JohnPORK (Bool)

$ npm run diff -- samples/BP_AIBaseController-Before.uasset samples/BP_AIBaseController-After.uasset
Node removed: Branch [1408,480] (EventGraph, 3 links)
```

Godot text scenes and resources (`.tscn`, `.tres`) go to the Godot differ:
`npm run diff -- before.tscn after.tscn`. See [docs/godot-diff.md](docs/godot-diff.md).
Unity scenes, prefabs, assets, materials, animation clips and animator controllers saved as text
(`.unity`, `.prefab`, `.asset`, `.mat`, `.anim`, `.controller`) go to the Unity differ: `npm run diff -- before.unity after.unity`. Only Unity
6000.3.19f1 files were verified; see [docs/unity-diff.md](docs/unity-diff.md).
Unreal config files (`.ini`) go to the config differ: `npm run diff -- before.ini after.ini`.
See [docs/unreal-config-diff.md](docs/unreal-config-diff.md).

`npm run diff -- --json <before> <after>` prints the same changes as
structured JSON, with a `status` of `ok`, `partial`, `unsupported` or `error`.
An asset type it can't read is reported as unsupported, never as
"No changes". `npm run diff -- snapshot <file.uasset>` prints the normalized
snapshot the diff is computed from. The format is described in
[docs/mcp-research.md §3–4](docs/mcp-research.md#4-diff-output).

Sample `.uasset` files go in `samples/`. That folder is git-ignored, so test
assets stay local. Tests that need a sample are skipped when it's missing,
and the synthetic tests always run.

Renames are detected by GUID (variables, components, graphs, nodes) or by the
Blackboard key's type subobject, never by name, so a rename is not reported
as remove + add. Research and design notes: [docs/mcp-research.md](docs/mcp-research.md).
Supported formats, version assumptions and known limitations:
[docs/format-support.md](docs/format-support.md).
The `.uasset` table parser is vendored from
[uassets](https://github.com/1danielcoelho/uassets) (MIT); see
[packages/uasset-diff/vendor/uassets/README.md](packages/uasset-diff/vendor/uassets/README.md).

## `lorehub-lore` (spike)

A JSON commit report for one revision of a Lore repository: each changed file,
whether it was added, removed, modified, moved or copied, and, for `.uasset`
files, the structured diff from `lorehub-diff`.

```
$ npm run lore -- report --url lore://127.0.0.1:41337/lorehub-test --revision main@2
```

It talks to Lore only through Epic's official SDK (`@lore-vcs/sdk`, pinned to
0.16.0). The Lore APIs used, the version assumptions and the limitations are
in [docs/lore-integration.md](docs/lore-integration.md).

With `--store <directory> --repository-id <id> --revision <full hash>`, the
report is generated in a separate, bounded worker process and published to a
report store; see [docs/report-generator.md](docs/report-generator.md). The API
looks stored reports up ([docs/report-api.md](docs/report-api.md)), and the
revision page shows them ([docs/revision-report.md](docs/revision-report.md)).

An optional, read-only MCP endpoint (off by default) lets a person's own AI
client, such as Claude Code, list revisions and search the stored semantic
changes across history; see [docs/mcp.md](docs/mcp.md).

## Game builds

LoreHub can build a Godot game for Windows, Linux or the Web from a Lore revision, on your own
machine, and keep the package with its log. Builds are off by default; you turn them on, supply the
engine, and choose which repository and branch may be built, with `lorehub-admin`. People who can read
the repository see its builds in the browser and, if you allow it, download the packages. Its owners
can start builds of the branch you chose and, if you allow it, set up what is built there. Unity 6
games can be built as an experiment, without isolation, on a development builder only. See
[docs/builds.md](docs/builds.md).
