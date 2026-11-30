# LoreHub
Github clone that uses Epic Games' open-source lore version control. With added support for diffing binary files so PRs and commits don't just say binary file changed lol.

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

`npm run diff -- --json <before> <after>` prints the same changes as
structured JSON, with a `status` of `ok`, `partial`, `unsupported` or `error`.
An asset type it can't read is reported as unsupported, never as
"No changes". `npm run diff -- snapshot <file.uasset>` prints the normalized
snapshot the diff is computed from. The format is described in
[docs/mcp-research.md §3–4](docs/mcp-research.md#4-diff-output).

Requires Node 22.6 or newer; there are no runtime dependencies.
`npm test` runs the tests and `npm run typecheck` checks types (`npm install`
first, for TypeScript).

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
[vendor/uassets/README.md](vendor/uassets/README.md).
