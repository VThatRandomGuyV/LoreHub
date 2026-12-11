# Vendored: ueblueprint

- Upstream: https://github.com/barsdeveloper/ueblueprint
- Commit: `841b3ae5c0d2b035f35db3c19e5ea44073aa361c` (2026-10-28), the commit approved for
  Stage 3 (docs/design/blueprint-graph-visualization.md, section 5.2; decision D1).
- License: MIT, Copyright (c) 2021 barsdeveloper. See [LICENSE](LICENSE), copied unchanged.
- Vendored: `js/**` (the unminified source), `scss/**`, and `dist/css/ueb-style.css` as
  [`ueb-style.css`](ueb-style.css) (the stylesheet built from `scss/` at that commit).
- Not vendored: `dist/` otherwise (the minified bundle), `assets/` (including the Roboto font
  files, see patch 3), `tests/`, the demo pages (`index.html`, `debug.html`,
  `glassy-nodes.html`), `vscode/` and the build configuration.

LoreHub's web app imports `js/export.js` (the `ueblueprint` alias in `apps/web/vite.config.ts`)
from the graph renderer chunk only (`apps/web/src/graph/renderer.ts`), which is loaded when a
graph is opened.

## Dependencies (from npm, not vendored)

| Package | Version | Licence |
| --- | --- | --- |
| `lit` (with `lit-html` 3.3.3, `lit-element` 4.2.2, `@lit/reactive-element` 2.1.2) | 3.3.3 | BSD-3-Clause, Copyright (c) 2017 Google LLC |
| `parsernostrum` | 1.2.6 | Its `package.json` says ISC; the LICENSE file it ships is MIT, Copyright (c) 2023 barsdeveloper. Both are permissive; the shipped text is reproduced in the notices. |

`@lit-labs/ssr-dom-shim` is installed with `lit` but is server-side only and not in the
browser bundle.

The web app serves all of these notices as `/third-party-notices.txt`
(`apps/web/public/third-party-notices.txt`).

## Local changes

[PATCHES.md](PATCHES.md) lists them; [lorehub.patch](lorehub.patch) is the full diff against
upstream (LF line endings; the upstream `dist/css/ueb-style.css` appears as `ueb-style.css`).
