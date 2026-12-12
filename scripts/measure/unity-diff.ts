/**
 * Peak memory and time of the Unity differ (docs/unity-diff.md, "Measurements"; Y-D12).
 *
 *   node --experimental-strip-types --no-warnings scripts/measure/unity-diff.ts [--only name,name] [--heap MiB]
 *
 * Each case writes its two versions to a new temporary directory (removed at the end), then
 * diffs them in a child process started as the report worker is (`--max-old-space-size=1024`,
 * DEFAULT_REPORT_LIMITS.heapMiB; --heap sets another, to find the smallest that suffices). The child reads both files, collects garbage, then:
 *   1. reads both sides with one shared Budget and builds both side models, collects garbage
 *      and records the heap still in use (the retained two-sided model);
 *   2. drops them, collects garbage, and times one diffBytes call (the handler's work).
 * It reports the retained heap, the diff time, the peak resident set over the baseline taken
 * before step 1 (process.resourceUsage().maxRSS), and the outcome. Inputs are synthetic and
 * shaped like editor output (docs/design/unity-diff-research.md, 9.2.5); nothing is private.
 *
 * Prints one JSON line per case and a table.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS } from "@lorehub/unity-diff";

const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const HEAP_MIB = (() => {
  const i = process.argv.indexOf("--heap");
  return i >= 0 ? Number(process.argv[i + 1]) : 1024;
})();
const MiB = 1024 * 1024;

// ---- Generators ------------------------------------------------------------------------------

const ref = (id: number | string) => `{fileID: ${id}}`;

/** One GameObject with a Transform, a BoxCollider and a MonoBehaviour, as Unity 6 writes them. */
function gameObject(i: number, father: number, children: number[], o: { name?: string; x?: number } = {}): string {
  const go = 1_000_000 + i * 4, tr = go + 1, box = go + 2, mb = go + 3;
  return `--- !u!1 &${go}
GameObject:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  serializedVersion: 6
  m_Component:
  - component: ${ref(tr)}
  - component: ${ref(box)}
  - component: ${ref(mb)}
  m_Layer: 0
  m_Name: ${o.name ?? `Object ${i}`}
  m_TagString: Untagged
  m_Icon: {fileID: 0}
  m_NavMeshLayer: 0
  m_StaticEditorFlags: 0
  m_IsActive: 1
--- !u!4 &${tr}
Transform:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: ${ref(go)}
  serializedVersion: 2
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalPosition: {x: ${o.x ?? i % 100}, y: 0, z: 0}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_ConstrainProportionsScale: 0
  m_Children:${children.length ? "\n" + children.map(c => `  - ${ref(1_000_000 + c * 4 + 1)}`).join("\n") : " []"}
  m_Father: ${ref(father < 0 ? 0 : 1_000_000 + father * 4 + 1)}
  m_LocalEulerAnglesHint: {x: 0, y: 0, z: 0}
--- !u!65 &${box}
BoxCollider:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: ${ref(go)}
  m_Material: {fileID: 0}
  m_IncludeLayers:
    serializedVersion: 2
    m_Bits: 0
  m_ExcludeLayers:
    serializedVersion: 2
    m_Bits: 0
  m_LayerOverridePriority: 0
  m_IsTrigger: 0
  m_ProvidesContacts: 0
  m_Enabled: 1
  serializedVersion: 3
  m_Size: {x: 1, y: 1, z: 1}
  m_Center: {x: 0, y: 0, z: 0}
--- !u!114 &${mb}
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: ${ref(go)}
  m_Enabled: 1
  m_EditorHideFlags: 0
  m_Script: {fileID: 11500000, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3}
  m_Name:
  m_EditorClassIdentifier: Assembly-CSharp::Spawner
  target: ${ref(tr)}
  note: Wave ${i % 7}
`;
}

/**
 * A scene of `n` objects, 100 roots each with a flat list of children, under a SceneRoots.
 * `edit`: every 100th object moved, every 1000th renamed, the first root's children reversed.
 */
function scene(n: number, edit: boolean): string {
  const roots = Math.min(100, n);
  const kids: number[][] = Array.from({ length: roots }, () => []);
  for (let i = roots; i < n; i++) kids[i % roots].push(i);
  if (edit) kids[0].reverse();
  const parts = [HEAD];
  for (let i = 0; i < n; i++) {
    const father = i < roots ? -1 : i % roots;
    const o = edit ? { ...(i % 100 === 7 && { x: 1000 + i }), ...(i % 1000 === 9 && { name: `Renamed ${i}` }) } : {};
    parts.push(gameObject(i, father, i < roots ? kids[i] : [], o));
  }
  parts.push(`--- !u!1660057539 &9223372036854775807\nSceneRoots:\n  m_ObjectHideFlags: 0\n  m_Roots:\n${Array.from({ length: roots }, (_, r) => `  - ${ref(1_000_000 + r * 4 + 1)}`).join("\n")}\n`);
  return parts.join("");
}

/** One MonoBehaviour with a block list of `n` values (the cheapest bytes per value). */
const valueList = (n: number, v: string) => `${HEAD}--- !u!114 &1\nMonoBehaviour:\n  m_Name: List\n  values:\n${`  - ${v}\n`.repeat(n)}`;

/** One MonoBehaviour whose list holds `n` local references. */
const refList = (n: number, offset: number) => {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(`  - {fileID: ${10 + ((i + offset) % n)}}`);
  return `${HEAD}--- !u!114 &1\nMonoBehaviour:\n  m_Name: Refs\n  refs:\n${lines.join("\n")}\n`;
};

/** A Transform with `n` children, in order or reversed (the order comparison at its member cap). */
const children = (n: number, reversed: boolean) => {
  const ids = Array.from({ length: n }, (_, i) => 10 + i);
  if (reversed) ids.reverse();
  return `${HEAD}--- !u!4 &1\nTransform:\n  m_GameObject: {fileID: 0}\n  m_Children:\n${ids.map(id => `  - {fileID: ${id}}`).join("\n")}\n  m_Father: {fileID: 0}\n`;
};

/** `n` documents of one short property each; every value differs between the versions. */
const manyDocuments = (n: number, v: number) => {
  const parts = [HEAD];
  for (let i = 1; i <= n; i++) parts.push(`--- !u!114 &${i}\nMonoBehaviour:\n  m_Name: D${i}\n  v: ${v}\n`);
  return parts.join("");
};

/**
 * A chain of `n` connected GameObjects and Transforms, each the parent of the next (F136). The
 * deepest objects have the smallest fileIDs, so the 1,000 kept changes are the deepest ones and
 * every one of their labels walks up to the 1,024-level cap. Every GameObject is renamed.
 */
const chain = (n: number, edit: boolean) => {
  const parts = [HEAD];
  const go = (d: number) => 1_000_000 + 2 * (n - d), tr = (d: number) => go(d) + 1;
  for (let d = n - 1; d >= 0; d--) {
    parts.push(`--- !u!1 &${go(d)}\nGameObject:\n  m_Component:\n  - component: {fileID: ${tr(d)}}\n  m_Name: ${edit ? "M" : "N"}${d}\n`);
    parts.push(`--- !u!4 &${tr(d)}\nTransform:\n  m_GameObject: {fileID: ${go(d)}}\n  m_Children:${d < n - 1 ? `\n  - {fileID: ${tr(d + 1)}}` : " []"}\n  m_Father: {fileID: ${d > 0 ? tr(d - 1) : 0}}\n`);
  }
  return parts.join("");
};

/**
 * `n` prefab instances, each parented under a stripped Transform placeholder of the one before
 * (F136): instance labels nest through placeholders `n` deep. The deepest have the smallest
 * fileIDs. Every instance's position override changes.
 */
const nestedInstances = (n: number, x: number) => {
  const parts = [HEAD];
  const G = "0123456789abcdef0123456789abcdef";
  const inst = (d: number) => 1_000_000 + 2 * (n - d), ph = (d: number) => inst(d) + 1;
  for (let d = n - 1; d >= 0; d--) {
    parts.push(`--- !u!1001 &${inst(d)}\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  serializedVersion: 2\n  m_Modification:\n    serializedVersion: 3\n    m_TransformParent: {fileID: ${d > 0 ? ph(d - 1) : 0}}\n    m_Modifications:\n    - target: {fileID: 100, guid: ${G}, type: 3}\n      propertyPath: m_Name\n      value: I${d}\n      objectReference: {fileID: 0}\n    - target: {fileID: 400, guid: ${G}, type: 3}\n      propertyPath: m_LocalPosition.x\n      value: ${x}\n      objectReference: {fileID: 0}\n    m_RemovedComponents: []\n    m_RemovedGameObjects: []\n    m_AddedGameObjects: []\n    m_AddedComponents: []\n  m_SourcePrefab: {fileID: 100100000, guid: ${G}, type: 3}\n`);
    parts.push(`--- !u!4 &${ph(d)} stripped\nTransform:\n  m_CorrespondingSourceObject: {fileID: 400, guid: ${G}, type: 3}\n  m_PrefabInstance: {fileID: ${inst(d)}}\n  m_PrefabAsset: {fileID: 0}\n`);
  }
  return parts.join("");
};

/** One MonoBehaviour field holding one scalar written as `lines` source lines (F133). */
const fragmented = (style: "plain" | "single" | "escapes" | "unicode", lines: number, c: string) => {
  const parts = [`${HEAD}--- !u!114 &1\nMonoBehaviour:\n  m_Name: Fragments\n`];
  if (style === "plain") parts.push(`  v: ${c}\n`, `    ${c}\n`.repeat(lines - 1));
  if (style === "single") parts.push(`  v: '${c}\n`, `    ${c}\n`.repeat(lines - 1), `    ${c}'\n`);
  // Double-quoted: 1,000 escapes per line, lines joined by an escaped line break (no space).
  if (style === "escapes" || style === "unicode") parts.push(`  v: "${c.repeat(1000)}\\\n`, `    ${c.repeat(1000)}\\\n`.repeat(lines - 1), `    "\n`);
  return parts.join("");
};

/** A PrefabInstance with `n` property overrides; every value differs between the versions. */
const overrides = (n: number, v: number) => {
  const mods: string[] = [];
  for (let i = 0; i < n; i++) {
    mods.push(`    - target: {fileID: ${1000 + i}, guid: 0123456789abcdef0123456789abcdef, type: 3}\n      propertyPath: m_LocalPosition.x\n      value: ${v + i}\n      objectReference: {fileID: 0}`);
  }
  return `${HEAD}--- !u!1001 &1\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  serializedVersion: 2\n  m_Modification:\n    serializedVersion: 3\n    m_TransformParent: {fileID: 0}\n    m_Modifications:\n${mods.join("\n")}\n    m_RemovedComponents: []\n    m_RemovedGameObjects: []\n    m_AddedGameObjects: []\n    m_AddedComponents: []\n  m_SourcePrefab: {fileID: 100100000, guid: 0123456789abcdef0123456789abcdef, type: 3}\n`;
};

/** A Material with `n` floats; every value differs between the versions. */
const material = (n: number, v: number) => {
  const floats: string[] = [];
  for (let i = 0; i < n; i++) floats.push(`    - _Prop${i}: ${v + i}`);
  return `${HEAD}--- !u!21 &2100000\nMaterial:\n  serializedVersion: 8\n  m_Name: Big\n  m_Shader: {fileID: 46, guid: 0000000000000000f000000000000000, type: 0}\n  m_SavedProperties:\n    serializedVersion: 3\n    m_TexEnvs: []\n    m_Ints: []\n    m_Floats:\n${floats.join("\n")}\n    m_Colors: []\n`;
};

/** Four 16 MiB scalars less a little (just under each limit), in four styles. */
const longScalars = (c: string) => {
  const s = c.repeat(DEFAULT_LIMITS.maxScalarLength - 64);
  return `${HEAD}--- !u!114 &1\nMonoBehaviour:\n  a: ${s}\n  b: '${s}'\n  c: "${s}"\n  d: ${s}\n`;
};

interface Case { name: string; what: string; path: string; before: () => string; after: () => string }

const CASES: Case[] = [
  { name: "scene-small", what: "representative: 1,000 objects (4,001 documents), 1% moved, 0.1% renamed, one list reversed", path: "Big.unity", before: () => scene(1_000, false), after: () => scene(1_000, true) },
  { name: "scene-large", what: "representative: 15,000 objects (60,001 documents), same edits (each side near the per-file value limit)", path: "Big.unity", before: () => scene(15_000, false), after: () => scene(15_000, true) },
  { name: "scene-over", what: "representative: 25,000 objects (100,001 documents): over the per-file value limit", path: "Big.unity", before: () => scene(25_000, false), after: () => scene(25_000, true) },
  { name: "values-limit", what: "adversarial: one list of 2,097,100 values per side, every value changed (both sides at the per-file value limit)", path: "List.asset", before: () => valueList(2_097_100, "0"), after: () => valueList(2_097_100, "1") },
  { name: "refs-limit", what: "adversarial: 1,048,500 local references per side (two values each), rotated by one", path: "Refs.asset", before: () => refList(1_048_500, 0), after: () => refList(1_048_500, 1) },
  { name: "order-limit", what: "adversarial: one m_Children list of 1,048,500 members per side, reversed (the longest list the value limit allows)", path: "Order.prefab", before: () => children(1_048_500, false), after: () => children(1_048_500, true) },
  { name: "documents-limit", what: "adversarial: 262,144 documents per side (the document limit), every one changed", path: "Docs.asset", before: () => manyDocuments(DEFAULT_LIMITS.maxDocuments, 0), after: () => manyDocuments(DEFAULT_LIMITS.maxDocuments, 1) },
  { name: "deep-chain", what: "adversarial: 50,000 connected GameObjects and Transforms in one parent chain, every one renamed (hierarchy walks at their cap)", path: "Chain.prefab", before: () => chain(50_000, false), after: () => chain(50_000, true) },
  { name: "nested-instances", what: "adversarial: 40,000 prefab instances, each under a placeholder of the one before, every override changed", path: "Nested.unity", before: () => nestedInstances(40_000, 0), after: () => nestedInstances(40_000, 1) },
  { name: "overrides", what: "adversarial: 232,000 property overrides (nine values each) in one instance, every value changed", path: "Overrides.unity", before: () => overrides(232_000, 0), after: () => overrides(232_000, 1) },
  { name: "material", what: "adversarial: a Material with 500,000 floats, every value changed", path: "Big.mat", before: () => material(500_000, 0), after: () => material(500_000, 1) },
  { name: "plain-fragments", what: "adversarial (F133): a plain scalar of 7,990,000 one-character lines per side (about 16M characters)", path: "Frag.asset", before: () => fragmented("plain", 7_990_000, "a"), after: () => fragmented("plain", 7_990_000, "b") },
  { name: "single-fragments", what: "adversarial (F133): a single-quoted scalar of 7,990,000 one-character lines per side", path: "Frag.asset", before: () => fragmented("single", 7_990_000, "a"), after: () => fragmented("single", 7_990_000, "b") },
  { name: "escapes", what: "adversarial (F133): a double-quoted scalar of 15,990,000 \\t / \\n escapes per side, 1,000 per line", path: "Esc.asset", before: () => fragmented("escapes", 15_990, "\\t"), after: () => fragmented("escapes", 15_990, "\\n") },
  { name: "unicode-escapes", what: "adversarial (F133): a double-quoted scalar of 10,000,000 \\u escapes (CJK characters, three UTF-8 bytes each) per side", path: "Esc.asset", before: () => fragmented("unicode", 10_000, "\\u4e00"), after: () => fragmented("unicode", 10_000, "\\u4e01") },
  { name: "long-scalars", what: "adversarial: four scalars just under 16 MiB per side (about 64 MiB per file), all changed", path: "Long.asset", before: () => longScalars("a"), after: () => longScalars("b") },
];

// ---- Child: one measurement ------------------------------------------------------------------

async function child(beforePath: string, afterPath: string, path: string): Promise<void> {
  const { diffBytes, readUnityBytes, Budget, SideModel } = await import("@lorehub/unity-diff");
  const gc = globalThis.gc!;
  const before = readFileSync(beforePath), after = readFileSync(afterPath);
  gc();
  const rss0 = process.memoryUsage().rss;
  const heap0 = process.memoryUsage().heapUsed;
  let retainedMiB: number | null = null;
  try {
    const budget = new Budget(DEFAULT_LIMITS);
    const models = [new SideModel(readUnityBytes(before, budget)), new SideModel(readUnityBytes(after, budget))];
    gc();
    retainedMiB = (process.memoryUsage().heapUsed - heap0) / MiB;
    models.length = 0;
  } catch { /* the diff below reports the error */ }
  gc();
  const t0 = performance.now();
  const r = diffBytes(before, after, { path });
  const ms = performance.now() - t0;
  const peakMiB = (process.resourceUsage().maxRSS * 1024 - rss0) / MiB;
  process.stdout.write(JSON.stringify({
    status: r.status, reason: r.reason, changes: r.changes.length, omitted: r.omittedChanges ?? 0,
    partial: r.partialReasons?.length ?? 0, retainedMiB, ms, peakMiB,
  }));
}

// ---- Parent ----------------------------------------------------------------------------------

function main(): void {
  const i = process.argv.indexOf("--only");
  const only = i >= 0 ? new Set(process.argv[i + 1].split(",")) : null;
  const dir = mkdtempSync(join(tmpdir(), "unity-measure-"));
  const rows: Record<string, unknown>[] = [];
  try {
    for (const c of CASES) {
      if (only && !only.has(c.name)) continue;
      const b = join(dir, "before"), a = join(dir, "after");
      const before = c.before(), after = c.after();
      writeFileSync(b, before);
      writeFileSync(a, after);
      const bytes = [Buffer.byteLength(before), Buffer.byteLength(after)];
      const run = spawnSync(process.execPath, [
        "--experimental-strip-types", "--no-warnings", "--expose-gc", `--max-old-space-size=${HEAP_MIB}`,
        fileURLToPath(import.meta.url), "--child", b, a, c.path,
      ], { encoding: "utf8", maxBuffer: 16 * MiB });
      let row: Record<string, unknown>;
      try {
        row = { case: c.name, what: c.what, mib: bytes.map(n => +(n / MiB).toFixed(1)), ...JSON.parse(run.stdout) };
      } catch {
        row = { case: c.name, what: c.what, mib: bytes.map(n => +(n / MiB).toFixed(1)), crashed: run.status, stderr: run.stderr.slice(-400) };
      }
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log("\n| case | MiB before/after | status | changes (+omitted) | retained heap MiB | peak RSS over baseline MiB | diff ms |");
  console.log("|---|---|---|---|---|---|---|");
  const f = (n: unknown) => (typeof n === "number" ? n.toFixed(0) : "—");
  for (const r of rows) {
    console.log(`| ${r.case} | ${(r.mib as number[]).join(" / ")} | ${r.status ?? `crashed (${r.crashed})`} | ${r.changes ?? "—"}${r.omitted ? ` (+${r.omitted})` : ""} | ${f(r.retainedMiB)} | ${f(r.peakMiB)} | ${f(r.ms)} |`);
  }
}

if (process.argv[2] === "--child") await child(process.argv[3], process.argv[4], process.argv[5]);
else main();
