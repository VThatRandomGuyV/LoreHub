/**
 * `lorehub-lore report --store` arguments (criterion 1) and the diagnostic helpers.
 * Without --store, the command behaves as before (see lore.test.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePath } from "@lorehub/lore-client";
import { isRepositoryPath } from "@lorehub/report-store";
import { parseArgs, parseCommand, DEFAULT_REPORT_LIMITS } from "../src/lorehub-lore.ts";
import { findForbidden, forbiddenStrings, storedCommitReport } from "../src/report/sanitize.ts";

const CLI = fileURLToPath(new URL("../src/lorehub-lore.ts", import.meta.url));
const ID = "0123456789abcdef0123456789abcdef";
const HASH = "ab".repeat(32);
const base = ["report", "--url", "lore://127.0.0.1:41337/repo", "--repository-id", ID, "--revision", HASH, "--store", "reports"];

test("--store with a full hash and repository id parses, with the default limits", () => {
  assert.deepEqual(parseCommand(base), {
    mode: "store", url: "lore://127.0.0.1:41337/repo", repositoryId: ID, revision: HASH, store: "reports", replace: false, limits: DEFAULT_REPORT_LIMITS,
  });
  assert.deepEqual(DEFAULT_REPORT_LIMITS, { maxHandledFiles: 500, maxFileBytes: 64 * 1024 * 1024, timeoutMs: 600_000, heapMiB: 1024 });
  const c = parseCommand([...base, "--replace", "--max-files", "3", "--max-file-mib", "2", "--timeout-s", "5", "--heap-mib", "256"]);
  assert.deepEqual("mode" in c && c.mode === "store" && [c.replace, c.limits], [true, { maxHandledFiles: 3, maxFileBytes: 2 * 1024 * 1024, timeoutMs: 5000, heapMiB: 256 }]);
});

test("criterion 1: --store refuses a short hash, a branch specifier, --instance, or a missing or invalid --repository-id", () => {
  const without = (flag: string) => { const a = [...base]; const i = a.indexOf(flag); a.splice(i, 2); return a; };
  const withValue = (flag: string, value: string) => base.map((v, i) => (base[i - 1] === flag ? value : v));
  const cases: [string, string[]][] = [
    ["short hash", withValue("--revision", HASH.slice(0, 12))],
    ["upper-case hash", withValue("--revision", HASH.toUpperCase())],
    ["branch specifier", withValue("--revision", "main@2")],
    ["latest", withValue("--revision", "main@LATEST")],
    ["no revision", without("--revision")],
    ["--instance", ["report", "--instance", "C:/work", "--repository-id", ID, "--revision", HASH, "--store", "reports"]],
    ["--instance and --url", [...base, "--instance", "C:/work"]],
    ["no repository id", without("--repository-id")],
    ["short repository id", withValue("--repository-id", ID.slice(1))],
    ["non-hex repository id", withValue("--repository-id", `${ID.slice(1)}g`)],
    ["a server URL without a repository", withValue("--url", "lore://127.0.0.1:41337")],
    ["a nested path", withValue("--url", "lore://127.0.0.1:41337/a/b")],
    ["credentials", withValue("--url", "lore://u:p@127.0.0.1:41337/repo")],
    ["another scheme", withValue("--url", "https://127.0.0.1/repo")],
    ["zero files", [...base, "--max-files", "0"]],
    ["fractional size", [...base, "--max-file-mib", "1.5"]],
    ["negative timeout", [...base, "--timeout-s", "-1"]],
    ["tiny heap", [...base, "--heap-mib", "8"]],
    ["repeated flag", [...base, "--store", "other"]],
  ];
  for (const [label, argv] of cases) assert.ok("error" in parseCommand(argv), label);
});

test("store-only flags are refused without --store; print mode is unchanged", () => {
  for (const extra of [["--replace"], ["--repository-id", ID], ["--max-files", "3"]]) {
    assert.ok("error" in parseCommand(["report", "--url", "lore://h:1/r", ...extra]), extra.join(" "));
  }
  assert.deepEqual(parseArgs(["report", "--url", "lore://h:1/r", "--revision", "main@2"]), { url: "lore://h:1/r", revision: "main@2" });
});

test("criterion 1: the CLI exits 2 and writes nothing for refused --store arguments", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-args-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, "reports");
  for (const revision of ["main@2", HASH.slice(0, 8)]) {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, "report", "--url", "lore://127.0.0.1:1/repo",
      "--repository-id", ID, "--revision", revision, "--store", store], { encoding: "utf8" });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /full 64-character lower-case hex hash/);
    assert.equal(r.stdout, "");
  }
  assert.equal(existsSync(store), false, "the store was not created");
});

test("forbidden strings are found in keys and values, directories as paths (the rules are in report-store's forbidden.test.ts)", () => {
  const forbidden = forbiddenStrings({ url: "lore://Host:1/repo", serverUrl: "lore://host:1", directories: ["C:\\Users\\me\\Store\\", "/home/me"] });
  assert.ok(forbidden.includes("host:1"));
  assert.equal(findForbidden({ a: ["fine", { b: "see c:/users/ME/store/x" }] }, forbidden), "C:\\Users\\me\\Store");
  assert.equal(findForbidden({ "/home/me/x": 1 }, forbidden), "/home/me");
  assert.equal(findForbidden({ a: "LORE://HOST:1/repo" }, forbidden), "lore://Host:1/repo");
  assert.equal(findForbidden({ a: "Content/homes/me.uasset" }, forbidden), null);
  // Issue #72: a repository path that merely looks like a home directory is not one. It was refused before.
  assert.equal(findForbidden({ a: "Content/home/me.uasset" }, forbidden), null);
});

test("F031: the stored handler_error summary is a fixed string whatever the handler is called", () => {
  const generic = "The file could not be read by its handler.";
  const handlers: [string | undefined, string][] = [
    ["uasset-diff", "The file could not be read as a supported Unreal package"],
    ["some-other-handler", generic], ["", generic], [undefined, generic],
    ["__proto__", generic], ["constructor", generic], ["toString", generic], ["hasOwnProperty", generic], ["valueOf", generic],
  ];
  for (const [handler, summary] of handlers) {
    const stored = storedCommitReport({
      schema: "lorehub.commit-report/v1", source: { system: "lore" }, repository: { id: ID }, revision: { id: HASH, parents: [], base: null }, status: "partial", warnings: [],
      files: [{
        path: "a.uasset", kind: "modified", contentChanged: true, before: { path: "a.uasset" }, after: { path: "a.uasset" },
        processing: { status: "error", code: "handler_error", handler, output: { status: "error", summary: ["free text"], warnings: ["free text"], result: { status: "error", changes: [] } } },
      }],
    });
    const output = stored.files[0].processing.output!;
    assert.deepEqual([output.summary, output.warnings], [[summary], []], String(handler));
  }
});

test("the store's repository path rule agrees with lore-client's validatePath", () => {
  for (const path of ["a", "a/b.uasset", "Content/x y.txt", "", "/a", "a//b", "a/./b", "a/../b", "a\\b", "a\0b", "a/", "."]) {
    let browserOk = true;
    try { validatePath(path, false); } catch { browserOk = false; }
    assert.equal(isRepositoryPath(path), browserOk, JSON.stringify(path));
  }
});
