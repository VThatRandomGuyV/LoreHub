/**
 * Sidecar files and text-diff headlines on the revision page (G1.5 PR 3; replay finding 4.3).
 *
 * A sidecar is an engine's companion file named after its asset: Unity `<asset>.meta`, Godot
 * `<asset>.import` and `<asset>.uid`. One is shown inside its asset's box only when that exact
 * asset path is among the same revision's changed paths; otherwise it stands on its own. Either way
 * it stays a changed file of its own: listed, counted and openable.
 */
import type { ChangedPath } from "@lorehub/api-types";

const SIDECAR = /\.(?:meta|import|uid)$/;

/** The asset a path would be the sidecar of, or null. */
export function sidecarAsset(path: string): string | null {
  const m = SIDECAR.exec(path);
  if (!m) return null;
  const asset = path.slice(0, m.index);
  return asset.length > 0 && !asset.endsWith("/") ? asset : null;
}

/**
 * For each changed path, the index of the asset it is shown under, or -1. The asset is the changed
 * path with exactly that name, listed once (a name listed twice is not chosen between), and is not
 * itself shown under another.
 */
export function sidecarOwners(changes: ReadonlyArray<Pick<ChangedPath, "path">>): number[] {
  const at = new Map<string, number>();
  const twice = new Set<string>();
  changes.forEach((c, i) => {
    if (at.has(c.path)) twice.add(c.path);
    at.set(c.path, i);
  });
  const owner = changes.map(c => {
    const asset = sidecarAsset(c.path);
    if (asset === null || twice.has(asset)) return -1;
    return at.get(asset) ?? -1;
  });
  // An asset that is itself a sidecar (`a.meta.meta`) keeps its own box, so nesting is one level.
  return owner.map(o => (o >= 0 && owner[o]! >= 0 ? -1 : o));
}

/** Text diffs of at most this many changed lines open without a click. */
export const SMALL_TEXT_DIFF = 50;

/** The headline of a loaded text diff: `text diff +5 −1`. */
export const textHeadline = (added: number, removed: number): string => `text diff +${added.toLocaleString("en-US")} −${removed.toLocaleString("en-US")}`;

/**
 * The header's label for a text diff that changed no line's text (R63-1), in place of "+0 −0":
 * "Line endings only", "Byte order mark only", "Line endings and final newline only" … From the
 * diff's own fields (lib/textdiff.ts). Null when the text changed.
 */
export function formattingOnly(d: { textChanged: boolean; bom: unknown; eol: unknown; finalNewline: unknown }): string | null {
  if (d.textChanged) return null;
  const what = [...(d.eol ? ["line endings"] : []), ...(d.finalNewline ? ["final newline"] : []), ...(d.bom ? ["byte order mark"] : [])];
  if (what.length === 0) return null;
  const list = new Intl.ListFormat("en").format(what);
  return `${list[0]!.toUpperCase()}${list.slice(1)} only`;
}

export const opensByDefault =(added: number, removed: number): boolean => added + removed <= SMALL_TEXT_DIFF;

/** Text diffs a revision page loads by itself, so their headlines show without a click. */
export const AUTO_TEXT_DIFFS = 20;

/** Extensions that are never text: no automatic load (a click still tries, and says "binary"). */
const BINARY_EXT = /\.(?:uasset|umap|png|jpe?g|gif|bmp|tga|psd|exr|hdr|tiff?|webp|ico|wav|mp3|ogg|flac|fbx|obj|blend|glb|gltf|dae|ttf|otf|zip|7z|rar|gz|dll|exe|so|dylib|pdb|bin|bank|mp4|mov|webm|ktx2?|dds|res|scn|anim\.bytes)$/i;

export const mayBeText = (path: string): boolean => !BINARY_EXT.test(path);
