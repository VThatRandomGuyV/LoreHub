/**
 * The engine process's parts (docs/builds.md, "Engine process", "Godot") without Godot: its
 * output here is what Godot 4.8 and 4.4.1 printed for real projects.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseRecipe } from "@lorehub/builds";
import { BuildError, type EngineRun } from "../src/adapter.ts";
import { loadInstallations, runBuild } from "../src/engine.ts";
import { engineFrame, FrameReader, MAX_FRAME_BYTES, type EngineFrame } from "../src/frames.ts";
import { godot, GodotErrors } from "../src/godot.ts";
import { writePackage } from "../src/package.ts";
import { killTree, pathNames, POSIX, removeTree, type Killing } from "../src/processes.ts";
import { EngineProcess } from "../src/sandbox.ts";
import { wrongPage } from "../src/web-page.ts";
import { program, tempDir, write, type T } from "./files.ts";

const PROJECT = `config_version=5\n[application]\nconfig/name="Orbit: Courier"\nconfig/features=PackedStringArray("4.8", "Forward Plus")\n`;
const preset = (i: number, name: string, platform: string, options = "") => `[preset.${i}]\nname="${name}"\nplatform="${platform}"\n[preset.${i}.options]\nbinary_format/architecture="x86_64"\n${options}\n`;
const PRESETS = preset(0, "Web", "Web") + preset(1, "Steam", "Windows Desktop") + preset(2, "Itch", "Windows Desktop", "binary_format/embed_pck=true") + preset(3, "Tux", "Linux");

/** What Godot 4.8 exports for the Web with a preset's defaults (its icons left out), as far as the adapter looks. */
const WEB = {
  "index.html": `<!DOCTYPE html><html><body><canvas id="canvas"></canvas><script src="index.js"></script><script>
const GODOT_CONFIG = {"args":[],"executable":"index","gdextensionLibs":[]};
const engine = new Engine(GODOT_CONFIG); // see https://docs.godotengine.org
engine.startGame({ 'onProgress': function (current, total) {} });
</script></body></html>`,
  "index.js": "js", "index.wasm": "\0asm\x01", "index.pck": "GDPC\x03", "index.audio.worklet.js": "js", "index.audio.position.worklet.js": "js", "index.png": "png",
};

/** Builds a project with a Godot that prints `lines`, exits with `code` and writes `outputs` in the export step. */
async function export_(t: T, files: Record<string, string>, recipe: object = {}, says: { import?: string; export?: string; code?: number; outputs?: string[]; web?: Record<string, string>; templates?: string[] } = {}) {
  const dir = tempDir(t), source = join(dir, "source"), output = join(dir, "output"), templates = join(dir, "templates");
  write(source, { ".keep": "", ...files });
  for (const name of says.templates ?? ["windows_release_x86_64.exe", "linux_release.x86_64", "web_nothreads_release.zip"]) write(templates, { [name]: "" });
  mkdirSync(output);
  const r = parseRecipe({ engine: "godot", engineVersion: "4.8", platform: "windows-x86_64", ...recipe });
  const commands: string[][] = [], phases: string[] = [], logged: string[] = [];
  const run: EngineRun = {
    source, project: join(source, r.projectDir), output, home: join(dir, "home"), recipe: r,
    phase: name => void phases.push(name), log: line => void logged.push(line),
    async run(_program, args, onLine) {
      commands.push(args.map(a => a.replace(source, "<source>").replace(output, "<output>").replaceAll("\\", "/")));
      const exporting = args.includes("--export-release"), target = args.at(-1)!;
      for (const line of ((exporting ? says.export : says.import) ?? "").split("\n")) onLine?.(line, "stderr");
      if (!exporting) return 0;
      if (r.platform === "web") {
        write(output, says.web ?? WEB);
        return says.code ?? 0;
      }
      if (says.outputs?.includes("program") ?? true) writeFileSync(target, program(r.platform));
      if (says.outputs?.includes("pck") ?? true) writeFileSync(target.replace(/\.(exe|x86_64)$/, ".pck"), "data");
      return says.code ?? 0;
    },
  };
  const installation = { engineBuild: "4.8.stable.official", version: "4.8", editor: "godot", templates };
  const done = await godot.build(run, installation).catch((e: unknown) => e as BuildError);
  return { done, commands, phases, logged, output: readdirSync(output).sort(), presets: () => readFileSync(join(run.project, "export_presets.cfg"), "utf8") };
}

describe("Godot", () => {
  test("imports, then exports with the project's first preset for the platform", async t => {
    const built = await export_(t, { "game/project.godot": PROJECT, "game/export_presets.cfg": PRESETS }, { projectDir: "game" });
    assert.deepEqual(built, { ...built, done: { warnings: 0 }, phases: ["import", "export"], output: ["Orbit Courier.exe", "Orbit Courier.pck"] });
    assert.deepEqual(built.commands, [
      ["--headless", "--path", "<source>/game", "--import"],
      ["--headless", "--path", "<source>/game", "--export-release", "Steam", "<output>/Orbit Courier.exe"],
    ]);
  });

  test("a preset by name, an embedded data file, and a default preset for a project without one", async t => {
    const files = { "project.godot": PROJECT, "export_presets.cfg": PRESETS };
    const named = await export_(t, files, { options: { preset: "Itch" } }, { outputs: ["program"] });
    assert.deepEqual([named.done, named.commands[1]![4]], [{ warnings: 0 }, "Itch"], "no separate .pck is expected");
    assert.deepEqual((await export_(t, files, { platform: "linux-x86_64" })).commands[1]!.slice(4), ["Tux", "<output>/Orbit Courier.x86_64"]);

    const missing = (await export_(t, files, { options: { preset: "Nope" } })).done as BuildError;
    assert.deepEqual([missing.code, missing.detail], ["preset_not_found", `The project has no export preset "Nope". It has: "Web" (Web), "Steam" (Windows Desktop), "Itch" (Windows Desktop), "Tux" (Linux).`]);
    assert.match(((await export_(t, files, { options: { preset: "Tux" } })).done as BuildError).detail, /is for Linux x86_64; this configuration builds windows-x86_64/);

    const added = await export_(t, { "project.godot": PROJECT, "export_presets.cfg": preset(0, "Web", "Web") });
    assert.equal(added.commands[1]![4], "LoreHub default");
    assert.match(added.presets(), /\[preset\.1\]\n\nname="LoreHub default"\nplatform="Windows Desktop"/);
  });

  test("the Web is exported to index.html, with the template that the preset's options need", async t => {
    const web = (options: string, says: Parameters<typeof export_>[3] = {}) =>
      export_(t, { "project.godot": PROJECT, "export_presets.cfg": `${preset(0, "Steam", "Windows Desktop")}[preset.1]\nname="Browser"\nplatform="Web"\n[preset.1.options]\n${options}\n` }, { platform: "web" }, says);
    const built = await web("variant/thread_support=false");
    assert.deepEqual([built.done, built.commands[1]!.slice(3), built.output], [{ warnings: 0 }, ["--export-release", "Browser", "<output>/index.html"], Object.keys(WEB).sort()]);
    assert.match(built.logged.at(-1)!, /no thread support, so it needs no special headers/);

    const needed = async (options: string) => ((await web(options, { templates: [] })).done as BuildError).detail.split(" ").at(-1);
    assert.deepEqual(await Promise.all(["", "variant/thread_support=true", "variant/extensions_support=true", "variant/thread_support=true\nvariant/extensions_support=true"].map(needed)),
      ["web_nothreads_release.zip.", "web_release.zip.", "web_dlink_nothreads_release.zip.", "web_dlink_release.zip."]);
    assert.deepEqual((await web(`custom_template/release="res://web.zip"`, { templates: [] })).done, { warnings: 0 }, "the project brings its own template");
    const threaded = await web("variant/thread_support=true", { templates: ["web_release.zip"] });
    assert.match(threaded.logged.at(-1)!, /thread support\. Its web server must .*Cross-Origin-Opener-Policy: same-origin.*Cross-Origin-Embedder-Policy: require-corp/);

    const added = await export_(t, { "project.godot": PROJECT }, { platform: "web" });
    assert.deepEqual([added.done, added.commands[1]![4]], [{ warnings: 0 }, "LoreHub default"]);
    assert.match(added.presets(), /platform="Web"[^]*\[preset\.0\.options\]\n\nvariant\/thread_support=false\n$/);
    const wrongPreset = (await export_(t, { "project.godot": PROJECT, "export_presets.cfg": PRESETS }, { options: { preset: "Web" } })).done as BuildError;
    assert.match(wrongPreset.detail, /"Web" is for Web; this configuration builds windows-x86_64/);
  });

  test("a Web export that no browser could run fails, although Godot exits 0", async t => {
    const failed = async (web: Record<string, string>, options = "") => {
      const { done } = await export_(t, { "project.godot": PROJECT, "export_presets.cfg": `[preset.0]\nname="Web"\nplatform="Web"\n[preset.0.options]\n${options}\n` }, { platform: "web" }, { web, templates: ["web_nothreads_release.zip", "web_dlink_nothreads_release.zip"] });
      return done instanceof BuildError ? `${done.code}: ${done.detail.trim()}` : done;
    };
    const { "index.html": page, "index.pck": _, ...rest } = WEB;
    assert.equal(await failed({ ...rest, "index.js": "" }), "output_missing: Godot exited normally, but the Web export has no index.html, no index.js, no index.pck.");
    assert.equal(await failed({ ...WEB, "index.wasm": "<html>" }), "output_missing: Godot exited normally, but index.wasm can't be read by a browser.");
    assert.match(String(await failed({ ...WEB, "index.html": page.replace(`<script src="index.js"></script>`, `<!-- <script src="index.js"></script> -->`) })), /^output_missing: .*index\.html does not load Godot's script \(index\.js\)\. The preset's custom HTML shell must/);
    assert.match(String(await failed(WEB, "variant/extensions_support=true")), /no index\.side\.wasm/);
    assert.match(String(await failed(WEB, "progressive_web_app/enabled=true")), /no index\.manifest\.json, no index\.service\.worker\.js, no index\.offline\.html/);
  });

  test("a page has to load, set up and start the engine in what a browser runs", () => {
    const load = `<script src="index.js"></script>`, config = `{"args":[],"executable":"index"}`, start = `new Engine(${config}).startGame();`;
    const good: Record<string, string> = {
      "Godot's own": WEB["index.html"],
      "Godot's documented minimum": `<canvas id="canvas"></canvas>${load}<script>var engine = new Engine(${config}); engine.startGame();</script>`,
      "file names of its own, without the settings": `${load}<script>const e = new Engine(); Promise.all([e.init('index'), e.preloadFile('index.pck')]).then(() => e.start({ args: ['--main-pack', 'index.pck'] }));</script>`,
      "a click starts it, the script has a version": `<script type="text/javascript" src="./index.js?v=2"></script><script>const engine = new Engine(${config});</script><button onclick="engine.startGame()">Play</button>`,
      "settings as JSON, in one line with an address": `${load}<script type="application/json" id="c">${config}</script><script type="module">const home="https://example.test";new window.Engine(JSON.parse(c.text)).startGame()</script>`,
    };
    for (const [what, page] of Object.entries(good)) assert.equal(wrongPage(page), null, what);

    const noScript = "does not load Godot's script (index.js)", noStart = "loads Godot's script, but never starts the game";
    const bad: Array<[what: string, page: string, wrong: string]> = [
      ["the script is commented out", `<!-- ${load} --><script>${start}</script>`, noScript],
      ["only the settings", `<script>const GODOT_CONFIG = ${config};</script>`, noScript],
      ["the script is in a template", `<template>${load}</template><script>${start}</script>`, noScript],
      ["the script is text", `<textarea>${load}</textarea><script>const s = 'src="index.js"'; ${start}</script>`, noScript],
      ["a type that doesn't run", `<script type="text/plain" src="index.js"></script><script>${start}</script>`, noScript],
      ["copied from an earlier export", WEB["index.html"].replaceAll("index", "mygame"), noScript],
      ["the script and the settings, but no start", `${load}<script>const GODOT_CONFIG = ${config};</script>`, noStart],
      ["the start is commented out", `${load}<script>const c = ${config};\n// ${start}\n/* ${start} */</script>`, noStart],
      ["the start is a string", `${load}<script>const c = ${config}, help = "new Engine(c).startGame()";</script>`, noStart],
      ["no settings", `${load}<script>new Engine({}).startGame();</script>`, "does not have the settings of this export"],
    ];
    for (const [what, page, wrong] of bad) assert.equal(wrongPage(page), wrong, what);
  });

  test("a game whose scripts don't compile fails, although Godot exports it and exits 0", async t => {
    const files = { "project.godot": PROJECT, "export_presets.cfg": PRESETS };
    const output = [
      "[  82% ] savepack | Storing File: res://audio/hum.wav.import",
      `SCRIPT ERROR: Parse Error: Cannot assign a value of type "String" as "int".`, "   at: GDScript::reload (res://scripts/main.gd:4)",
      `ERROR: Failed to load script "res://scripts/main.gd" with error "Parse error".`, "   at: load (modules/gdscript/gdscript_resource_format.cpp:50)",
    ].join("\n");
    const failed = (await export_(t, files, {}, { export: output })).done as BuildError;
    assert.deepEqual([failed.code, failed.detail], ["script_errors", `scripts/main.gd:4: Cannot assign a value of type "String" as "int".`]);
    assert.deepEqual((await export_(t, files, {}, { import: output })).done, { warnings: 2 }, "the import step also reports scripts the game doesn't use");
    const harmless = "ERROR: Plugin is not attached to debugger.\n   at: get_session (editor/debugger/editor_debugger_node.cpp:1)\nWARNING: x\n   at: f (a.cpp:1)\nERROR: Unable to load fontconfig, system font support is disabled.\n   at: get_system_font_path (platform/linuxbsd/os_linuxbsd.cpp:837)";
    assert.deepEqual((await export_(t, files, {}, { export: harmless })).done, { warnings: 0 });
  });

  test("an export that ends without a game fails with Godot's last words", async t => {
    const files = { "project.godot": PROJECT, "export_presets.cfg": PRESETS };
    const words = "ERROR: Cannot export project with preset \"Steam\" due to configuration errors:\nNo export template found at the expected path:\n   at: _fs_changed (editor/editor_node.cpp:1500)";
    const failed = (await export_(t, files, {}, { export: words, code: 1, outputs: [] })).done as BuildError;
    assert.deepEqual([failed.code, failed.detail], ["engine_failed", "Godot could not export the project (exit code 1).\nCannot export project with preset \"Steam\" due to configuration errors:\nNo export template found at the expected path:"]);
    for (const outputs of [[], ["program"]]) assert.equal(((await export_(t, files, {}, { outputs })).done as BuildError).code, "output_missing");
  });

  test("projects this editor can't build are refused before it runs", async t => {
    const refused = async (code: string, detail: RegExp, files: Record<string, string>) => {
      const { done, commands } = await export_(t, files);
      assert.ok(done instanceof BuildError && done.code === code && detail.test(done.detail), String((done as BuildError).detail));
      assert.deepEqual(commands, []);
    };
    await refused("project_not_found", /no project\.godot in the repository root\. This revision has one in: client\/game\./, { "client/game/project.godot": PROJECT });
    await refused("engine_version_mismatch", /last saved with Godot 4\.10; this configuration builds with 4\.8/, { "project.godot": PROJECT.replace("4.8", "4.10") });
    await refused("unsupported_project", /C# project/, { "project.godot": PROJECT.replace("Forward Plus", "C#") });
    await refused("unsupported_project", /not a Godot 4 project/, { "project.godot": PROJECT.replace("version=5", "version=4") });
  });

  test("errors are read per stream, so mixed output doesn't mix messages", () => {
    const errors = new GodotErrors();
    errors.line("ERROR: Invalid export preset name: Nope.", "stderr");
    errors.line("[  85% ] savepack | Storing File: res://a", "stdout");
    errors.line("The following presets were detected:", "stderr");
    errors.line("   at: _fs_changed (editor/editor_node.cpp:1487)", "stderr");
    errors.line("ERROR: cut off", "stderr"); // no location follows: not counted as whole
    assert.deepEqual([...errors.messages], ["Invalid export preset name: Nope.\nThe following presets were detected:"]);
  });
});

test("a program is run in the project, its output is logged without the machine's paths, and its failure is the build's", async t => {
  const exchange = tempDir(t), templates = tempDir(t);
  write(exchange, { "source/project.godot": PROJECT, "source/export_presets.cfg": PRESETS });
  write(templates, { "windows_release_x86_64.exe": "" });
  const frames: EngineFrame[] = [];
  // Node.js stands in for the editor: it doesn't know --headless, says so and exits with 9.
  const installations = new Map([["godot" as const, new Map([["4.8", { engineBuild: "4.8.stable.test", version: "4.8", editor: process.execPath, templates }]])]]);
  const request = { type: "build" as const, recipe: parseRecipe({ engine: "godot", engineVersion: "4.8", platform: "windows-x86_64" }), maxPackageBytes: 1e6 };
  await runBuild(request, exchange, installations, async f => void frames.push(f), new AbortController().signal);
  assert.deepEqual(frames.at(-1), { type: "done", ok: false, code: "engine_failed", summary: "Godot could not import the project (exit code 9).", engineBuild: "4.8.stable.test" });
  const log = frames.flatMap(f => (f.type === "log" ? [f.text] : [])).join("");
  assert.match(log, /<editor>: bad option: --headless/, "people who can read the repository see this log: no path of the builder's machine in it");

  frames.length = 0;
  rmSync(join(exchange, "work"), { recursive: true });
  await runBuild({ ...request, recipe: { ...request.recipe, engineVersion: "4.7" } }, exchange, installations, async f => void frames.push(f), new AbortController().signal);
  assert.equal((frames.at(-1) as { code?: string }).code, "engine_not_installed");
});

test("ending an engine process that runs as a child ends the engine too", { skip: !POSIX && "a stand-in for Godot needs a shell script; the next test is for Windows" }, async t => {
  const dir = tempDir(t), exchange = join(dir, "exchange"), pidFile = join(dir, "godot.pid");
  // Stands in for Godot: it says its version, and otherwise runs until it is killed.
  write(dir, {
    godot: `#!/bin/sh\n[ "$1" = --version ] && echo 4.8.stable.test && exit\necho $$ > '${pidFile}'\nexec sleep 600\n`,
    "templates/version.txt": "4.8.stable", "templates/windows_release_x86_64.exe": "",
    "engines.json": JSON.stringify({ godot: { "4.8": { editor: "godot", templates: "templates" } } }),
  });
  chmodSync(join(dir, "godot"), 0o755);
  mkdirSync(exchange);
  const said: string[] = [];
  const engine = await EngineProcess.start(join(dir, "engines.json"), exchange, line => said.push(line));
  t.after(() => engine.close());
  assert.deepEqual(engine.engines, { godot: ["4.8"] }, said.join("\n"));
  write(join(exchange, "source"), { "project.godot": PROJECT });
  const built = engine.build({ type: "build", recipe: parseRecipe({ engine: "godot", engineVersion: "4.8", platform: "windows-x86_64" }), maxPackageBytes: 1e6 }, () => {}).then(() => "built", () => "ended");
  const pid = async () => { for (let i = 0; i < 400; i++, await sleep(25)) if (existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n")) return Number(readFileSync(pidFile, "utf8")); return 0; };
  const running = await pid();
  assert.ok(running > 0);
  await engine.close();
  assert.equal(await built, "ended");
  assert.throws(() => process.kill(running, 0), { code: "ESRCH" });
});

describe("on Windows, ending a build spares what the user's other programs share", { skip: POSIX && "Windows only" }, () => {
  const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
  /** A stand-in for Unity, which has started a licensing process (it works in `cwd`) and a program of its own. */
  async function unity(t: T, cwd?: string) {
    const dir = tempDir(t), shared = join(dir, "Unity.Licensing.Client.exe");
    copyFileSync(join(process.env.SystemRoot!, "System32", "PING.EXE"), shared);
    // A direct child of Node.js would end with it, whoever kills it; Unity's children don't.
    const script = `const { spawn } = require("node:child_process");
      const shared = spawn(${JSON.stringify(shared)}, ["-n", "60", "127.0.0.1"], { cwd: ${JSON.stringify(cwd ?? dir)}, detached: true, stdio: "ignore" });
      const own = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
      console.log(JSON.stringify([shared.pid, own.pid])); setTimeout(() => {}, 60000);`;
    const editor = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const [licensing, own] = JSON.parse(String(await new Promise(said => editor.stdout.once("data", said)))) as [number, number];
    /** Which of the three still run. */
    const running = () => ({ editor: alive(editor.pid!), own: alive(own), licensing: alive(licensing) });
    const end = async () => { for (const pid of [editor.pid!, own, licensing]) if (alive(pid)) process.kill(pid); await sleep(200); };
    return { dir, editor, running, end };
  }

  test("and what those hold doesn't stop the cleanup", async t => {
    const dir = tempDir(t), exchange = join(dir, "exchange"), elsewhere = join(dir, "elsewhere");
    write(exchange, { "source/Library/deep/er/big.dll": "x", "source/file": "x", "work/home/x": "x" });
    write(elsewhere, { "mine.txt": "mine" });
    symlinkSync(elsewhere, join(exchange, "source", "link"), "junction");
    const u = await unity(t, join(exchange, "source"));
    try {
      assert.deepEqual(await killTree(u.editor), { running: false, left: null });
      await sleep(100);
      assert.deepEqual(u.running(), { editor: false, own: false, licensing: true });

      await assert.rejects(removeTree(exchange), { code: /^E(?:BUSY|PERM|ACCES|NOTEMPTY)$/ });
      assert.deepEqual(readdirSync(exchange, { recursive: true }), ["source"], "only the directory in use is left, and it is empty");
    } finally {
      await u.end();
    }
    await removeTree(exchange);
    assert.deepEqual([existsSync(exchange), readFileSync(join(elsewhere, "mine.txt"), "utf8")], [false, "mine"]);
  });

  /** PowerShell as it can fail, and what is then said. */
  const failures: Record<string, [how: (dir: string) => Partial<Killing>, says: RegExp]> = {
    "PowerShell is missing": [dir => ({ tree: () => [join(dir, "none.exe")] }), /^PowerShell could not be run \(ENOENT\)\. /],
    "PowerShell can't be started": [dir => { write(dir, { "no.exe": "not a program" }); return { tree: () => [join(dir, "no.exe")] }; }, /^PowerShell could not be run \(\w+\)\. /],
    "PowerShell fails": [() => ({ tree: () => [process.execPath, "-e", "console.error('Access denied\\n  at line 1'); process.exit(1)"] }), /^PowerShell failed \(exit code 1: Access denied\)\. /],
    "PowerShell can't end everything": [() => ({ tree: () => [process.execPath, "-e", "process.stdout.write('bee.exe (12)'); process.exitCode = 1"] }), /^these could not be ended: bee\.exe \(12\)\. /],
    "PowerShell gives no answer": [() => ({ tree: () => [process.execPath, "-e", "setTimeout(() => {}, 60000)"], treeMs: 400 }), /^PowerShell gave no answer within 0\.4 s\. /],
  };
  for (const [name, [how, says]] of Object.entries(failures)) test(`also when ${name}: only the program itself is ended, and that is said`, async t => {
    const u = await unity(t);
    try {
      const began = performance.now(), { running, left } = await killTree(u.editor, how(u.dir));
      assert.ok(performance.now() - began < 5000);
      assert.equal(running, false);
      assert.match(left!, says);
      assert.ok(left!.endsWith(`Process ${u.editor.pid} has ended; programs it had started may still run`), left!);
      assert.deepEqual(u.running(), { editor: false, own: true, licensing: true });
    } finally {
      await u.end();
    }
  });

  test("also when nothing can end the program: that is said, and nobody waits for it", async t => {
    const u = await unity(t);
    try {
      for (const one of [() => {}, () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); }]) {
        const began = performance.now(), { running, left } = await killTree(u.editor, { tree: () => [join(u.dir, "none.exe")], one, goneMs: 200 });
        assert.ok(performance.now() - began < 3000);
        assert.equal(running, true);
        assert.match(left!, /\(ENOENT\)\. Process \d+ still runs; programs it had started may still run$/);
      }
      assert.deepEqual(u.running(), { editor: true, own: true, licensing: true });
    } finally {
      await u.end();
    }
    // Its number may be another program's by now.
    assert.deepEqual(await killTree(u.editor, { one: () => assert.fail("nothing is left to end") }), { running: false, left: `it had ended by itself before. Process ${u.editor.pid} has ended; programs it had started may still run` });
  });
});

test("the machine's paths are named, whatever slashes and case the engine uses", () => {
  const named = pathNames([["C:\\x\\source", "<project>"], ["C:\\x", "<build>"]], "win32");
  assert.equal(named("c:/X/Source/main.gd, C:\\x\\work, C:\\xy"), "<project>/main.gd, <build>\\work, <build>y");
  assert.equal(pathNames([["/e/source", "<project>"]], "linux")("/e/source/a /E/source/a"), "<project>/a /E/source/a");
});

test("installed engines: one that can't be used is reported and the others stay", async t => {
  const dir = tempDir(t), lines: string[] = [];
  write(dir, { "engines.json": JSON.stringify({ godot: { "4.8": { editor: "missing", templates: "t" }, "4.4.1": { editor: process.execPath, templates: "t" }, "4": {}, "4.5": {} }, unreal: { "5.6": {} } }) });
  assert.equal((await loadInstallations(join(dir, "engines.json"), l => lines.push(l))).size, 0);
  for (const said of [/godot 4\.8 can't be used: there is no editor/, /godot 4\.4\.1 can't be used: .* is version v\d+/, /godot 4 can't be used: .*exact Godot 4 release/, /godot 4\.5 can't be used: it needs "editor" and "templates"/, /doesn't know: unreal/]) {
    assert.ok(lines.some(l => said.test(l)), `${said}\n${lines.join("\n")}`);
  }
});

/** Name and Unix mode of each file, from the ZIP's own directory. */
function zipEntries(file: string): Record<string, string> {
  const b = readFileSync(file), entries: Record<string, string> = {};
  for (let at = b.readUInt32LE(b.length - 22 + 16); b.readUInt32LE(at) === 0x02014b50;) {
    const name = b.readUInt16LE(at + 28);
    entries[b.toString("utf8", at + 46, at + 46 + name)] = ((b.readUInt32LE(at + 38) >>> 16) & 0o777).toString(8);
    at += 46 + name + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  return entries;
}

test("the package is exactly the output, with Linux programs executable, within its limit, and without links", async t => {
  const dir = tempDir(t), output = join(dir, "output"), target = join(dir, "package.zip");
  write(output, { "Game.x86_64": program("linux-x86_64"), "Game.pck": "data", "data/Löwe.txt": "x" });
  assert.deepEqual(await writePackage(output, target, 1e6), { files: 3, unpacked: 133, bytes: statSync(target).size });
  assert.deepEqual(zipEntries(target), { "Game.pck": "644", "Game.x86_64": "755", "data/Löwe.txt": "644" });

  const refused = (code: string) => (e: unknown) => e instanceof BuildError && e.code === code;
  await assert.rejects(writePackage(output, join(dir, "small.zip"), 100), refused("output_too_large"));
  symlinkSync(tempDir(t), join(output, "elsewhere"), "junction");
  await assert.rejects(writePackage(output, join(dir, "link.zip"), 1e6), refused("output_missing"));
  mkdirSync(join(dir, "nothing"));
  await assert.rejects(writePackage(join(dir, "nothing"), join(dir, "none.zip"), 1e6), refused("output_missing"));
});

test("frames: split and joined chunks, and nothing but the known shapes", () => {
  const got: unknown[] = [];
  const reader = new FrameReader(f => got.push(f));
  const bytes = Buffer.from(`{"type":"phase","phase":"import"}\n{"type":"log","text":"é"}\n`);
  for (const b of bytes) reader.push(Buffer.from([b]));
  assert.deepEqual(got.map(engineFrame), [{ type: "phase", phase: "import" }, { type: "log", text: "é" }]);
  assert.throws(() => new FrameReader(() => {}).push(Buffer.alloc(MAX_FRAME_BYTES + 1)), /too long/);
  assert.throws(() => reader.push(Buffer.from("not json\n")));
  for (const bad of [null, {}, { type: "phase", phase: "\x1b[2J" }, { type: "ready", engines: { godot: "4.8" } }, { type: "done", ok: true, engineBuild: "x" }, { type: "done", ok: false, code: "x", summary: "s".repeat(9000), engineBuild: "" }]) assert.equal(engineFrame(bad), null);
  assert.deepEqual(engineFrame({ type: "ready", engines: { godot: ["4.8"], unreal: ["5.6"] } }), { type: "ready", engines: { godot: ["4.8"] } });
});
