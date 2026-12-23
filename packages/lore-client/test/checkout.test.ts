/** A build's checkout (docs/builds.md, "Checkout") with a fake Lore session: no server, no SDK. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { badName, CheckoutError, checkoutRevision, type CheckoutSession } from "../src/checkout.ts";
import { LoreCallError } from "../src/sdk.ts";

const REPOSITORY = "a".repeat(32), REVISION = "b".repeat(64);
type Node = string | { [name: string]: Node } | { link: true } | { program: string };

/** A session over one tree: a string is a file's content, an object a directory. */
function fakeSession(tree: { [name: string]: Node }, over: Partial<CheckoutSession> = {}) {
  const nodes: Node[] = [tree], content = new Map<string, string>(), calls: string[] = [];
  const session: CheckoutSession = {
    async memoryStoreOpen(remote) { calls.push(`open ${remote}`); return 1; },
    async treeLoad(_store, repository, revision) { calls.push(`load ${repository} ${revision}`); return 2; },
    async treeInfo() { return { revision: REVISION, parents: ["", ""], creationTimestamp: 0, authorIdentity: "" }; },
    async treeResolve() { return 0; },
    async treeEntries(_tree, node) {
      return Object.entries(nodes[node] as { [name: string]: Node }).map(([name, value]) => {
        const nodeId = nodes.push(value) - 1, address = { hash: `h${nodeId}`, context: `c${nodeId}` };
        const file = typeof value === "string" ? value : typeof (value as { program?: unknown }).program === "string" ? (value as { program: string }).program : null;
        if (file !== null) content.set(address.hash, file);
        return { nodeId, name, kind: file !== null ? 1 : (value as { link?: true }).link ? 2 : 0, size: file === null ? 0 : Buffer.byteLength(file), mode: typeof value === "string" ? 0 : 1, address };
      });
    },
    async getFiles(_store, repository, items) {
      calls.push(`get ${items.length} of ${repository}`);
      for (const { address, path } of items) writeFileSync(path, content.get(address.hash)!);
    },
    async treeClose() { calls.push("close tree"); },
    async storageClose() { calls.push("close store"); },
    ...over,
  };
  return { session, calls };
}

function setup(t: { after(fn: () => unknown): void }) {
  const directory = mkdtempSync(join(tmpdir(), "lorehub-checkout-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, request: { serverUrl: "lore://h:1", repositoryId: REPOSITORY, revision: REVISION, directory, limits: { maxFiles: 10, maxBytes: 100 } } };
}
const refusal = (code: string, message: RegExp) => (e: unknown) => e instanceof CheckoutError && e.code === code && message.test(e.message);

test("writes the whole tree by repository id and revision: empty directories, empty files and the executable bit too", async t => {
  const { directory, request } = setup(t);
  const { session, calls } = fakeSession({ "project.godot": "config", scenes: { "main.tscn": "scene", empty: {} }, "zero.txt": "", "run.sh": { program: "#!/bin/sh" } });
  assert.deepEqual(await checkoutRevision(request, "linux", session), { files: 4, bytes: 20 });
  assert.deepEqual(readdirSync(directory, { recursive: true }).map(p => String(p).replaceAll("\\", "/")).sort(), ["project.godot", "run.sh", "scenes", "scenes/empty", "scenes/main.tscn", "zero.txt"]);
  assert.equal(readFileSync(join(directory, "scenes", "main.tscn"), "utf8"), "scene");
  if (process.platform !== "win32") assert.deepEqual([statSync(join(directory, "run.sh")).mode & 0o111, statSync(join(directory, "zero.txt")).mode & 0o111], [0o111, 0]);
  assert.deepEqual(calls, ["open lore://h:1", `load ${REPOSITORY} ${REVISION}`, `get 4 of ${REPOSITORY}`, "close tree", "close store"]);
});

test("what can't be checked out exactly as recorded is refused by its path, and nothing is downloaded", async t => {
  const { request } = setup(t);
  for (const [tree, platform, message] of [
    [{ game: { addon: { link: true } } }, "linux", /"game\/addon" is a link to another repository/],
    [{ game: { "aux.txt": "x" } }, "win32", /"game\/aux.txt" can't be checked out: Windows does not allow its name/],
    [{ "A.png": "1", "a.png": "2" }, "win32", /"a.png" can't be checked out: this system doesn't tell it apart from "A.png"/],
    [{ "..": "x" }, "linux", /it is not a file name/],
  ] as Array<[{ [name: string]: Node }, NodeJS.Platform, RegExp]>) {
    const { session, calls } = fakeSession(tree);
    await assert.rejects(checkoutRevision(request, platform, session), refusal("unsupported_content", message));
    assert.deepEqual(calls.slice(2), ["close tree", "close store"]);
  }
  assert.deepEqual(["ok.txt", "a:b", "NUL", "trail.", "a\\b"].map(n => badName(n, "win32") === null), [true, false, false, false, false]);
  assert.equal(badName("a:b", "linux"), null);
});

test("limits, a revision the repository doesn't have, and a server that answers with something else", async t => {
  const { directory, request } = setup(t);
  await assert.rejects(checkoutRevision({ ...request, limits: { maxFiles: 1, maxBytes: 100 } }, "linux", fakeSession({ a: "1", b: "2" }).session), refusal("too_large", /more than 1 files/));
  await assert.rejects(checkoutRevision({ ...request, limits: { maxFiles: 10, maxBytes: 1024 } }, "linux", fakeSession({ a: "x".repeat(1025) }).session), refusal("too_large", /larger than/));
  await assert.rejects(checkoutRevision(request, "linux", fakeSession({}, { async treeLoad() { throw new LoreCallError("revision tree load", 79, "Not found"); } }).session), refusal("revision_not_found", /no such revision/));
  await assert.rejects(checkoutRevision(request, "linux", fakeSession({}, { async memoryStoreOpen() { throw new LoreCallError("storage open", 5, "connection refused"); } }).session), refusal("failed", /could not be opened.*connection refused/));
  await assert.rejects(checkoutRevision(request, "linux", fakeSession({}, { async treeInfo() { return { revision: "c".repeat(64), parents: ["", ""], creationTimestamp: 0, authorIdentity: "" }; } }).session), refusal("failed", /answered with revision ccc/));
  await assert.rejects(checkoutRevision(request, "linux", fakeSession({ a: "12345" }, { async getFiles(_s, _r, items) { writeFileSync(items[0]!.path, "12"); } }).session), refusal("failed", /"a" was written with 2 of 5 bytes/));
  await assert.rejects(checkoutRevision(request, "linux", fakeSession({ b: "1" }).session), refusal("failed", /not empty/), "never over the files of another checkout");
  rmSync(join(directory, "a"));
  await assert.rejects(checkoutRevision({ ...request, revision: "main" }, "linux", fakeSession({}).session), refusal("failed", /full revision hash/), "never a name that can move");
  mkdirSync(join(directory, "d"));
});
