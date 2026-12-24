// The forbidden-string check (issue #72): text of real game projects passes, a path of this
// machine never does. The lists are written out, so POSIX and Windows rules run on every platform.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findForbidden, forbiddenStrings, machineDirectories } from "../src/index.ts";

const SERVER = { url: "lore://lore.example.test:41337/game", serverUrl: "lore://lore.example.test:41337" };
const list = (...directories: string[]) => forbiddenStrings({ ...SERVER, directories });

/** A LoreHub that runs as root in a container, with short directories: the hardest case for a game project. `/tmp/lorehub` is how machineDirectories() lists `/tmp`. */
const POSIX = list("/tmp/lorehub", "/root", "/home/me", "/Users/me", "/data", "/config/", "/var/lib/lorehub", "/root/lorehub-data");
const WINDOWS = list("C:\\Users\\me\\AppData\\Local\\Temp\\", "C:\\Users\\me", "\\\\nas\\share\\lorehub");

/** Every string both as a value and as a key. */
const found = (s: string, forbidden: string[]) => {
  const hits = [findForbidden({ files: [{ path: "a", value: s }] }, forbidden), findForbidden({ [s]: 1 }, forbidden)];
  assert.equal(hits[0], hits[1], s);
  return hits[0];
};

test("text of game projects is not taken for a directory of the server", () => {
  for (const s of [
    // TextMesh Pro, as Unity writes it (the paths of issue #72).
    "Assets/TextMesh Pro/Resources/TMP Settings.asset", "Assets/TextMesh Pro/Shaders/TMPro.cginc.meta", "Assets/TextMesh Pro/Shaders/TMP_SDF.shader",
    // Folders named like a server's.
    "tmp/a.png", "Assets/tmp/a.png", "Assets/Data/Items.asset", "Game/Config/DefaultEngine.ini", "Tools/config/config.h", "Content/home/me.uasset", "UI/Home/Menu.tscn",
    "Assets/Foo (Old)/tmp/a.png", "Packages/com.example.kit/Samples~/tmp/a.png", "Assets/C#/tmp/a.cs", "Assets/素材/tmp/a.png", "Assets/旧（1）/tmp/a.png", "Assets/🎮/tmp/a.png",
    "Assets//tmp/a.png", "./tmp/a.png", "../tmp/Enemy", "**/tmp/**", "…/tmp/a.png", "Tools/Notepad++/config/langs.xml", "C++/data/a.h",
    "Content/Folder: directory moved from Content/tmp",
    // Engine paths, URLs and paths of other machines.
    "/Game/Config/Table.Table", "/Script/Engine.Actor", "res://tmp/level.tscn", "user://data/save.json", "https://example.com/tmp/a.png", "C:/tmp/rock.fbx", "path D:/data/rock.fbx",
    "/home/melissa/rock.fbx", "/tmpfs/a", "C:/Users/me/Desktop/rock.fbx", "https://example.com/Users/me", "https://example.com:8080/Users/me/a.png",
    // A folder of the project named like the home directory.
    "Assets/Users/me/Sandbox.unity", "/Game/Users/me/BP_Test.BP_Test", "(Path=\"_Project/Users/me\")", "+Assets/Users/me/a.png", "Unity 6/Users/me/a.png", "…ets/Users/me/a.png", "…/Users/me/a.png",
    // Unity objects named like a server's directory, below names that end like a sentence; what others put in /tmp.
    "Button /tmp: m_IsActive 1 → 0", "=== UI ===/tmp_title: added", "Managers:/config: m_IsActive 1 → 0", "=== UI ===/config_panel: added", "[UI]/config/Icon: added",
    "run /tmp/build.sh", "cannot write to /tmp.", "HOME=/root", "/config",
    // Absolute Godot node paths, where Godot's own syntax says so: a NodePath in either form, a script saved in the scene, a connection's id.
    `target: NodePath("/root/Global") → NodePath("/root/Main/Player Two:position:x")`, `NodePath("/root")`, `NodePath("/root/Main/%Player:material:shader_parameter/tint")`,
    `conn:["Button","pressed","/root/Global","_on_pressed"]`, `script/source = "get_node(\\"/root/Global\\").play()"`, `NodePath("/root/Main/A very long na…`,
    `target: ^"/root/Global" → ^"/root/Main"`, `Array[NodePath]([NodePath("/root/A"), NodePath("/root/B/C")])`, `{"text":"NodePath(\\"/root/Global\\")"}`,
    `if has_node("/root/Global"): get_node_or_null( "/root/Main/Boss").queue_free()`, `var hud = $\\"/root/Main/Player HUD\\"`,
    // A long value shortened at its start, anywhere before the quote.
    `paths: …ath("/root/Main/A"), NodePath("/root/Main/B")]`, `…("/root/Main/A")`,
  ]) assert.equal(found(s, POSIX), null, s);
});

test("a directory of the server is found wherever an absolute path can stand", () => {
  for (const [s, dir] of [
    ["/data/", "/data"], ["/data/reports/a.json", "/data"], ["//data/a", "/data"],
    ["ENOENT: no such file or directory, open '/data/a'", "/data"], ["at run (/data/a.js:1:2)", "/data"], ["at file:///data/a.js:1:2", "/data"],
    ["path=/data/a", "/data"], ["cwd:/data/a", "/data"], ["a,/data/b", "/data"], ["[/data/a]", "/data"], ["<path>/data/a</path>", "/data"], ["{\"dir\":\"/data/a\"}", "/data"], ["`/data/a`", "/data"], ["“/data/a”", "/data"],
    ["C:/x → /data/a", "/data"], ["Assets/data/a.png: cannot read /data/a", "/data"], ["PATH=/usr/bin:/home/me/bin", "/home/me"],
    ["/home/me", "/home/me"], ["HOME=/home/me", "/home/me"], ["/home/me.old/a", "/home/me"], ["see /config/runner.config.json", "/config"],
    ["/tmp/lorehub-lore-a1/content-3", "/tmp/lorehub"], ["cannot open '/tmp/lorehub-lore-a1'", "/tmp/lorehub"],
    // Where no word ends before the path: a line break as the differs write it, the `+` of an Unreal list, a compiler option, a tag, a path that climbs out of the project.
    [String.raw`node Log: text "Build log:\nok" → "Build log:\n/home/me/game/build.sh: line 3: not found"`, "/home/me"], [String.raw`"a\t/home/me"`, "/home/me"], [String.raw`"a\u001b/home/me"`, "/home/me"],
    [String.raw`"see\n/config/runner.config.json"`, "/config"],
    ["[Core.System] Paths: entries reordered: +../../../Engine/Content, +/home/me/UE/Content", "/home/me"], ["entries reordered: +/data/a, +/usr/b", "/data"], ["+/usr/b, +/data/a", "/data"],
    ["--compiler-flags=-I/home/me/sdk/include -L/home/me/sdk/lib", "/home/me"],
    ["[code]/home/me/.config/game[/code]", "/home/me"], ["../../../home/me/audio/Game.wproj", "/home/me"], ["file://localhost/home/me/art/rock.blend", "/home/me"], ["ssh://git@host/home/me/game", "/home/me"],
    ["#!/home/me/bin/python", "/home/me"], ["$HOME/home/me", "/home/me"], ["Assets/Users/me/a.png: cannot read /Users/me/a.png", "/Users/me"],
    ["/var/lib/lorehub/data/jobs.db", "/var/lib/lorehub"], ["/var/lib/lorehub-runner/work/1", "/var/lib/lorehub"],
    // Under root's home: a path in quotes that nothing says is Godot's (it can be a message), also in the forms of a serialized one and beside a real node path.
    ["cannot read \"/root/private/backup\"", "/root"], ["open \"/root/backup\"", "/root"], ["\"/root/private/backup\"", "/root"], ["open(\"/root/private/backup\")", "/root"], ["{\"dir\":\"/root/private/backup\"}", "/root"],
    [String.raw`{"error":"cannot read \"/root/private/backup\""}`, "/root"], ["[\"/root/private\",\"/root/backup\"]", "/root"], ["cwd=\"/root/work\"", "/root"], ["copy conn:[\"/root/private/backup\"]", "/root"],
    [`NodePath("/root/Global"): cannot read "/root/private/backup"`, "/root"], [`myNodePath("/root/private/backup")`, "/root"], [`target_node("/root/private/backup")`, "/root"], [`…"/root/private/backup"`, "/root"], [`…read("/root/private/backup")`, "/root"],
    // Everything else that is not exactly a node path, and LoreHub's own directories always.
    [`NodePath("/root/.ssh/id_ed25519")`, "/root"], [`get_node("/root/app/server.log")`, "/root"],
    ["\"/root/.ssh/id_ed25519\"", "/root"], ["\"/root/app/server.log\"", "/root"], ["\"/root/bin:/usr/bin\"", "/root"], ["cannot open /root/secret", "/root"], ["open '/root/secret'", "/root"],
    ["at file:///root/app/main", "/root"], ["/root/secret", "/root"], ["NodePath(\"/root/lorehub-data\")", "/root/lorehub-data"], ["NodePath(\"/root/lorehub-data/reports\")", "/root/lorehub-data"],
    [`"/root/${"a/".repeat(2000)}b"`, "/root"],
  ] as const) assert.equal(found(s, POSIX), dir, s);
});

test("Windows directories are found in any case and with either slash, whole names only", () => {
  const home = "C:\\Users\\me", temp = "C:\\Users\\me\\AppData\\Local\\Temp";
  for (const [s, dir] of [
    ["C:\\Users\\me", home], ["see c:/users/ME/store/x", home], ["file:///C:/Users/me/a.js:1:2", home], ["\\\\?\\C:\\Users\\me\\a", home], ["\"C:\\\\Users\\\\me\\\\a\"", home],
    ["open 'c:\\users\\me\\appdata\\local\\temp\\lorehub-1\\a'", temp], ["\\\\NAS\\share\\LoreHub\\data", "\\\\nas\\share\\lorehub"],
  ] as const) assert.equal(found(s, WINDOWS), dir, s);
  for (const s of ["C:\\Users\\melissa\\a", "D:\\Users\\me\\a", "Content/Users/me/a.uasset", "Assets/nas/share/lorehub/a", "/tmp/a", "Assets/TextMesh Pro/Resources/TMP Settings.asset"]) assert.equal(found(s, WINDOWS), null, s);
});

test("server addresses are found as text in any case; a one-word host only where it is an address", () => {
  const strings = list("/tmp");
  assert.ok(strings.includes("lore.example.test:41337"));
  for (const s of ["LORE://LORE.example.test:41337/other", "connect to lore.example.test:41337 failed", "https://lore.example.test:41337"]) assert.ok(found(s, strings), s);
  // lore://lore: "lore" is in every report (source.system), so the bare name can't be searched for.
  const word = forbiddenStrings({ url: "lore://lore/game", serverUrl: "lore://lore", directories: [] });
  assert.equal(findForbidden({ system: "lore", client: "@lore-vcs/sdk 0.16.0", path: "Content/Lore/Folklore.uasset" }, word), null);
  for (const s of ["lore://lore/game", "https://lore/game", "https://LORE", "see https://lore.", "lore://ci:secret@lore/game", "https://user:token@Lore:8443/x", "tcp connect to lore:41337"]) assert.ok(found(s, word), s);
  // Godot's paths look like a URL on that host, and other hosts can start with its name.
  for (const s of ["res://lore/icon.png", "res://lore", "user://lore/save.json", "uid://lore", "https://lore.example.com/game", "https://lore-wiki/game", "https://lorem/ipsum", "//lore comment"]) assert.equal(found(s, word), null, s);
  // A token or another process's string is searched as it is.
  assert.equal(found("bearer EYJhbGci.payload", ["eyJhbGci.payload"]), "eyJhbGci.payload");
});

test("the list: links are followed, a drive or root is never in it, both processes share this machine's directories", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-forbidden-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "link"), "junction");
  const strings = list(join(dir, "link") + sep, join(dir, "missing"), parse(dir).root);
  assert.ok(strings.includes(join(dir, "link")) && strings.includes(realpathSync.native(join(dir, "real"))), "the name given and the real path");
  assert.ok(strings.includes(join(dir, "missing")));
  assert.ok(strings.every(s => s.length > 3));
  assert.ok(machineDirectories().includes(homedir()));
  assert.ok(machineDirectories().includes(fileURLToPath(new URL("../../../", import.meta.url))), "this installation");
});

test("the temp directory: as it is when it is this user's own, only LoreHub's folders in the shared /tmp", { skip: process.platform === "win32" && "Windows has no shared one" }, t => {
  const before = process.env.TMPDIR;
  t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  process.env.TMPDIR = "/var/folders/ab/T/";
  assert.ok(machineDirectories().includes("/var/folders/ab/T"));
  process.env.TMPDIR = "/tmp";
  assert.ok(machineDirectories().includes("/tmp/lorehub") && !machineDirectories().includes("/tmp"));
});
