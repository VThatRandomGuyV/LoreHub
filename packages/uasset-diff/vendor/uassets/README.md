# Vendored: uassets (UAsset Viewer)

- Upstream: https://github.com/1danielcoelho/uassets
- Commit: `bebf7589` ("Add LICENSE", 2026-08-30)
- License: MIT, Copyright (c) 2026 Daniel Coelho. See [LICENSE](LICENSE).
- Vendored: `src/parser/**` and `src/types.ts` only. The hex viewer UI, dev
  server and CLI are not included.

LoreHub uses only the package summary and the name, import and export table
parsers. Property values, pins and everything else are decoded by LoreHub's
own code in `src/uasset/`.

## LoreHub changes

All changes are marked `LoreHub patch` in the source. [lorehub.patch](lorehub.patch)
is the full diff against upstream.

1. **`parsePackageTables(buffer)`** (`parser.ts`): a new export that returns
   the summary, names, imports and exports as data. Upstream's `parseUAsset`
   returns only a hex-viewer annotation tree.
2. **FName instance numbers are kept** (`parser.ts`, `types.ts`): imports and
   exports gain `objectNameNumber`. Upstream reads and discards it, which makes
   `BlackboardKeyType_Bool_0` and `_1` indistinguishable.
3. **`import { type StripFlags }`** (`assets/static-mesh.ts`): one type-only
   import marked `type`, so the code runs under Node's type stripping (Bun
   doesn't need it).
4. **`TotalHeaderSize` is kept** (`summary.ts`): the summary returns it as
   `totalHeaderSize`. Upstream reads and discards it. The generic comparison
   uses it as the end of the package header (Track U, F090).

To update: copy the new upstream `src/parser/**` and `src/types.ts` over these
files, then re-apply `lorehub.patch`.
