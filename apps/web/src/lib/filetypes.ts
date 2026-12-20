/**
 * File types on the revision page (PR #63; roadmap "File types and compact headers"). Pure: no
 * DOM, no React. One classifier for the changed-file tree and the file headers, sidecars
 * included, and for later type filters.
 *
 * A type says what kind of file a changed path is, never what its change means or why it matters.
 * It is decided, in this order, from:
 * 1. **Engine metadata** by extension: Unity `.meta`, Godot `.import` and `.uid` sidecars.
 * 2. **Paths** an engine fixes: `project.godot`, Unity `ProjectSettings/*.asset` and
 *    `ProjectVersion.txt`, `Packages/manifest.json`.
 * 3. **The asset class of a matched report entry**, only where the extension is a container that
 *    can hold anything (Unreal `.uasset`, Godot `.tres` / `.res`), only from that format's own
 *    handler, and only when the class is exactly one of a short list. A shortened, unknown or
 *    Blueprint-generated class (`MyAsset_C`) is no evidence. Unity `.asset` files are never refined
 *    this way: unity-diff's class names only the file's first object (PR #60 review, R60-1).
 * 4. **The extension.**
 * 5. **The handler** that compared it, for a path whose extension says nothing.
 * 6. Otherwise **Other**.
 *
 * It never reads a name for meaning (`BP_`, `M_`, `Player…`), never parses display text, and needs
 * nothing but the path: it works before a report arrives, and when one is missing, partial or
 * failed. Whether a file is generated or local (lib/generated.ts) is a separate question.
 */

export type FileCategory =
  | "scene" | "prefab" | "code" | "animation" | "material" | "model" | "image" | "audio"
  | "config" | "data" | "metadata" | "unity" | "unreal" | "other";

/** What decided a type (tests, tooltips). */
export type TypeSource = "metadata" | "path" | "asset-class" | "extension" | "handler" | "fallback";

export interface FileType {
  category: FileCategory;
  /** The compact label of this file's type, shown in its header: "Scene", "Level", "Code" … */
  label: string;
  by: TypeSource;
}

/** Categories in display order, with their names for tooltips and their short names for the type filters (PR #64). */
export const CATEGORIES: ReadonlyArray<{ category: FileCategory; name: string; short: string }> = [
  { category: "scene", name: "Scenes and levels", short: "Scenes/levels" },
  { category: "prefab", name: "Prefabs and Blueprints", short: "Prefabs/Blueprints" },
  { category: "code", name: "Scripts and code", short: "Code" },
  { category: "animation", name: "Animation", short: "Animation" },
  { category: "material", name: "Materials and shaders", short: "Materials" },
  { category: "model", name: "Models", short: "Models" },
  { category: "image", name: "Textures and images", short: "Images" },
  { category: "audio", name: "Audio", short: "Audio" },
  { category: "config", name: "Configuration and settings", short: "Config" },
  { category: "data", name: "Data and resources", short: "Data" },
  { category: "metadata", name: "Engine metadata", short: "Metadata" },
  { category: "unity", name: "Generic Unity assets", short: "Unity assets" },
  { category: "unreal", name: "Generic Unreal assets", short: "Unreal assets" },
  { category: "other", name: "Other", short: "Other" },
];

export const CATEGORY_NAME: Record<FileCategory, string> = Object.fromEntries(CATEGORIES.map(c => [c.category, c.name])) as Record<FileCategory, string>;

type Entry = [FileCategory, string];
const table = (rows: Array<[FileCategory, string, string[]]>): ReadonlyMap<string, Entry> =>
  new Map(rows.flatMap(([category, label, keys]) => keys.map(k => [k, [category, label] as Entry])));

/** By lower-case extension (for a dotfile such as `.gitignore`, its whole name without the dot). */
const BY_EXTENSION = table([
  ["scene", "Scene", ["unity", "tscn", "scn", "escn"]],
  ["scene", "Level", ["umap"]],
  ["prefab", "Prefab", ["prefab"]],
  ["code", "Code", [
    "cs", "gd", "c", "cc", "cpp", "cxx", "h", "hh", "hpp", "hxx", "inl", "ipp", "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "lua",
    "rs", "go", "java", "kt", "swift", "m", "mm", "rb", "php", "sh", "bash", "ps1", "bat", "cmd",
  ]],
  ["animation", "Animation", ["anim"]],
  ["animation", "Animator", ["controller"]],
  ["animation", "Animator override", ["overridecontroller"]],
  ["animation", "Avatar mask", ["mask"]],
  ["animation", "Timeline", ["playable"]],
  ["material", "Material", ["mat"]],
  ["material", "Shader", ["shader", "shadergraph", "shadersubgraph", "hlsl", "hlsli", "cginc", "compute", "glsl", "gdshader", "gdshaderinc", "usf", "ush"]],
  ["model", "Model", ["fbx", "obj", "blend", "gltf", "glb", "dae", "3ds", "max", "ma", "mb", "usd", "usda", "usdc", "usdz", "stl", "ply", "abc"]],
  ["image", "Image", ["png", "jpg", "jpeg", "gif", "bmp", "tga", "psd", "exr", "hdr", "tif", "tiff", "webp", "ico", "svg", "dds", "ktx", "ktx2", "aseprite", "kra"]],
  ["audio", "Audio", ["wav", "mp3", "ogg", "flac", "aif", "aiff", "m4a", "opus"]],
  ["audio", "Audio mixer", ["mixer"]],
  ["config", "Config", ["ini", "cfg", "toml", "yaml", "yml", "asmdef", "asmref", "gdextension", "editorconfig", "gitignore", "gitattributes", "csproj", "sln", "vcxproj"]],
  ["config", "Input actions", ["inputactions"]],
  ["config", "Project", ["uproject"]],
  ["config", "Plugin", ["uplugin"]],
  ["data", "Resource", ["tres", "res"]],
  ["data", "Data", ["json", "csv", "tsv", "xml"]],
  ["data", "Physics material", ["physicmaterial", "physicsmaterial2d"]],
  ["unity", "Unity asset", ["asset"]],
  ["unreal", "Unreal asset", ["uasset"]],
  ["other", "Text", ["md", "txt"]],
  ["other", "Font", ["ttf", "otf"]],
]);

/** Sidecars (lib/sidecars.ts names the same three). */
const METADATA = new Set(["meta", "import", "uid"]);

/**
 * Exact asset classes of an Unreal package (uasset-diff: the class of the asset the package is
 * named after). Anything else, including Blueprint-generated classes, stays a generic Unreal asset.
 */
const UNREAL_CLASSES = table([
  ["scene", "Level", ["World"]],
  ["prefab", "Blueprint", ["Blueprint"]],
  ["prefab", "Widget Blueprint", ["WidgetBlueprint"]],
  ["prefab", "Animation Blueprint", ["AnimBlueprint"]],
  ["animation", "Animation", ["AnimSequence"]],
  ["animation", "Montage", ["AnimMontage"]],
  ["animation", "Blend space", ["BlendSpace", "BlendSpace1D"]],
  ["animation", "Sequence", ["LevelSequence"]],
  ["material", "Material", ["Material"]],
  ["material", "Material instance", ["MaterialInstanceConstant"]],
  ["material", "Material function", ["MaterialFunction"]],
  ["model", "Static mesh", ["StaticMesh"]],
  ["model", "Skeletal mesh", ["SkeletalMesh"]],
  ["image", "Texture", ["Texture2D", "TextureCube"]],
  ["audio", "Sound", ["SoundWave"]],
  ["audio", "Sound cue", ["SoundCue"]],
  ["data", "Data table", ["DataTable"]],
  ["data", "Curve table", ["CurveTable"]],
  ["data", "Blackboard", ["BlackboardData"]],
  ["data", "Input action", ["InputAction"]],
  ["data", "Input mapping", ["InputMappingContext"]],
]);

/**
 * Exact classes of a Godot resource file (godot-diff: its `type`, or its script's class name; a
 * script class can't take a built-in class's name). Anything else stays a resource.
 */
const GODOT_CLASSES = table([
  ["animation", "Animation", ["Animation"]],
  ["animation", "Animation library", ["AnimationLibrary"]],
  ["animation", "Sprite frames", ["SpriteFrames"]],
  ["material", "Material", ["StandardMaterial3D", "ORMMaterial3D", "ShaderMaterial", "CanvasItemMaterial", "ParticleProcessMaterial"]],
  ["material", "Shader", ["Shader", "VisualShader"]],
  ["model", "Mesh", ["ArrayMesh"]],
  ["image", "Texture", ["AtlasTexture", "ImageTexture"]],
  ["audio", "Audio bus layout", ["AudioBusLayout"]],
]);

/** What a handler's comparison says about a path whose extension says nothing. */
const BY_HANDLER: Record<string, Entry> = {
  "unity-diff": ["unity", "Unity asset"],
  "uasset-diff": ["unreal", "Unreal asset"],
  "godot-diff": ["data", "Resource"],
  "unreal-config-diff": ["config", "Config"],
};

/** The parts of a matched report entry the classifier may use. Pass null without a matched entry. */
export interface TypeEvidence { handler: string | null; assetClass: string | null }

const type = ([category, label]: Entry, by: TypeSource): FileType => ({ category, label, by });

/** The lower-case extension of a file name: `a.tar.gz` → `gz`, `.gitignore` → `gitignore`, `Makefile` → "". */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * The type of one changed path (its path in this revision; a removed path's path in the base).
 * `evidence`: the handler and asset class of the report entry matched to this path, or null.
 */
export function classifyFile(path: string, evidence: TypeEvidence | null = null): FileType {
  const parts = path.split("/");
  const name = parts.at(-1) ?? path;
  const parent = parts.at(-2);
  const ext = extensionOf(name);

  if (METADATA.has(ext)) return type(["metadata", "Metadata"], "metadata");

  if (name === "project.godot") return type(["config", "Settings"], "path");
  if (parent === "ProjectSettings" && (ext === "asset" || name === "ProjectVersion.txt")) return type(["config", "Settings"], "path");
  if (parent === "Packages" && (name === "manifest.json" || name === "packages-lock.json")) return type(["config", "Packages"], "path");

  const cls = evidence?.assetClass;
  if (cls) {
    const known = ext === "uasset" && evidence.handler === "uasset-diff" ? UNREAL_CLASSES.get(cls)
      : (ext === "tres" || ext === "res") && evidence.handler === "godot-diff" ? GODOT_CLASSES.get(cls)
        : undefined;
    if (known) return type(known, "asset-class");
  }

  const byExt = BY_EXTENSION.get(ext);
  if (byExt) return type(byExt, "extension");

  const byHandler = evidence?.handler ? BY_HANDLER[evidence.handler] : undefined;
  if (byHandler) return type(byHandler, "handler");

  return type(["other", "File"], "fallback");
}
