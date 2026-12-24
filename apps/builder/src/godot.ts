/**
 * Godot 4 (docs/builds.md, "Godot"). Two commands, with the project's own export preset:
 *
 *   godot --headless --path <project> --import
 *   godot --headless --path <project> --export-release <preset> <output>/<game>.exe
 *
 * Godot's exit code alone does not tell whether the game works. It exports a game whose scripts
 * don't compile, prints the script errors and exits 0 (checked with 4.4.1 and 4.8). A build with
 * such errors fails here. Only the export step's errors count: the export reports the scripts the
 * game uses, while the import step of some versions also reports scripts nothing uses.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import type { Platform, Recipe } from "@lorehub/builds";
import { parseConfig, type ConfigEntry, type Value } from "@lorehub/godot-diff";
import { BuildError, isProgram, type EngineAdapter, type EngineRun, type Installation, type OnLine } from "./adapter.ts";
import { environment, POSIX } from "./processes.ts";

const PLATFORMS: { readonly [P in Platform]: { presets: readonly string[]; template: string; extension: string } } = {
  "windows-x86_64": { presets: ["Windows Desktop"], template: "windows_release_x86_64.exe", extension: ".exe" },
  // Godot 4.3 renamed the platform; a project saved before that still has the old name.
  "linux-x86_64": { presets: ["Linux", "Linux/X11"], template: "linux_release.x86_64", extension: ".x86_64" },
};

interface GodotInstallation extends Installation { version: string; editor: string; templates: string }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The one line `godot --version` prints, such as `4.8.stable.official.6b1d9928d`. */
function printedVersion(editor: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(editor, ["--version"], { env: environment({}), timeout: 30_000, windowsHide: true }, (error, stdout) => {
      const line = stdout.trim().split("\n").at(-1)?.trim() ?? "";
      if (line) resolve(line);
      else reject(error ?? new Error("it printed no version"));
    });
  });
}

/** An entry of the engines file: `{ "editor": <the editor program>, "templates": <the unpacked export templates> }`. */
async function install(version: string, entry: unknown, path: (relative: string) => string): Promise<GodotInstallation | string> {
  if (!isObject(entry) || typeof entry.editor !== "string" || typeof entry.templates !== "string") return `it needs "editor" and "templates"`;
  const editor = path(entry.editor), templates = path(entry.templates);
  if (!statSync(editor, { throwIfNoEntry: false })?.isFile()) return `there is no editor at ${editor}`;
  let printed: string;
  try {
    printed = await printedVersion(editor);
  } catch (e) {
    return `${editor} does not run here: ${(e as Error).message.trim()}`;
  }
  if (!printed.startsWith(`${version}.stable`)) return `${editor} is version ${printed}`;
  if (printed.startsWith(`${version}.stable.mono`)) return `${editor} is the .NET edition, which is not supported`;
  let templatesVersion = "";
  try {
    templatesVersion = readFileSync(join(templates, "version.txt"), "utf8").trim();
  } catch { /* said below */ }
  if (templatesVersion !== `${version}.stable`) return `${templates} holds ${templatesVersion ? `the export templates of ${templatesVersion}` : "no export templates (there is no version.txt)"}`;
  return { engineBuild: printed, version, editor, templates };
}

function settings(file: string): ConfigEntry[] {
  try {
    return parseConfig(readFileSync(file, "utf8"));
  } catch (e) {
    throw new BuildError("unsupported_project", `${file.split(/[\\/]/).at(-1)} can't be read: ${(e as Error).message}`);
  }
}

/** A setting's value as Godot sees it: the last assignment counts. */
const setting = (all: ConfigEntry[], section: string, key: string): Value | undefined => all.filter(e => e.section === section && e.key === key).at(-1)?.value;
const string = (v: Value | undefined): string | undefined => (v?.t === "str" ? v.v : undefined);

/** Where the revision has Godot projects, for whoever set the wrong directory. */
function projectsIn(source: string): string[] {
  const found: string[] = [];
  let level = [""];
  for (let depth = 0; depth < 4 && level.length > 0 && level.length < 1000; depth++) {
    level = level.flatMap(dir => {
      const entries = readdirSync(join(source, dir), { withFileTypes: true });
      if (entries.some(e => e.name === "project.godot")) found.push(dir || "the repository root");
      return entries.filter(e => e.isDirectory()).map(e => (dir ? `${dir}/${e.name}` : e.name));
    });
  }
  return found.slice(0, 5);
}

/** Refuses what this editor can't build, and returns the game's name as a file name. */
function checkProject(run: EngineRun, version: string): string {
  const file = join(run.project, "project.godot");
  if (!existsSync(file)) {
    const others = projectsIn(run.source);
    throw new BuildError("project_not_found", `There is no project.godot in ${run.recipe.projectDir || "the repository root"}.${others.length ? ` This revision has one in: ${others.join(", ")}.` : ""}`);
  }
  const all = settings(file);
  const format = setting(all, "", "config_version");
  if (format?.t !== "num" || format.text !== "5") throw new BuildError("unsupported_project", "This is not a Godot 4 project (its config_version is not 5).");
  const features = setting(all, "application", "config/features");
  const names = features?.t === "call" ? features.args.map(a => string(a) ?? "") : [];
  if (names.includes("C#")) throw new BuildError("unsupported_project", "This is a C# project, which needs Godot's .NET edition. These builds use the standard edition.");
  const saved = names.find(n => /^\d+\.\d+$/.test(n));
  if (saved) {
    const [major, minor] = version.split(".").map(Number) as [number, number];
    const [savedMajor, savedMinor] = saved.split(".").map(Number) as [number, number];
    if (savedMajor > major || (savedMajor === major && savedMinor > minor)) {
      throw new BuildError("engine_version_mismatch", `The project was last saved with Godot ${saved}; this configuration builds with ${version}.`);
    }
    if (saved !== `${major}.${minor}`) run.log(`The project was last saved with Godot ${saved}; building it with ${version}.`);
  }
  return (string(setting(all, "application", "config/name")) ?? "").replace(/[<>:"/\\|?*\0-\x1f\x7f]+/g, "").slice(0, 100).replace(/^[. ]+|[. ]+$/g, "") || "game";
}

interface Preset { name: string; platform: string; architecture: string; embedded: boolean }

/** The project's export presets, as Godot reads them: `preset.0`, `preset.1` and so on, to the first gap. */
function presets(file: string): Preset[] {
  if (!existsSync(file)) return [];
  const all = settings(file);
  const list: Preset[] = [];
  for (let i = 0; all.some(e => e.section === `preset.${i}`); i++) {
    const options = `preset.${i}.options`;
    const embedded = setting(all, options, "binary_format/embed_pck");
    list.push({
      name: string(setting(all, `preset.${i}`, "name")) ?? "",
      platform: string(setting(all, `preset.${i}`, "platform")) ?? "",
      architecture: string(setting(all, options, "binary_format/architecture")) ?? "x86_64",
      embedded: embedded?.t === "id" && embedded.name === "true",
    });
  }
  return list;
}

/** The recipe's preset, or else the project's first one for the platform, or else a plain one added to this checkout. */
function choosePreset(run: EngineRun, recipe: Recipe): Preset {
  const file = join(run.project, "export_presets.cfg");
  const list = presets(file);
  const { presets: names } = PLATFORMS[recipe.platform];
  const fits = (p: Preset) => names.includes(p.platform) && p.architecture === "x86_64";
  const wanted = recipe.options.preset;
  if (wanted !== undefined) {
    const found = list.find(p => p.name === wanted);
    if (!found) throw new BuildError("preset_not_found", `The project has no export preset "${wanted}". It has: ${list.map(p => `"${p.name}" (${p.platform})`).join(", ") || "none"}.`);
    if (!fits(found)) throw new BuildError("preset_not_found", `The export preset "${wanted}" is for ${found.platform} ${found.architecture}; this configuration builds ${recipe.platform}.`);
    return found;
  }
  const first = list.find(fits);
  if (first) {
    run.log(`Export preset: "${first.name}".`);
    return first;
  }
  const preset: Preset = { name: "LoreHub default", platform: names[0]!, architecture: "x86_64", embedded: false };
  run.log(`The project has no export preset for ${recipe.platform}: exporting every resource with Godot's default options.`);
  appendFileSync(file, [
    "", `[preset.${list.length}]`, "", `name="${preset.name}"`, `platform="${preset.platform}"`, "runnable=true", `export_filter="all_resources"`, `include_filter=""`, `exclude_filter=""`, `export_path=""`,
    "", `[preset.${list.length}.options]`, "", "binary_format/embed_pck=false", `binary_format/architecture="x86_64"`, ...(recipe.platform === "windows-x86_64" ? ["application/modify_resources=false"] : []), "",
  ].join("\n"));
  return preset;
}

/** Errors about the editor's surroundings, not the project: no debugger attached, and no system fonts in the container. */
const HARMLESS = new Set(["Plugin is not attached to debugger.", "Unable to load fontconfig, system font support is disabled."]);
const MAX_ERROR_LINES = 8;

/**
 * Reads Godot's errors from one command's output: `ERROR: <message>`, maybe more lines of the
 * message, then `   at: <function> (<file>:<line>)`.
 */
export class GodotErrors {
  /** Each different message once, in order. */
  readonly messages = new Set<string>();
  /** Scripts that don't compile: `scripts/main.gd:4: <message>`. */
  readonly scripts = new Set<string>();
  readonly #open = { stdout: null as string[] | null, stderr: null as string[] | null };

  readonly line: OnLine = (line, from) => {
    const starts = /^(?:[A-Z]+ )*(ERROR|WARNING): (.*)$/.exec(line);
    const at = /^\s+at: (.*) \((.*)\)$/.exec(line);
    const open = this.#open[from];
    if (open && (starts || at)) this.#close(open, at);
    if (starts) this.#open[from] = starts[1] === "ERROR" ? [line] : null;
    else if (at) this.#open[from] = null;
    else if (open && open.length < MAX_ERROR_LINES && line.trim()) open.push(line.trim());
  };

  #close(open: string[], at: RegExpExecArray | null): void {
    const message = open.join("\n").replace(/^(?:[A-Z]+ )*ERROR: /, "");
    if (HARMLESS.has(message)) return;
    this.messages.add(message);
    const script = /^SCRIPT ERROR: (?:Parse|Compile) Error: (.*)$/s.exec(open.join("\n"));
    if (script && at?.[1] === "GDScript::reload") this.scripts.add(`${at[2]!.replace(/^res:\/\//, "")}: ${script[1]}`);
  }

  /** The last messages, which say why Godot stopped. */
  last(): string {
    return [...this.messages].slice(-4).join("\n");
  }
}

async function build(run: EngineRun, installation: GodotInstallation): Promise<{ warnings: number }> {
  const { version, editor, templates } = installation;
  const { template, extension } = PLATFORMS[run.recipe.platform];
  if (!existsSync(join(templates, template))) throw new BuildError("engine_not_installed", `The export templates of Godot ${version} on this builder have no ${template}.`);
  const game = checkProject(run, version);
  const preset = choosePreset(run, run.recipe);

  // Godot looks for templates only in its data directory, which is this build's own.
  const link = join(run.home, ...(POSIX ? ["data", "godot"] : ["AppData", "Roaming", "Godot"]), "export_templates", `${version}.stable`);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(templates, link, "junction");

  const imported = new GodotErrors(), exported = new GodotErrors();
  const godot = ["--headless", "--path", run.project];
  run.phase("import");
  const importCode = await run.run(editor, [...godot, "--import"], imported.line);
  if (importCode !== 0) throw new BuildError("engine_failed", `Godot could not import the project (exit code ${importCode}).\n${imported.last()}`);

  run.phase("export");
  const program = join(run.output, `${game}${extension}`);
  const exportCode = await run.run(editor, [...godot, "--export-release", preset.name, program], exported.line);
  if (exported.scripts.size) throw new BuildError("script_errors", [...exported.scripts].join("\n"));
  if (exportCode !== 0) throw new BuildError("engine_failed", `Godot could not export the project (exit code ${exportCode}).\n${exported.last()}`);
  if (!existsSync(program) || !isProgram(program, run.recipe.platform)) throw new BuildError("output_missing", `Godot exited normally, but made no ${run.recipe.platform} program.\n${exported.last()}`);
  if (!preset.embedded && !existsSync(join(run.output, `${game}.pck`))) throw new BuildError("output_missing", `Godot exited normally, but the game's data (${game}.pck) is missing.\n${exported.last()}`);
  return { warnings: new Set([...imported.messages, ...exported.messages]).size };
}

const paths = ({ editor, templates }: GodotInstallation) => [[editor, "<editor>"], [templates, "<templates>"]] as const;

export const godot: EngineAdapter<GodotInstallation> = { install, paths, build };
