import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loreReport, parseArgs } from "../src/lorehub-lore.ts";
import { openRevision } from "@lorehub/lore-client";

test("lorehub-lore report takes exactly one of --url and --instance", () => {
  assert.deepEqual(parseArgs(["report", "--url", "lore://h:1/r", "--revision", "main@2"]), { url: "lore://h:1/r", revision: "main@2" });
  assert.deepEqual(parseArgs(["report", "--instance", "C:/work/repo"]), { instance: "C:/work/repo" });
  for (const bad of [[], ["report"], ["report", "--url"], ["report", "--url", "a", "--instance", "b"], ["report", "--url", "a", "--json", "x"], ["diff", "--url", "a"]]) {
    assert.equal(parseArgs(bad), null, bad.join(" "));
  }
});

// ── Live: a Lore server with a repository seeded by scripts/seed-lore-test-repo.ts ──
// Set LOREHUB_LORE_URL (e.g. lore://127.0.0.1:41337/lorehub-test) to run these.

const URL_ = process.env.LOREHUB_LORE_URL;
const live = { skip: !URL_ && "set LOREHUB_LORE_URL to a repository seeded by scripts/seed-lore-test-repo.ts" };
const sample = (name: string) => fileURLToPath(new URL(`../../../samples/${name}.uasset`, import.meta.url));
const row = (f: { path: string; kind: string; processing: { status: string; output?: { summary: string[] } } }) =>
  [f.path, f.kind, f.processing.status, ...(f.processing.status === "diffed" ? [f.processing.output!.summary] : [])];

test("live: revision 2 is reported file by file, through a temporary bare clone", live, async () => {
  const r = await loreReport({ url: URL_!, revision: "main@2" });
  assert.equal(r.status, "partial"); // Content/Broken.uasset cannot be decoded
  assert.equal(r.source.access, "temporary bare clone");
  assert.deepEqual([r.repository.name, r.revision.number, r.revision.parents.length, r.revision.base === r.revision.parents[0]], ["lorehub-test", 2, 1, true]);
  assert.deepEqual(r.files.map(row), [
    ["Content/AI/BB_AI_Base.uasset", "removed", "skipped"],
    ["Content/AI/BB_Exp.uasset", "modified", "diffed", ["Key removed: TargetActor (Object)", "Key added: FollowTarget (Object)"]],
    ["Content/AI/BP_AIBaseController.uasset", "removed", "skipped"],
    ["Content/AI/Blackboards/BB_AI_Base.uasset", "added", "skipped"], // moved on disk: Lore reports delete + add
    ["Content/Blueprints/BP_Exp.uasset", "modified", "diffed", ["Variable renamed: Health → HitPoints (float)"]],
    ["Content/Blueprints/BP_New.uasset", "added", "skipped"],
    ["Content/Broken.uasset", "modified", "error"],
    ["Content/Materials/M_Exp.uasset", "modified", "diffed", [ // a class without a verified differ: compared generically
      "Object added: M_Exp.MaterialExpressionConstant_0 (MaterialExpressionConstant)",
      'Object M_Exp.M_ExpEditorOnlyData: ExpressionCollection = {"Expressions":["M_Exp.MaterialExpressionConstant_0"]} (previously not saved: the class default, value unknown)',
      "Partial comparison: generic comparison of Material is not verified (see warnings)",
    ]],
    ["Docs/notes.txt", "modified", "unsupported"],
  ]);
  assert.match(r.files[6].processing.reason!, /after: not a readable \.uasset/);
  assert.equal(r.files[8].processing.reason, "no handler for this file type");
  assert.deepEqual(r.warnings, ["Content/AI/Blackboards: directory added"]);
});

test("live: the first revision has no parent; every file is added", live, async () => {
  const r = await loreReport({ url: URL_!, revision: "main@1" });
  assert.equal(r.status, "ok");
  assert.deepEqual([r.revision.parents, r.revision.base], [[], null]);
  assert.equal(r.files.length, 7);
  assert.ok(r.files.every(f => f.kind === "added" && f.processing.status === "skipped"));
});

test("live: contents read back from Lore are the bytes that were committed", { skip: live.skip || (!existsSync(sample("BP_Exp-RenameVar-Before")) && "local samples missing") }, async () => {
  const r2 = await openRevision({ url: URL_!, revision: "main@2" });
  try {
    const bp = r2.changes.find(c => c.path === "Content/Blueprints/BP_Exp.uasset")!;
    assert.deepEqual(Buffer.from(await bp.before!.read()), readFileSync(sample("BP_Exp-RenameVar-Before")));
    assert.deepEqual(Buffer.from(await bp.after!.read()), readFileSync(sample("BP_Exp-RenameVar-After")));
  } finally {
    r2.close();
  }
  const r1 = await openRevision({ url: URL_!, revision: "main@1" }); // first revision: read by path and revision
  try {
    const notes = r1.changes.find(c => c.path === "Docs/notes.txt")!;
    assert.equal(new TextDecoder().decode(await notes.after!.read()), "LoreHub integration test repository.\nRevision 1.\n");
  } finally {
    r1.close();
  }
});

test("live: an unknown revision or repository is status error with Lore's reason", live, async () => {
  const noRev = await loreReport({ url: URL_!, revision: "main@99" });
  assert.deepEqual([noRev.status, noRev.files], ["error", []]);
  assert.match(noRev.error!, /revision not found: main@99/);
  const noRepo = await loreReport({ url: URL_!.replace(/[^/]+$/, "lorehub-does-not-exist") });
  assert.equal(noRepo.status, "error");
  assert.match(noRepo.error!, /repository clone failed .*Not found/);
});
