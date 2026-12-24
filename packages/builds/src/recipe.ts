/**
 * A build recipe: the fixed choices an operator makes for one configuration. It holds no
 * command. The engine's adapter in the builder turns it into the commands LoreHub defines.
 *
 * A build's identity is its server, repository id, revision and `recipeKey`. RECIPE_VERSION is
 * part of the key: raise it when LoreHub's commands for the same recipe change what they produce.
 * The report processor's version is no part of it, so a new processor never causes a rebuild.
 */
import { createHash } from "node:crypto";

export const RECIPE_VERSION = 1;

/** The build targets, by the name the operator writes. */
export const PLATFORMS = ["windows-x86_64", "linux-x86_64", "web"] as const;
export type Platform = (typeof PLATFORMS)[number];

export class RecipeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeError";
  }
}

interface EngineRules {
  label: string;
  /** The targets LoreHub builds with this engine. */
  platforms: readonly Platform[];
  /** Checks an exact version, written as the engine names its releases. Returns why not, or null. */
  version(v: string): string | null;
  /** Checks the engine's own options; returns only those that are set. */
  options(o: Record<string, unknown>): Record<string, string>;
}

const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== "string" || v.trim() === "" || v.length > max || /[\0-\x1f\x7f]/.test(v)) throw new RecipeError(`${what} must be 1 to ${max} characters, without control characters`);
  return v;
};

function onlyKeys(v: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw new RecipeError(`unknown ${where} "${k}"`);
}

/**
 * An asset as Unity names it, from the project's directory, in the one way of writing it that names
 * it on every system: no other directory, no `..`, no `\\`, and nothing that Windows reads as
 * another name (a drive, a stream, a dot or space at a name's end).
 */
function assetPath(v: unknown, what: string): string {
  const path = text(v, what, 255), names = path.split("/");
  if (names.length < 2 || names[0] !== "Assets" || !path.endsWith(".asset") || names.some(n => n === "" || /[<>:"\\|?*]|^\.|[. ]$/.test(n))) {
    throw new RecipeError(`${what} is a file in the Unity project's Assets folder, written with / and its extension, such as Assets/Settings/Build Profiles/Windows.asset`);
  }
  return path;
}

/** What each engine's recipes accept. A later engine adds its entry here and its adapter in the builder. */
const RULES = {
  godot: {
    label: "Godot",
    platforms: PLATFORMS,
    version(v) {
      const m = /^4\.(0|[1-9]\d?)(?:\.([1-9]\d?))?$/.exec(v);
      if (!m) return "a Godot version is an exact Godot 4 release as Godot names it, such as 4.8 or 4.4.1";
      // Headless import (`--import`) exists since Godot 4.3.
      return Number(m[1]) < 3 ? "Godot builds need Godot 4.3 or later" : null;
    },
    options(o): Record<string, string> {
      onlyKeys(o, ["preset"], "Godot option");
      return o.preset === undefined ? {} : { preset: text(o.preset, "the export preset's name", 100) };
    },
  },
  // Experimental: only a development builder has it (docs/builds.md, "Unity").
  unity: {
    label: "Unity",
    platforms: ["windows-x86_64", "linux-x86_64"],
    version(v) {
      return /^6000\.(0|[1-9]\d?)\.(0|[1-9]\d{0,2})f[1-9]\d?$/.test(v) ? null : "a Unity version is an exact Unity 6 release as Unity names it, such as 6000.3.19f1";
    },
    options(o): Record<string, string> {
      onlyKeys(o, ["profile"], "Unity option");
      return o.profile === undefined ? {} : { profile: assetPath(o.profile, "the build profile") };
    },
  },
} satisfies Record<string, EngineRules>;

export type Engine = keyof typeof RULES;
export const ENGINES = Object.freeze(Object.keys(RULES)) as readonly Engine[];

export interface Recipe {
  engine: Engine;
  /** Exact: the installed editor must report this version. */
  engineVersion: string;
  /** The engine project's directory in the repository, with `/`; "" is the repository root. */
  projectDir: string;
  platform: Platform;
  /**
   * Godot: `preset`, an export preset's name (otherwise the project's first preset for the platform).
   * Unity: `profile`, a build profile's path (otherwise the project's own build settings).
   */
  options: Record<string, string>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function projectDir(v: unknown): string {
  if (v === undefined || v === "" || v === ".") return "";
  const dir = text(v, "the project directory", 255).replace(/\/+$/, "");
  if (dir.includes("\\") || dir.split("/").some(s => s === "" || s === "." || s === "..")) {
    throw new RecipeError("the project directory is a path inside the repository, with /, such as game or client/game");
  }
  return dir;
}

/** Checks a recipe from the operator or the database and returns it in its one normal form. */
export function parseRecipe(value: unknown): Recipe {
  if (!isObject(value)) throw new RecipeError("a recipe must be an object");
  onlyKeys(value, ["engine", "engineVersion", "projectDir", "platform", "options"], "recipe setting");
  if (typeof value.engine !== "string" || !Object.hasOwn(RULES, value.engine)) throw new RecipeError(`the engine must be one of: ${ENGINES.join(", ")}`);
  const engine = value.engine as Engine;
  const rules: EngineRules = RULES[engine];
  const engineVersion = text(value.engineVersion, "the engine version", 32);
  const wrong = rules.version(engineVersion);
  if (wrong) throw new RecipeError(wrong);
  if (!(PLATFORMS as readonly unknown[]).includes(value.platform)) throw new RecipeError(`the platform must be one of: ${PLATFORMS.join(", ")}`);
  if (!rules.platforms.includes(value.platform as Platform)) throw new RecipeError(`LoreHub's ${rules.label} builds are for ${rules.platforms.join(" and ")}, not for ${String(value.platform)}`);
  const options = value.options ?? {};
  if (!isObject(options)) throw new RecipeError("the recipe's options must be an object");
  return { engine, engineVersion, projectDir: projectDir(value.projectDir), platform: value.platform as Platform, options: rules.options(options) };
}

/** SHA-256 (hex) over the recipe version and everything the recipe fixes. */
export function recipeKey(recipe: Recipe): string {
  const options = Object.entries(recipe.options).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([RECIPE_VERSION, recipe.engine, recipe.engineVersion, recipe.projectDir, recipe.platform, options])).digest("hex");
}
