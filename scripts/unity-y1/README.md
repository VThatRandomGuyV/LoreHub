# Track Y1 research tools (Unity)

Research and feasibility material for
[docs/design/unity-diff-research.md](../../docs/design/unity-diff-research.md). Nothing here
is imported by a package, registered as a handler, or run by `npm test`.

| Path | What it is |
|---|---|
| `generator/Assets/Y1/` | Unity editor generator plus two small runtime scripts. Original code |
| `analyze.ts` | Lists the documents (fileIDs) that appear, disappear or change class between consecutive snapshots. Reads headers only |
| `prototype/subset.ts` | Feasibility prototype of a Unity YAML subset reader. Not a base for production code (research section 9.2.6) |
| `prototype/check.ts` | Checks the prototype against the snapshots using oracles that do not come from the reader. A missing step, file or `.meta`, a missing `snapshot` line or a `REFUSED` step fails the check |
| `prototype/controls.ts` | Negative controls: corrupts temporary copies of the snapshots, or injects reader faults, and requires `check.ts` to fail for each one with the expected message |
| `library-probe/probe.mjs`, `library-probe/real.mjs` | eemeli/yaml and js-yaml on Unity's quirks (synthetic probes) and on the snapshots. They load the libraries from a directory given as an argument; neither is a LoreHub dependency |

## Editor and provenance

- **Editor:** Unity 6000.3.19f1 (revision 7689f4515d75), Windows, from Unity Hub, under the
  owner's existing licence.
- **Project:** created with `-createProject` and default settings. Asset serialization was
  Force Text (`m_SerializationMode: 2`), with visible meta files.
- **Content:** every generated file is made by the generator from original content. No Unity
  sample or Asset Store content is involved. The files reference built-in resources only by
  id (for example the `Sprites/Default` shader).
- **Committed in Y2:** the files of one run are the `unity-diff` test fixtures (owner decision Y-D7),
  [packages/unity-diff/test/fixtures/unity-6000.3.19f1](../../packages/unity-diff/test/fixtures/README.md).

## Running

```sh
# 1. a scratch project, outside the repository
Unity -batchmode -nographics -quit -createProject <dir>/UnityY1 -logFile create.log
# 2. copy generator/Assets/Y1 into <dir>/UnityY1/Assets/
# 3. base plan (one editor session), then a resave in a second session
LOREHUB_OUT=<out> Unity -batchmode -nographics -projectPath <dir>/UnityY1 \
  -executeMethod LoreHubY1Generator.Base -quit -logFile base.log
LOREHUB_OUT=<out> Unity -batchmode -nographics -projectPath <dir>/UnityY1 \
  -executeMethod LoreHubY1Generator.Resave -quit -logFile resave.log
# 4. analysis (Node >= 22.13)
node scripts/unity-y1/analyze.ts <out>
node scripts/unity-y1/prototype/check.ts <out>      # exit 0 only if every check passes
node scripts/unity-y1/prototype/controls.ts <out>   # exit 0 only if every control is detected
# library probes: install yaml@2.9.1 and js-yaml@5.6.0 into a separate scratch directory
# (npm install --ignore-scripts), then
node scripts/unity-y1/library-probe/probe.mjs <deps dir>
node scripts/unity-y1/library-probe/real.mjs <deps dir> <out>/04-props/Data.asset <out>/07-instance-edits/Main.unity
```

`<out>/<step>/` holds a copy of every `.unity`, `.prefab`, `.mat`, `.asset` and `.meta` file
after that step, and `<out>/steps.log` records the editor version and every step. A step the
editor refuses is logged `REFUSED` rather than stopping the generator, and `check.ts` then
fails. None were refused with 6000.3.19f1. fileIDs and guids are random per run, so a new run gives different ids with the
same structure.

Steps: `00-created`, `01-resave`, `02-rename`, `03-reparent`, `04-props`, `05-components`,
`06-instances`, `07-instance-edits`, `08-stripped`, `09-variant`, `10-variant-edit`,
`11a-source-edit`, `11b-scene-resave-after-source-edit`, `12-reorder`,
`13-revert-rename-instance`, `14-delete`, and `20-session2-resave` (second session).
