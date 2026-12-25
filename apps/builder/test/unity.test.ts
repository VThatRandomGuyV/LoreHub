/**
 * The Unity adapter (docs/builds.md, "Unity") without Unity. The settings files are what Unity
 * 6000.3.19f1 writes, and its output here is what it printed for real projects, with the machine's
 * and the license's names replaced.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecipe } from "@lorehub/builds";
import { BuildError, type EngineRun } from "../src/adapter.ts";
import { loadInstallations } from "../src/engine.ts";
import { environment, POSIX, removeTree } from "../src/processes.ts";
import { EngineProcess } from "../src/sandbox.ts";
import { unity, UnityErrors } from "../src/unity.ts";
import { program, tempDir, write, type T } from "./files.ts";

const VERSION = "6000.3.19f1", HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const player = (name: string, backend = "{}") => `${HEAD}--- !u!129 &1\nPlayerSettings:\n  m_ObjectHideFlags: 0\n  serializedVersion: 28\n  productName: ${name}\n  defaultCursor: {fileID: 0}\n  scriptingBackend: ${backend}\n  il2cppCompilerConfiguration: {}\n`;
const scenes = (...list: Array<[enabled: 0 | 1, path: string]>) =>
  `${HEAD}--- !u!1045 &1\nEditorBuildSettings:\n  m_ObjectHideFlags: 0\n  serializedVersion: 2\n  m_Scenes:${list.length ? "" : " []"}\n${list.map(([on, path]) => `  - enabled: ${on}\n    path: ${path}\n    guid: bee5ea369725b224faeb47398bf5eea7\n`).join("")}  m_configObjects: {}\n`;
const profile = (target: number, { list = "  m_Scenes: []", override = 0, settings = " []" } = {}) => `${HEAD}--- !u!114 &11400000
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_Script: {fileID: 15003, guid: 0000000000000000e000000000000000, type: 0}
  m_Name: Windows
  m_EditorClassIdentifier: UnityEditor.dll::UnityEditor.Build.Profile.BuildProfile
  m_AssetVersion: 1
  m_BuildTarget: ${target}
  m_Subtarget: 2
  m_PlatformBuildProfile:
    rid: 3315562481518641154
  m_OverrideGlobalSceneList: ${override}
${list}
  m_ScriptingDefines: []
  m_PlayerSettingsYaml:
    m_Settings:${settings}
  references:
    version: 2
    RefIds:
    - rid: 3315562481518641154
      type: {class: WindowsPlatformSettings, ns: UnityEditor.WindowsStandalone, asm: UnityEditor.WindowsStandalone.Extensions}
      data:
        m_Development: 0
`;
/** How a profile keeps Player settings of its own; Unity folds a long line. */
const own = (name: string, backend: string) => `
    - line: '| PlayerSettings:'
    - line: '|   m_ObjectHideFlags: 0'
    - line: '|   productName: ${name}'
    - line: '|   m_SplashScreenBackgroundColor: {r: 0.12156863, g: 0.12156863, b:
        0.1254902, a: 1}'
    - line: '|   scriptingBackend:'
    - line: '|     Standalone: ${backend}'`;

const FOLDER = "Assets/Settings/Build Profiles", PROFILE = `${FOLDER}/Windows.asset`;
const PROJECT = {
  "ProjectSettings/ProjectVersion.txt": `m_EditorVersion: ${VERSION}\nm_EditorVersionWithRevision: ${VERSION} (7689f4515d75)\n`,
  "ProjectSettings/ProjectSettings.asset": player("'Fox''s Den: No. 1.'"),
  "ProjectSettings/EditorBuildSettings.asset": scenes([1, "Assets/Scenes/Main.unity"], [0, "Assets/Scenes/Old.unity"]),
  "Assets/Scenes/Main.unity": "scene",
};

const LICENSES = "user/AppData/Local/Unity/licenses";
interface Says { code?: number; lines?: string; outputs?: (game: string) => Record<string, string | Buffer>; module?: string; license?: boolean; prepare?: (project: string) => void }

/** Builds a project with a Unity that prints `lines`, exits with `code` and, after 0, leaves `outputs`. */
async function export_(t: T, files: Record<string, string>, recipe: object = {}, says: Says = {}) {
  const dir = tempDir(t), source = join(dir, "source"), output = join(dir, "output"), home = join(dir, "home"), editor = join(dir, "Editor", "Unity");
  write(source, { ".keep": "", ...files });
  write(dir, { "Editor/Unity": "", [`Editor/Data/PlaybackEngines/${says.module ?? "windowsstandalonesupport/Variations/win64_player_nondevelopment_mono"}/x`]: "", [`${LICENSES}/UnityEntitlementLicense.xml`]: "license" });
  mkdirSync(output);
  const r = parseRecipe({ engine: "unity", engineVersion: VERSION, platform: "windows-x86_64", ...recipe }), extension = r.platform === "linux-x86_64" ? ".x86_64" : ".exe";
  says.prepare?.(join(source, r.projectDir));
  const commands: string[][] = [], logged: string[] = [];
  let own: Parameters<EngineRun["run"]>[3];
  const run: EngineRun = {
    source, project: join(source, r.projectDir), output, home, recipe: r, phase: () => {}, log: line => void logged.push(line),
    async run(_program, args, onLine, its) {
      own = its;
      commands.push(args.map(a => a.replace(source, "<source>").replace(output, "<output>").replaceAll("\\", "/")));
      for (const line of (says.lines ?? "").split("\n")) onLine?.(line, "stdout");
      const game = args.find(a => a.startsWith(output))!.slice(output.length + 1, -extension.length);
      if (!says.code) write(output, says.outputs?.(game) ?? {
        [`${game}${extension}`]: program(r.platform as "windows-x86_64"), [extension === ".exe" ? "UnityPlayer.dll" : "UnityPlayer.so"]: "x", [`${game}_Data/globalgamemanagers`]: "x", [`${game}_Data/boot.config`]: "x",
        [`${game}_BurstDebugInformation_DoNotShip/x.txt`]: "x", [`${game}_BackUpThisFolder_ButDontShipItWithYourGame/x.txt`]: "x",
      });
      return says.code ?? 0;
    },
  };
  const done = await unity.build(run, { engineBuild: VERSION, version: VERSION, editor, license: says.license ? join(dir, LICENSES) : null } as never).catch((e: unknown) => e as BuildError);
  return { dir, home, project: run.project, done, own, commands, logged, output: readdirSync(output).sort() };
}
const failure = ({ done }: { done: unknown }) => (done instanceof BuildError ? `${done.code}: ${done.detail}` : done);

describe("Unity", () => {
  test("builds the project's own settings with Unity's own command, and ships what a player needs", async t => {
    const built = await export_(t, Object.fromEntries(Object.entries(PROJECT).map(([k, v]) => [`game/${k}`, v])), { projectDir: "game" });
    assert.deepEqual([built.done, built.output], [{ warnings: 0 }, ["Fox's Den No. 1.exe", "Fox's Den No. 1_Data", "UnityPlayer.dll"]], "without the folders that Unity says not to ship");
    assert.deepEqual(built.commands, [["-batchmode", "-nographics", "-quit", "-projectPath", "<source>/game", "-buildTarget", "win64", "-buildWindows64Player", "<output>/Fox's Den No. 1.exe", "-logFile", "-"]]);
    assert.ok(built.logged.some(l => /experimental: this one runs without isolation/.test(l)) && built.logged.includes("Scenes: Assets/Scenes/Main.unity"), built.logged.join("\n"));

    const linux = await export_(t, PROJECT, { platform: "linux-x86_64" }, { module: "LinuxStandaloneSupport/Variations/linux64_player_nondevelopment_mono" });
    assert.deepEqual([linux.done, linux.commands[0]!.slice(5, 9)], [{ warnings: 0 }, ["-buildTarget", "linux64", "-buildLinux64Player", "<output>/Fox's Den No. 1.x86_64"]]);
    assert.match(linux.logged[0]!, /Linux builds have not been checked with a real editor yet/);
  });

  test("a build profile takes the place of the project's settings: its scenes, its Player settings", async t => {
    const recipe = { options: { profile: PROFILE } };
    const plain = await export_(t, { ...PROJECT, [PROFILE]: profile(19) }, recipe);
    assert.deepEqual([plain.done, plain.commands[0]!.slice(5)], [{ warnings: 0 }, ["-activeBuildProfile", PROFILE, "-build", "<output>/Fox's Den No. 1.exe", "-logFile", "-"]]);

    const list = "  m_Scenes:\n  - m_enabled: 1\n    m_path: Assets/Scenes/Demo.unity\n  - m_enabled: 0\n    m_path: Assets/Scenes/Main.unity";
    const files = { ...PROJECT, "ProjectSettings/EditorBuildSettings.asset": scenes(), "Assets/Scenes/Demo.unity": "scene", "ProjectSettings/ProjectSettings.asset": player("Main", "\n    Standalone: 1") };
    const demo = await export_(t, { ...files, [PROFILE]: profile(19, { list, override: 1, settings: own("Demo", "0") }) }, recipe);
    assert.deepEqual([demo.done, demo.commands[0]!.at(-3), demo.logged.at(-1)], [{ warnings: 0 }, "<output>/Demo.exe", "Scenes: Assets/Scenes/Demo.unity"], "the project itself has no scene, another name and IL2CPP");
    assert.equal(failure(await export_(t, { ...PROJECT, [PROFILE]: profile(19, { list: "  m_Scenes: []", override: 1 }) }, recipe)), "scenes_missing: No scene is enabled in the build profile's scene list.");
    assert.match(String(failure(await export_(t, { ...PROJECT, [PROFILE]: profile(19, { settings: own("Demo", "1") }) }, recipe))), /^unsupported_project: .*IL2CPP/);
  });

  test("a profile must be a file of exactly this name in the project, and for this target", async t => {
    const refused = async (reason: RegExp, files: Record<string, string>, says: Says = {}, path = PROFILE) => {
      const built = await export_(t, { ...PROJECT, ...files }, { options: { profile: path } }, says);
      assert.match(String(failure(built)), reason);
      assert.deepEqual(built.commands, []);
    };
    await refused(/^preset_not_found: .*no build profile Assets\/Settings\/Build Profiles\/Windows\.asset, written exactly so\. It has: Assets\/Settings\/Build Profiles\/Steam\.asset\.$/, { [`${FOLDER}/Steam.asset`]: profile(19) });
    await refused(/^preset_not_found: .*written exactly so/, { [`${FOLDER}/windows.asset`]: profile(19) }); // on Windows this file is found under the other spelling, too
    await refused(/^preset_not_found: .*not for 64-bit Windows/, { [PROFILE]: profile(20) });
    await refused(/^preset_not_found: .*is not a build profile/, { [PROFILE]: player("x") });
    await refused(/^unsupported_project: .*Force Text/, { [PROFILE]: "\0\0\0binary" });
    // A folder that leads out of the project, to a real profile there.
    const elsewhere = tempDir(t);
    write(elsewhere, { "Windows.asset": profile(19) });
    await refused(/^preset_not_found: .*written exactly so/, { "Assets/Settings/x": "" }, { prepare: project => symlinkSync(elsewhere, join(project, FOLDER), "junction") });
  });

  test("what Unity would fail at late, or not say at all, is refused before it runs", async t => {
    const refused = async (reason: RegExp, change: Record<string, string>, says: Says = {}) => {
      const built = await export_(t, { ...PROJECT, ...change }, {}, says);
      assert.match(String(failure(built)), reason);
      assert.deepEqual(built.commands, []);
    };
    await refused(/^engine_version_mismatch: .*last saved with Unity 6000\.6\.12f1; this configuration builds with 6000\.3\.19f1/, { "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.6.12f1\n" });
    await refused(/^engine_not_installed: .*no Windows Build Support \(Mono\)/, {}, { module: "WindowsStandaloneSupport/Variations/win64_player_nondevelopment_il2cpp" });
    await refused(/^unsupported_project: .*desktop is IL2CPP\. These builds use Mono/, { "ProjectSettings/ProjectSettings.asset": player("x", "\n    Android: 1\n    Standalone: 1") });
    await refused(/^unsupported_project: .*not Mono \(Unity's number 2\)/, { "ProjectSettings/ProjectSettings.asset": player("x", "\n    Standalone: 2") });
    await refused(/^scenes_missing: No scene is enabled/, { "ProjectSettings/EditorBuildSettings.asset": scenes([0, "Assets/Scenes/Main.unity"]) });
    // Unity 6000.3.19f1 builds a game without the missing scene and reports success.
    await refused(/^scenes_missing: Enabled in .*, but not in this revision:\nAssets\/Scenes\/Gone\.unity$/, { "ProjectSettings/EditorBuildSettings.asset": scenes([1, "Assets/Scenes/Main.unity"], [1, "Assets/Scenes/Gone.unity"], [1, "Packages/com.example.kit/Kit.unity"]) });
    assert.match(String(failure(await export_(t, { "client/ProjectSettings/ProjectVersion.txt": "x" }))), /^project_not_found: .*in the repository root\. This revision has one in: client\.$/);
  });

  test("a committed cache and lock are left out, and the license is never copied: it outlives the build", async t => {
    const built = await export_(t, { ...PROJECT, "Library/Bee/old.dll": "stale", "Temp/UnityLockfile": "" }, {}, { license: true });
    assert.deepEqual([built.done, existsSync(join(built.project, "Library")), existsSync(join(built.project, "Temp"))], [{ warnings: 0 }, false, false]);
    if (POSIX) assert.equal(readFileSync(join(built.home, "config", "unity3d", "Unity", "licenses", "UnityEntitlementLicense.xml"), "utf8"), "license");
    else {
      // Unity's licensing process can outlive the build and serve the user's open editor: nothing it starts with may be the build's.
      assert.deepEqual([built.own?.cwd, built.own?.env?.USERPROFILE], [join(built.dir, "user/AppData/Local/Unity"), join(built.dir, "user")]);
      for (const name of ["HOME", "UPM_CACHE_ROOT", "UPM_USER_CONFIG_FILE", "DOTNET_CLI_HOME"]) assert.ok(built.own?.env?.[name]?.startsWith(built.home), `${name} stays the build's`);
      mkdirSync(built.home, { recursive: true });
    }
    await removeTree(built.home); // as the builder removes a build's directories
    assert.deepEqual([existsSync(built.home), readFileSync(join(built.dir, LICENSES, "UnityEntitlementLicense.xml"), "utf8")], [false, "license"]);
  });

  test("a failure names its first cause: the license, then packages, then scripts, then Unity's last words", async t => {
    const words = async (code: number, lines: string) => failure(await export_(t, PROJECT, {}, { code, lines }));
    const script = String.raw`Assets\Scripts\Tool.cs(6,30): error CS0103: The name 'AssetDatabase' does not exist in the current context`;
    const packages = "An error occurred while resolving packages:\n  Project has invalid dependencies:\n    com.unity.cinemachine: Cannot connect to 'packages.unity.com' (error code: ECONNREFUSED).\n    com.unity.inputsystem: Package [com.unity.inputsystem@99.0.0] cannot be found\nExiting without the bug reporter. Application will terminate with return code 1";
    const aborted = "Error building Player because scripts had compiler errors\nAborting batchmode due to failure:\nError building Player because scripts had compiler errors\nExiting without the bug reporter.";
    assert.match(String(await words(198, `[Licensing::Module] Error: 'com.unity.editor.headless' was not found.\nNo valid Unity Editor license found. Please activate your license.`)), /^engine_not_licensed: .*the operator does, in Unity Hub/);
    assert.equal(await words(1, `${packages}\n${script}`), "packages_unavailable: com.unity.cinemachine: Cannot connect to 'packages.unity.com' (error code: ECONNREFUSED).\ncom.unity.inputsystem: Package [com.unity.inputsystem@99.0.0] cannot be found");
    assert.equal(await words(1, `${script}\n${script}\n${aborted}`), "script_errors: Assets/Scripts/Tool.cs:6: error CS0103: The name 'AssetDatabase' does not exist in the current context", "once, although Unity repeats it");
    assert.equal(await words(1, "Aborting batchmode due to fatal error:\nNo space on the build's disk\nmore"), "engine_failed: Unity could not build the project (exit code 1).\nNo space on the build's disk");
    assert.match(String(await words(1, Array.from({ length: 30 }, (_, i) => `Assets/A${i}.cs(1,1): error CS0246: x`).join("\n"))), /A19\.cs:1: .*\n… and 10 more$/);
    const recovered = new UnityErrors();
    recovered.line(script, "stdout");
    assert.deepEqual((await export_(t, PROJECT, {}, { lines: script })).done, { warnings: 1 }, "a game that was built all the same");
  });

  test("an export that ends well without a whole game fails", async t => {
    const without = async (outputs: Says["outputs"]) => failure(await export_(t, PROJECT, {}, { outputs })) as string;
    const exe = program("windows-x86_64");
    assert.match(await without(() => ({ "readme.txt": "x" })), /^output_missing: Unity exited normally, but made no windows-x86_64 program/);
    assert.match(await without(game => ({ [`${game}.exe`]: program("linux-x86_64") })), /made no windows-x86_64 program/);
    assert.match(await without(game => ({ [`${game}.exe`]: exe })), /no UnityPlayer\.dll, no .*_Data\/boot\.config, no .*_Data\/globalgamemanagers/);
    assert.deepEqual(await without(game => ({ [`${game}.exe`]: exe, "UnityPlayer.dll": "x", [`${game}_Data/boot.config`]: "x", [`${game}_Data/data.unity3d`]: "x" })), { warnings: 0 }, "a profile's compression packs the data into one file");

    // A directory has a size too, on Linux.
    const whole = (game: string) => ({ [`${game}.exe`]: exe, "UnityPlayer.dll": "x", [`${game}_Data/boot.config`]: "x", [`${game}_Data/globalgamemanagers`]: "x" });
    const spoiled = (file: string, how: (path: string) => object) => without(game => {
      const path = file.replace("*", game), { [path]: _, ...rest } = whole(game);
      return { ...rest, ...how(path) };
    });
    const packed = "*_Data/data.unity3d", player = /^output_missing: .*made no windows-x86_64 program/, data = /^output_missing: .*the game has no [^,]*_Data\/globalgamemanagers\.\n/;
    for (const how of [(path: string) => ({ [`${path}/placeholder`]: "x" }), (path: string) => ({ [path]: "" })]) {
      assert.match(await spoiled("UnityPlayer.dll", how), /^output_missing: .*the game has no UnityPlayer\.dll\.\n/);
      assert.match(await spoiled("*.exe", how), player);
      assert.match(await spoiled("*_Data/boot.config", how), /^output_missing: .*the game has no [^,]*_Data\/boot\.config\.\n/);
      assert.match(await spoiled("*_Data/globalgamemanagers", how), data);
      assert.match(await spoiled("*_Data/globalgamemanagers", path => how(packed.replace("*", path.split("_Data")[0]!))), data, "nor is the packed form a file");
    }
  });

  test("the log has nothing about the license, the machine or its user", () => {
    const hidden = unity.hides!();
    const lines = `Built from '6000.3/staging' branch
[Licensing::IpcConnector] Channel LicenseClient-somebody doesn't exist
OS: 'Windows 11  (10.0.26300) Core' Language: 'en'
Player connection [29632]  * "[IP] 192.0.2.7 [Port] 55504 [Id] WindowsEditor(7,SOMEBODYS-PC) [Debug] 1"
Failed to acquire global mutex Unity-LicenseClient-somebody.
Another instance of Unity.Licensing.Client is already running.
[Licensing::Client] Handshaking with LicensingClient:
  Version:                 1.18.1+9fbee8e
  Machine Id:              AAAAAAAAAAAAAAAAAAAAAAAAAAA=
[Licensing::Module] License group:
  Id: 1234567890123-UnityPersXXXX
  Product: Unity Personal
[Package Manager] Done resolving packages in 0.58 seconds
    indented, but not the license's
  Session Id:              0f5f223f7eb84c96a6d3d841c9cc1bf5
No valid Unity Editor license found. Please activate your license.`.split("\n");
    assert.deepEqual(lines.filter(l => !hidden(l)), [lines[0], lines[2], lines[12], lines[13], lines[15]]);
  });
});

describe("where Unity may run", () => {
  const load = async (dir: string, entries: object, development?: boolean) => {
    const lines: string[] = [];
    writeFileSync(join(dir, "engines.json"), JSON.stringify({ unity: entries }));
    const found = await loadInstallations(join(dir, "engines.json"), l => lines.push(l), development);
    return { versions: [...found.get("unity")?.keys() ?? []], said: lines.join("\n") };
  };

  test("only in development mode, only if the operator says so, and only an editor that runs", async t => {
    const dir = tempDir(t), allowed = { [VERSION]: { editor: process.execPath, experimental: true } };
    for (const development of [undefined, false]) assert.deepEqual(await load(dir, allowed, development), { versions: [], said: `engine: unity is not offered: it can't be isolated yet, so only a builder in development mode (sandbox "none") runs it` });
    const refused = async (entry: object, reason: RegExp, version = VERSION) => {
      const { versions, said } = await load(dir, { [version]: entry }, true);
      assert.deepEqual(versions, []);
      assert.match(said, reason);
    };
    await refused({ editor: process.execPath }, /"experimental": true in this entry allows them/);
    await refused({ editor: process.execPath, experimental: "yes" }, /experimental/);
    await refused({ experimental: true }, /it needs "editor"/);
    await refused({ editor: "missing", experimental: true }, /there is no editor at/);
    await refused({ editor: process.execPath, license: "missing", experimental: true }, /no licenses directory at/);
    mkdirSync(join(dir, LICENSES), { recursive: true });
    await refused({ editor: process.execPath, license: LICENSES, experimental: true }, /does not run here/); // Node.js knows no -version
    // Anything else would give the licensing process that the user's open editor shares a wrong home.
    if (!POSIX) for (const license of [undefined, "user"]) await refused({ editor: process.execPath, license, experimental: true }, /on Windows it needs "license", the folder AppData\/Local\/Unity\/licenses/);
    await refused({ editor: process.execPath, experimental: true }, /exact Unity 6 release/, "6000.3");
  });

  const skip = !POSIX && "a stand-in for Unity needs a shell script";
  /** Stands in for the editor: says its version, and otherwise does what `acts` says, or prints about the license and makes a game. */
  const standIn = (dir: string, version: string, acts = `echo '[Licensing::Module] License group:'\necho '  Id: 1234567890123-UnityPersXXXX'\necho "Building in $5"\ncp -r '${dir}/game/.' "$(dirname "$9")"`) => {
    write(dir, {
      "Editor/Unity": `#!/bin/sh\n[ "$1" = -version ] && echo ${version} && exit\n${acts}\n`,
      "Editor/Data/PlaybackEngines/LinuxStandaloneSupport/Variations/linux64_player_nondevelopment_mono/x": "",
      "game/Tiny.x86_64": program("linux-x86_64"), "game/UnityPlayer.so": "x", "game/Tiny_Data/globalgamemanagers": "x", "game/Tiny_Data/boot.config": "x",
    });
    chmodSync(join(dir, "Editor", "Unity"), 0o755);
  };

  test("an editor is offered only as the version it says it is", { skip }, async t => {
    const dir = tempDir(t), entry = { editor: "Editor/Unity", experimental: true };
    standIn(dir, VERSION);
    const { versions, said } = await load(dir, { [VERSION]: entry, "6000.3.2f1": entry }, true);
    assert.deepEqual(versions, [VERSION]);
    assert.match(said, /unity 6000\.3\.2f1 can't be used: .* is version 6000\.3\.19f1/);
  });

  /** One build in the development engine process, with such an editor. */
  const develop = async (t: T, acts?: string) => {
    const dir = tempDir(t), exchange = join(dir, "exchange"), engines = join(dir, "engines.json");
    standIn(dir, VERSION, acts);
    writeFileSync(engines, JSON.stringify({ unity: { [VERSION]: { editor: "Editor/Unity", experimental: true } } }));
    write(join(exchange, "source"), { ...PROJECT, "ProjectSettings/ProjectSettings.asset": player("Tiny") });
    const engine = await EngineProcess.start(engines, exchange, () => {});
    t.after(() => engine.close());
    assert.deepEqual(engine.engines, { unity: [VERSION] });
    let log = "";
    const done = await engine.build({ type: "build", recipe: parseRecipe({ engine: "unity", engineVersion: VERSION, platform: "linux-x86_64" }), maxPackageBytes: 1e6 }, f => { if (f.type === "log") log += f.text; });
    return { dir, engines, done, log };
  };

  test("the development engine process builds with it, the isolated one doesn't know it", { skip }, async t => {
    const { dir, engines, done, log } = await develop(t);
    assert.deepEqual(done, { type: "done", ok: true, engineBuild: VERSION, warnings: 0 }, log);
    assert.match(log, /Building in <project>\n/);
    assert.doesNotMatch(log, /Licens|UnityPers/);

    const socket = join(dir, "isolated");
    mkdirSync(socket);
    const main = fileURLToPath(new URL("../src/engine-main.ts", import.meta.url));
    const { stderr } = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", main, "--engines", engines, "--exchange", socket, "--socket"], { env: environment({}), timeout: 3000, encoding: "utf8" });
    assert.match(stderr, /unity is not offered.*\n.*no engine can be used/);
  });

  test("what the log leaves out is not in a failure's summary either, and the cause is still found", { skip }, async t => {
    const fails = async (acts: string, code: string, summary: string | RegExp) => {
      const { done, log } = await develop(t, acts);
      assert.ok(!done.ok, log);
      assert.equal(done.code, code);
      if (typeof summary === "string") assert.equal(done.summary, summary);
      else assert.match(done.summary, summary);
      for (const text of [done.summary, log]) assert.doesNotMatch(text, /Licensing::|LicenseClient|somebody|UnityPers/);
      return log;
    };
    const says = (...lines: string[]) => `cat <<'END'\n${lines.join("\n")}\nEND\n`;
    const aborting = "Aborting batchmode due to fatal error:", about = "[Licensing::Client] LicenseClient-somebody", id = "  Id: 1234567890123-UnityPersXXXX", failed = "Unity could not build the project (exit code 1).";

    const log = await fails(`${says(aborting, about, id, "No space on the build's disk")}exit 1`, "engine_failed", `${failed}\nNo space on the build's disk`);
    assert.match(log, /Aborting batchmode due to fatal error:\nNo space on the build's disk\n/);
    await fails(`${says(aborting, about)}exit 1`, "engine_failed", failed);
    await fails(`${says(aborting, about, "No valid Unity Editor license found. Please activate your license.")}exit 1`, "engine_not_licensed", /^Unity found no valid license on this builder\./);
    await fails(says("Error building Player: LicenseClient-somebody"), "output_missing", "Unity exited normally, but made no linux-x86_64 program.");
    // A message about the license goes on after a line of the other stream.
    const mixed = await fails(`echo '${about}'; sleep 0.3; echo 'a warning' >&2; sleep 0.3; echo '${id}'; exit 1`, "engine_failed", failed);
    assert.match(mixed, /a warning\n/);
  });
});
