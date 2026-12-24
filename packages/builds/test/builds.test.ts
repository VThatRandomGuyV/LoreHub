import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HIDDEN_PATH, MAX_SUMMARY_CHARS, parseRecipe, plainText, planRetention, RecipeError, recipeKey, summaryText, withoutLocalPaths, type KeptPackage, type Recipe } from "@lorehub/builds";

const GODOT = { engine: "godot", engineVersion: "4.8", platform: "windows-x86_64" };

describe("recipes", () => {
  test("one normal form, whatever the operator left out or wrote with a trailing slash", () => {
    const plain: Recipe = { engine: "godot", engineVersion: "4.8", projectDir: "", platform: "windows-x86_64", options: {} };
    assert.deepEqual(parseRecipe(GODOT), plain);
    assert.deepEqual(parseRecipe({ ...GODOT, projectDir: ".", options: {} }), plain);
    assert.equal(parseRecipe({ ...GODOT, projectDir: "client/game/" }).projectDir, "client/game");
    assert.deepEqual(parseRecipe(parseRecipe({ ...GODOT, options: { preset: "Steam build" } })).options, { preset: "Steam build" });
  });

  test("what is not a fixed recipe is refused, with a reason", () => {
    const refused = (change: object, reason: RegExp) => assert.throws(() => parseRecipe({ ...GODOT, ...change }), (e: Error) => e instanceof RecipeError && reason.test(e.message), JSON.stringify(change));
    refused({ engine: "unreal" }, /engine must be one of: godot/);
    refused({ engine: "constructor" }, /engine must be one of/);
    for (const engineVersion of ["4", "4.x", "latest", "4.8.0", "4.08", "4.8-stable", "5.0", "4.8 "]) refused({ engineVersion }, /exact Godot 4 release/);
    refused({ engineVersion: "4.2.2" }, /4\.3 or later/);
    refused({ platform: "macos" }, /platform must be one of/);
    for (const projectDir of ["../other", "/etc", "a/../b", "a//b", "C:\\game", "a\nb"]) refused({ projectDir }, /project directory/);
    // There is no way to add a command or a flag.
    refused({ command: "rm -rf /" }, /unknown recipe setting "command"/);
    refused({ options: { args: "--script" } }, /unknown Godot option "args"/);
  });

  test("Unity: exact releases, desktop targets only, and a profile that can only be a file under Assets", () => {
    const UNITY = { engine: "unity", engineVersion: "6000.3.19f1", platform: "windows-x86_64" };
    const refused = (change: object, reason: RegExp) => assert.throws(() => parseRecipe({ ...UNITY, ...change }), (e: Error) => e instanceof RecipeError && reason.test(e.message), JSON.stringify(change));
    for (const engineVersion of ["6000", "6000.3", "6000.3.19", "6000.3.19f1c1", "6000.4.0b2", "6000.03.19f1", "2022.3.62f1", "7000.0.1f1", "latest", " 6000.3.19f1"]) refused({ engineVersion }, /exact Unity 6 release/);
    refused({ platform: "web" }, /Unity builds are for windows-x86_64 and linux-x86_64, not for web/);
    refused({ platform: "macos" }, /platform must be one of/);
    refused({ options: { preset: "Steam" } }, /unknown Unity option "preset"/);
    assert.throws(() => parseRecipe({ ...GODOT, options: { profile: "Assets/a.asset" } }), /unknown Godot option "profile"/);

    const profile = "Assets/Settings/Build Profiles/Löwe & Co (v1.2).asset";
    assert.deepEqual(parseRecipe(parseRecipe({ ...UNITY, options: { profile } })).options, { profile });
    for (const wrong of [
      "", "Assets", "Assets/", "Assets/Windows", "Assets/Windows.unity", "Assets/Windows.asset/", "Windows.asset", "assets/Windows.asset", "ProjectSettings/x.asset", "Packages/kit/x.asset",
      "../Assets/x.asset", "Assets/../x.asset", "Assets/../../x.asset", "Assets/./x.asset", "Assets//x.asset", "Assets/.. /x.asset", "Assets/a./x.asset", "Assets/.asset", "Assets/.hidden/x.asset",
      "/Assets/x.asset", "/etc/x.asset", "C:/Assets/x.asset", "C:\\Assets\\x.asset", "\\\\host\\Assets\\x.asset", "Assets\\x.asset", "Assets/a\\..\\x.asset", "Assets/x.asset:stream.asset", "Assets/a\nb.asset", "Assets/a\0.asset", "Assets/*.asset", `Assets/${"a".repeat(260)}.asset`,
    ]) refused({ options: { profile: wrong } }, /the build profile/);
    refused({ options: { profile: 7 } }, /the build profile/);
  });

  test("the key covers everything the recipe fixes, and stays the same between releases", () => {
    const key = recipeKey(parseRecipe(GODOT));
    // Changing this value makes every finished build unknown: raise RECIPE_VERSION on purpose instead.
    assert.equal(key, "172d5e8304f018254738f56f67a1082e62c8eb9d86575e26bc3584c64bd62a69");
    const others = [{ engineVersion: "4.8.1" }, { projectDir: "game" }, { platform: "linux-x86_64" }, { platform: "web" }, { options: { preset: "Demo" } }].map(c => recipeKey(parseRecipe({ ...GODOT, ...c })));
    assert.equal(new Set([key, ...others]).size, 6);
  });
});

describe("engine output as plain text", () => {
  test("colours, titles, links, control and direction characters are gone; text, tabs and lines stay", () => {
    assert.equal(plainText("\x1b[1;31mERROR:\x1b[0m\tLöwe 🦁\r\nnext\rlast"), "ERROR:\tLöwe 🦁\nnext\nlast");
    assert.equal(plainText("\x1b]0;title\x07a\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\b\0\x08\x7f\x9b"), "alinkb");
    assert.equal(plainText("abc\u202egnp.exe\u2066x"), "abcgnp.exex");
  });

  test("a local path is hidden to the end of its line, in every form; what a developer needs stays", () => {
    const hidden: Array<[line: string, shown: string]> = [
      ["The engine could not be started: spawn /opt/private/godot-4.8/godot ENOENT", "The engine could not be started: spawn "],
      ["ERROR: Can't open '/srv/My Engines/o'brien/godot 4.8/x.exe'.", "ERROR: Can't open '"],
      ["C:\\Engines\\Godot 4.8\\godot.exe: gone", ""], ["at c:/Engines/godot", "at "], ["at \\\\nas\\engines\\godot", "at "],
      ['{"p":"C:\\\\Engines\\\\godot"}', '{"p":"'], ['{"p":"\\/opt\\/x"}', '{"p":"'],
      ["PATH=/usr/bin:/opt/x", "PATH="], ["~/engines/godot", ""], ["file:///opt/x", ""], ["res:///opt/x", "res:"], ["res://a.gd:/opt/x", "res://a.gd:"],
    ];
    for (const [line, shown] of hidden) assert.equal(withoutLocalPaths(`before\n${line}\nafter`), `before\n${shown}${HIDDEN_PATH}\nafter`, line);
    for (const line of [
      "   at: GDScript::reload (res://scripts/score.gd:6)", 'scripts/score.gd:6: Identifier "a/b" not declared', "<project>/my scenes/a.tscn, <editor> --headless <output>\\g.exe",
      "Godot Engine v4.8 - https://godotengine.org", "n/a, 3/4 and / or, café/x, ../x, core/io/file.cpp:5", "<b>x</b>",
    ]) assert.equal(withoutLocalPaths(line), line);
  });

  test("a summary is a few short lines", () => {
    assert.equal(summaryText("\n\x1b[31m one  \n\n two\n"), " one\n two");
    const many = summaryText(Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(1000)}`).join("\n"));
    assert.ok(many.length <= MAX_SUMMARY_CHARS);
    assert.match(summaryText(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n")), /line 11\n… and 28 more lines \(see the log\)$/);
  });
});

describe("which packages are kept", () => {
  const kept = (buildId: number, configurationId: string, bytes: number, last = false, inUse = true): KeptPackage => ({ buildId: String(buildId), configurationId, inUse, last, bytes, finishedAt: buildId });

  test("the last successful one of each configuration stays even when nothing else fits", () => {
    const packages = [kept(1, "a", 60), kept(2, "a", 60, true), kept(3, "b", 60, true)];
    assert.deepEqual(planRetention(packages, { keep: 5, maxBytes: 1000 }), { remove: [], fits: true });
    assert.deepEqual(planRetention(packages, { keep: 1, maxBytes: 1000 }), { remove: ["1"], fits: true });
    assert.deepEqual(planRetention(packages, { keep: 5, maxBytes: 150 }), { remove: ["1"], fits: true });
    assert.deepEqual(planRetention(packages, { keep: 5, maxBytes: 150 }, 40), { remove: ["1"], fits: false }, "the last passing packages are not given up for a new one");
  });

  test("a removed configuration's packages go first, then the oldest", () => {
    const packages = [kept(1, "a", 50), kept(2, "a", 50), kept(3, "a", 50, true), kept(4, "gone", 50, false, false)];
    assert.deepEqual(planRetention(packages, { keep: 5, maxBytes: 150 }), { remove: ["4"], fits: true });
    assert.deepEqual(planRetention(packages, { keep: 5, maxBytes: 100 }), { remove: ["4", "1"], fits: true });
  });

  test("the last successful one need not have finished last, nor belong to a configuration in use itself", () => {
    const packages = [kept(1, "a", 50, true), kept(2, "a", 50), kept(3, "gone", 50, true, false), kept(4, "gone", 50, false, false)];
    assert.deepEqual(planRetention(packages, { keep: 1, maxBytes: 1000 }), { remove: ["4", "2"], fits: true });
    assert.deepEqual(planRetention(packages, { keep: 5, maxBytes: 100 }), { remove: ["4", "2"], fits: true });
  });
});
