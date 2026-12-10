# Graph visualization prototype (not production code)

Throwaway feasibility code for [docs/design/blueprint-graph-visualization.md](../../docs/design/blueprint-graph-visualization.md).
Nothing in the repository imports it, and it adds no dependency.

| File | Role |
|---|---|
| `t3d.ts` | Snapshot graph → Unreal clipboard text (T3D) |
| `overlay.ts` | Report change events → per-side node/wire highlights; layout-only moves from positions |
| `page.ts` | Writes a before/after review page (`index.html`, `data.json`) rendered by ueblueprint |
| `synth.mjs` | Original synthetic N-node snapshots and a diff, for render timing |

The renderer is **not** included. To use the prototype:
1. Check out [ueblueprint](https://github.com/barsdeveloper/ueblueprint) (MIT) at
   `841b3ae5c0d2b035f35db3c19e5ea44073aa361c`.
2. Serve it and the output directory from one static server.
3. Pass the URL of its `dist/ueblueprint.js`:

```sh
node --experimental-strip-types scripts/graph-poc/page.ts before.json after.json diff.json EventGraph out/ \
  --renderer /ueblueprint/dist/ueblueprint.js
```

Inputs come from `lorehub-diff snapshot` and `lorehub-diff --json`. Use your own assets or
`synth.mjs` output. Do not commit game assets or their snapshots.

Page options:
- `?only=after` mounts one view;
- `?contain` adds CSS containment;
- `?batch` batches ueblueprint's size computation.
