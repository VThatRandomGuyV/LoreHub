# LoreHub patches to ueblueprint

Every change is marked `LoreHub patch <n>` in the source. [lorehub.patch](lorehub.patch) is
the full diff against upstream commit `841b3ae` (see [NOTICE.md](NOTICE.md)).

1. **Read-only mode** (`js/Blueprint.js`, `js/template/ITemplate.js`,
   `js/template/BlueprintTemplate.js`). A `<ueb-blueprint data-readonly>` creates no editing
   input:
   - `ITemplate.inputSetup()` calls the new `createReadonlyInputObjects()` instead of
     `createInputObjects()`. It returns nothing by default, so nodes, pins, links, knots and
     resize handles take no input.
   - The blueprint's own read-only inputs are wheel zoom and panning by dragging with either
     mouse button. No paste, copy, cut, delete, duplicate, select-all, selection or keyboard
     shortcut input exists. The copy, paste and zoom objects are still constructed for their
     getters: LoreHub draws a graph by calling `getPasteInputObject().pasted(text)` directly.
   - The node and link layers are `inert`, so nothing in them can be focused, clicked or typed
     into. The grid underneath still pans.
2. **Content-Security-Policy** (`js/template/cssProperties.js`, a new file;
   `js/template/BlueprintTemplate.js`; `js/template/pin/DropdownTemplate.js`;
   `js/template/pin/LinearColorPinTemplate.js`). LoreHub's policy has no `'unsafe-inline'`
   for styles, so style attributes are refused. Lit's `styleMap` also writes one on its
   first render. The grid offsets, the hidden enum `<select>` and the linear-colour swatch
   are therefore set through the CSSOM with a small `cssProperties` directive.
   `ColorPickerWindowTemplate.js` keeps its style attributes: it opens only on interaction,
   which read-only mode removes.
3. **Fonts** (`scss/style.scss`, `ueb-style.css`). Upstream ships two Roboto `.woff2` files
   without a licence file. Their upstream release could not be identified, so the matching
   Apache-2.0 or OFL-1.1 notice could not be verified. Following decision D4, the
   `@font-face` rules are removed and the files are not vendored. The renderer's font-family
   list falls back to the system's fonts. The stylesheet's source-map comment is also
   removed, since the map is not vendored.

To update: copy the new upstream `js/`, `scss/` and `dist/css/ueb-style.css` over these files,
re-apply `lorehub.patch` (`git apply --directory=apps/web/vendor/ueblueprint -p1`, after
normalising to LF), and re-run the graph viewer checks (`scripts/graph-viewer`).
