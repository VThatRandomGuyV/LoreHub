/**
 * Unity 6 for the desktop (docs/builds.md, "Unity"). EXPERIMENTAL: only a builder in development
 * mode runs it, as its own user and with that user's Unity license. One command, Unity's own:
 *
 *   Unity -batchmode -nographics -quit -projectPath <project> -buildTarget win64 -buildWindows64Player <output>/<game>.exe -logFile -
 *   Unity -batchmode -nographics -quit -projectPath <project> -activeBuildProfile <profile> -build <output>/<game>.exe -logFile -
 *
 * The first is for the project's own build settings, the second for a build profile. (`-build`
 * without a profile is in Unity's manual, but 6000.3.19f1 refuses it.)
 *
 * What Unity doesn't say, or says too late, is checked before it runs. Above all: it leaves an
 * enabled scene whose file is missing out of the game and reports success (6000.3.19f1).
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { readUnityBytes, ReadError, type Mapping, type Node } from "@lorehub/unity-diff";
import { BuildError, gameName, isProgram, otherProjects, type EngineAdapter, type EngineRun, type Installation, type OnLine, type ProgramPlatform } from "./adapter.ts";
import { POSIX, printedVersion } from "./processes.ts";

interface Target {
  name: string;
  buildTarget: string;
  argument: string;
  /** The module's directory in the editor, and the player in it that these builds use. */
  module: string;
  player: string;
  /** Unity's number for the target in a build profile. */
  profile: string;
  extension: string;
  runtime: string;
}

const TARGETS: { readonly [P in ProgramPlatform]: Target } = {
  "windows-x86_64": { name: "Windows", buildTarget: "win64", argument: "-buildWindows64Player", module: "WindowsStandaloneSupport", player: "win64_player_nondevelopment_mono", profile: "19", extension: ".exe", runtime: "UnityPlayer.dll" },
  "linux-x86_64": { name: "Linux", buildTarget: "linux64", argument: "-buildLinux64Player", module: "LinuxStandaloneSupport", player: "linux64_player_nondevelopment_mono", profile: "24", extension: ".x86_64", runtime: "UnityPlayer.so" },
};
const VERSION_FILE = "ProjectSettings/ProjectVersion.txt";

interface UnityInstallation extends Installation { version: string; editor: string; license: string | null }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where Unity keeps a Windows user's licenses, in the user's own directory. */
const LICENSES = /[\\/]AppData[\\/]Local[\\/]Unity[\\/]licenses$/i;
const userProfile = (license: string): string => license.replace(LICENSES, "");

/** An entry of the engines file: `{ "editor": <the editor program>, "license": <the user's licenses directory>, "experimental": true }`. */
async function install(version: string, entry: unknown, path: (relative: string) => string): Promise<UnityInstallation | string> {
  if (!isObject(entry) || typeof entry.editor !== "string" || (entry.license !== undefined && typeof entry.license !== "string")) return `it needs "editor", and "license" if Unity's license is to be found`;
  if (entry.experimental !== true) return `Unity builds are experimental and run as you, with your files, network and Unity license; "experimental": true in this entry allows them`;
  const editor = path(entry.editor), license = entry.license === undefined ? null : path(entry.license);
  if (!statSync(editor, { throwIfNoEntry: false })?.isFile()) return `there is no editor at ${editor}`;
  if (license !== null && !statSync(license, { throwIfNoEntry: false })?.isDirectory()) return `there is no licenses directory at ${license}`;
  if (!POSIX && (license === null || !LICENSES.test(license))) return `on Windows it needs "license", the folder AppData/Local/Unity/licenses of your own user`;
  let printed: string;
  try {
    printed = await printedVersion(editor, "-version");
  } catch (e) {
    return `${editor} does not run here: ${(e as Error).message.trim()}`;
  }
  if (printed !== version) return `${editor} is version ${printed}`;
  return { engineBuild: printed, version, editor, license };
}

/** Whether the editor has the module, with its Mono player. Its directory's case differs between Unity's own installers. */
function hasModule(editor: string, { module, player }: Target): boolean {
  const engines = join(dirname(editor), "Data", "PlaybackEngines");
  const directory = existsSync(engines) ? readdirSync(engines).find(name => name.toLowerCase() === module.toLowerCase()) : undefined;
  return directory !== undefined && existsSync(join(engines, directory, "Variations", player));
}

// ---------------------------------------------------------------- the project's settings

const at = (node: Node | undefined, key: string): Node | undefined => (node?.k === "m" ? node.values[node.keys.indexOf(key)] : undefined);
const text = (node: Node | undefined): string | undefined => (node?.k === "s" ? node.text : undefined);

function read(bytes: Buffer, name: string): Mapping[] {
  try {
    return readUnityBytes(bytes).docs.map(d => d.body);
  } catch (e) {
    if (!(e instanceof ReadError)) throw e;
    throw new BuildError("unsupported_project", `${name} can't be read (${e.message}). The project's settings must be saved as text: Edit > Project Settings > Editor > Asset Serialization > Force Text.`);
  }
}

/** The one object of a settings file; undefined when the project doesn't have the file. */
const settings = (run: EngineRun, name: string): Mapping | undefined =>
  existsSync(join(run.project, name)) ? read(readFileSync(join(run.project, name)), name)[0] : undefined;

interface Profile { path: string; body: Mapping }

/**
 * The recipe's build profile. The path's form was checked with the recipe; here the file must be
 * the one of that very name in the project, not one that a link or another spelling leads to.
 */
function readProfile(run: EngineRun, path: string, target: Target): Profile {
  const file = join(run.project, path);
  const real = existsSync(file) ? relative(realpathSync.native(run.project), realpathSync.native(file)).replaceAll("\\", "/") : null;
  if (real !== path || !statSync(file).isFile()) {
    const folder = "Assets/Settings/Build Profiles", there = join(run.project, folder);
    const others = existsSync(there) ? readdirSync(there).filter(n => n.endsWith(".asset")).slice(0, 5).map(n => `${folder}/${n}`) : [];
    throw new BuildError("preset_not_found", `The project has no build profile ${path}, written exactly so.${others.length ? ` It has: ${others.join(", ")}.` : ""}`);
  }
  const body = read(readFileSync(file), path).find(b => at(b, "m_PlatformBuildProfile"));
  if (!body) throw new BuildError("preset_not_found", `${path} is not a build profile.`);
  if (text(at(body, "m_BuildTarget")) !== target.profile) throw new BuildError("preset_not_found", `The build profile ${path} is not for 64-bit ${target.name}, which this configuration builds.`);
  return { path, body };
}

/** The Player settings that count: a profile can have its own, all of them, in place of the project's. */
function playerSettings(run: EngineRun, profile: Profile | null): Mapping | undefined {
  const own = at(at(profile?.body, "m_PlayerSettingsYaml"), "m_Settings");
  if (own?.k !== "q" || own.items.length === 0) return settings(run, "ProjectSettings/ProjectSettings.asset");
  // Kept as text, line by line: `- line: '| PlayerSettings:'`.
  const lines = own.items.map(item => (text(at(item, "line")) ?? "").replace(/^\| ?/, ""));
  return read(Buffer.from(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!129 &1\n${lines.join("\n")}\n`), `the Player settings of ${profile!.path}`)[0];
}

function checkBackend(player: Mapping | undefined): void {
  const backend = text(at(at(player, "scriptingBackend"), "Standalone")) ?? "0"; // the default is Mono
  if (backend !== "0") throw new BuildError("unsupported_project", `The project's scripting backend for the desktop is ${backend === "1" ? "IL2CPP" : `not Mono (Unity's number ${backend})`}. These builds use Mono: choose it in the Player settings, or build this game without LoreHub.`);
}

function checkScenes(run: EngineRun, profile: Profile | null): void {
  const own = text(at(profile?.body, "m_OverrideGlobalSceneList")) === "1";
  const list = at(own ? profile!.body : settings(run, "ProjectSettings/EditorBuildSettings.asset"), "m_Scenes");
  // A profile writes the same names with `m_`.
  const field = (scene: Node, key: string) => text(at(scene, own ? `m_${key}` : key));
  const scenes = (list?.k === "q" ? list.items : []).filter(s => field(s, "enabled") === "1").map(s => field(s, "path") ?? "");
  const where = own ? "the build profile's scene list" : "the project's scene list (File > Build Profiles > Scene List)";
  if (scenes.length === 0) throw new BuildError("scenes_missing", `No scene is enabled in ${where}.`);
  // A scene in a package is Unity's to find.
  const missing = scenes.filter(path => path === "" || (path.startsWith("Assets/") && !statSync(join(run.project, path), { throwIfNoEntry: false })?.isFile()));
  if (missing.length) throw new BuildError("scenes_missing", `Enabled in ${where}, but not in this revision:\n${missing.slice(0, 20).map(path => path || "(a scene without a path)").join("\n")}`);
  run.log(`Scenes: ${scenes.join(", ")}`);
}

function checkVersion(run: EngineRun, version: string): void {
  const file = join(run.project, VERSION_FILE);
  if (!existsSync(file)) throw new BuildError("project_not_found", `There is no ${VERSION_FILE} in ${run.recipe.projectDir || "the repository root"}.${otherProjects(run.source, VERSION_FILE)}`);
  const saved = /^m_EditorVersion:\s*(\S+)/m.exec(readFileSync(file, "utf8"))?.[1] ?? "an unknown version";
  if (saved !== version) throw new BuildError("engine_version_mismatch", `The project was last saved with Unity ${saved}; this configuration builds with ${version}. They must be the same.`);
}

// ---------------------------------------------------------------- Unity's output

const MAX_LISTED = 20;
const listed = (lines: Iterable<string>): string => {
  const all = [...lines];
  return [...all.slice(0, MAX_LISTED), ...(all.length > MAX_LISTED ? [`… and ${all.length - MAX_LISTED} more`] : [])].join("\n");
};

/** What Unity says about a build that fails, read line by line. */
export class UnityErrors {
  /** `Assets/Scripts/Main.cs:4: error CS0103: <message>`, each once: Unity repeats them. */
  readonly scripts = new Set<string>();
  /** `com.unity.cinemachine: <why it can't be had>` */
  readonly packages = new Set<string>();
  /** Everything else that says why it stopped. */
  readonly messages = new Set<string>();
  unlicensed = false;
  #block: Set<string> | null = null;

  readonly line: OnLine = line => {
    const script = /^(\S.*)\((\d+),\d+\): (error [A-Z]+\d+: .*)$/.exec(line);
    if (script) this.scripts.add(`${script[1]!.replaceAll("\\", "/")}:${script[2]}: ${script[3]}`);
    if (/^No valid Unity Editor license found/.test(line)) this.unlicensed = true;
    if (/^An error occurred while resolving packages/.test(line)) this.#block = this.packages;
    else if (/^Aborting batchmode due to/.test(line)) this.#block = this.messages;
    else if (this.#block === this.packages && /^\s/.test(line)) {
      if (!/^\s*Project has invalid dependencies:$/.test(line)) this.packages.add(line.trim());
    } else {
      // The line after "Aborting batchmode" is the reason.
      if (this.#block === this.messages || /^(?:Error building Player|BuildFailedException|Fatal Error)/.test(line)) this.messages.add(line.trim());
      this.#block = null;
    }
  };

  /** Why Unity ended with `code`, the first cause first: without a license or packages, the rest is consequence. */
  failure(code: number): BuildError {
    if (this.unlicensed || code === 198) return new BuildError("engine_not_licensed", "Unity found no valid license on this builder. LoreHub doesn't activate one: the operator does, in Unity Hub.");
    if (this.packages.size) return new BuildError("packages_unavailable", listed(this.packages));
    if (this.scripts.size) return new BuildError("script_errors", listed(this.scripts));
    return new BuildError("engine_failed", `Unity could not build the project (exit code ${code}).\n${[...this.messages].slice(-4).join("\n")}`);
  }
}

/**
 * Unity prints the machine's name and addresses, the user's account name and the license's and the
 * machine's identifiers. Everyone who can read the repository can read the log and the summary of a
 * failure, so they have none of these. `UnityErrors` never sees such a line, and needs none.
 */
function hides(): (line: string) => boolean {
  let licensing = false;
  return line => {
    // Such a message can have more, indented lines.
    licensing = /^\[Licensing::/.test(line) || (licensing && /^\s/.test(line));
    return licensing || /^Player connection \[|LicenseClient-|Unity\.Licensing\.Client|^\s*(?:Session|Correlation|External correlation|Machine) Id:/.test(line);
  };
}

// ---------------------------------------------------------------- the build

/** Folders that Unity writes beside the game and names so itself. */
const NOT_SHIPPED = /_(?:BurstDebugInformation_DoNotShip|BackUpThisFolder_ButDontShipItWithYourGame)$/;

/** What a finished build lacks, or null. A profile's compression puts the game's data into one file. */
function wrong(output: string, game: string, platform: ProgramPlatform): string | null {
  const { extension, runtime } = TARGETS[platform], data = `${game}_Data`;
  const there = (file: string) => {
    const found = lstatSync(join(output, file), { throwIfNoEntry: false });
    return !!found?.isFile() && found.size > 0; // a directory has a size, too
  };
  if (!there(`${game}${extension}`) || !isProgram(join(output, `${game}${extension}`), platform)) return `made no ${platform} program`;
  const missing = [runtime, `${data}/boot.config`].filter(file => !there(file));
  if (!there(`${data}/globalgamemanagers`) && !there(`${data}/data.unity3d`)) missing.push(`${data}/globalgamemanagers`);
  return missing.length ? `the game has no ${missing.join(", no ")}` : null;
}

/**
 * How Unity finds the license: the build has a home of its own, without one.
 *
 * On Windows, all Unity processes of a user share one licensing process, which the first of them
 * starts and which ends with the last. If that is a build, the editor that the user opens next uses
 * it, also long after the build. So it is started as that editor would start it: with the user's own
 * directory, to which `USERPROFILE` leads it, and not working in the build's. Else it would go on
 * with a home and a license directory that are gone, and hold a directory that is to be removed.
 * The other variables keep the rest as it was: the user's package cache, registry sign-ins and Git
 * settings are not the build's.
 */
function licensed({ home }: EngineRun, license: string): { cwd?: string; env?: Record<string, string> } {
  if (!POSIX) return {
    cwd: dirname(license),
    env: { USERPROFILE: userProfile(license), HOME: home, DOTNET_CLI_HOME: home, UPM_USER_CONFIG_FILE: join(home, ".upmconfig.toml"), UPM_CACHE_ROOT: join(home, "AppData", "Local", "Unity", "cache", "upm") },
  };
  const link = join(home, "config", "unity3d", "Unity", "licenses");
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(license, link);
  return {};
}

async function build(run: EngineRun, { version, editor, license }: UnityInstallation): Promise<{ warnings: number }> {
  const platform = run.recipe.platform as ProgramPlatform, target = TARGETS[platform]; // a Unity recipe has no other
  run.log(`Unity builds are experimental: this one runs without isolation on a development builder.${platform === "linux-x86_64" ? " Linux builds have not been checked with a real editor yet." : ""}`);
  checkVersion(run, version);
  if (!hasModule(editor, target)) throw new BuildError("engine_not_installed", `Unity ${version} on this builder has no ${target.name} Build Support (Mono). The operator adds it in Unity Hub.`);
  const profile = run.recipe.options.profile === undefined ? null : readProfile(run, run.recipe.options.profile, target);
  const player = playerSettings(run, profile);
  checkBackend(player);
  checkScenes(run, profile);

  // Unity would take what a committed cache says for true, and a committed lock for another Unity.
  for (const directory of ["Library", "Temp"]) if (existsSync(join(run.project, directory))) {
    rmSync(join(run.project, directory), { recursive: true });
    run.log(`Left out the revision's ${directory} directory: Unity makes a new one.`);
  }
  const game = gameName(text(at(player, "productName"))), file = join(run.output, `${game}${target.extension}`);
  const errors = new UnityErrors();
  run.phase("export");
  const code = await run.run(editor, [
    "-batchmode", "-nographics", "-quit", "-projectPath", run.project,
    ...(profile === null ? ["-buildTarget", target.buildTarget, target.argument, file] : ["-activeBuildProfile", profile.path, "-build", file]),
    "-logFile", "-",
  ], errors.line, license === null ? undefined : licensed(run, license));
  if (code !== 0) throw errors.failure(code);
  for (const name of readdirSync(run.output)) if (NOT_SHIPPED.test(name)) rmSync(join(run.output, name), { recursive: true });
  const problem = wrong(run.output, game, platform);
  if (problem !== null) throw new BuildError("output_missing", `Unity exited normally, but ${problem}.\n${listed([...errors.scripts, ...errors.messages])}`);
  return { warnings: errors.scripts.size };
}

const paths = ({ editor, license }: UnityInstallation) => [
  [editor, "<editor>"], [dirname(editor), "<unity>"], ...(POSIX || license === null ? [] : [[userProfile(license), "<user>"] as const]),
] as const;

export const unity: EngineAdapter<UnityInstallation> = { developmentOnly: true, install, paths, hides, build };
