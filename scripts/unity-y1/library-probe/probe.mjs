// Scratch probe: how general YAML libraries treat Unity's serialization quirks.
// Usage: node probe.mjs <deps-dir>   (deps-dir holds node_modules/yaml and node_modules/js-yaml)
import { createRequire } from "node:module";
import path from "node:path";

const req = createRequire(path.join(process.argv[2], "package.json"));
const YAML = req("yaml");
const jsyaml = req("js-yaml");

const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const probes = {
  stripped_and_big_ids:
    HEAD +
    "--- !u!1 &6949479575104989305\nGameObject:\n  m_Name: Player\n  m_Component:\n  - component: {fileID: -8679921383154817045}\n" +
    "--- !u!4 &8712595929885449456 stripped\nTransform:\n  m_CorrespondingSourceObject: {fileID: -8679921383154817045, guid: 95cf80858ee0c4940b72f62b17aefd41, type: 3}\n  m_PrefabInstance: {fileID: 9179429690634107675}\n",
  no_stripped_big_ids:
    HEAD +
    "--- !u!1 &6949479575104989305\nGameObject:\n  m_Name: Player\n  m_Component:\n  - component: {fileID: -8679921383154817045}\n",
  scalars:
    HEAD +
    "--- !u!114 &11400000\nMonoBehaviour:\n  a: 010\n  b: No\n  c: 1.10\n  d: -0\n  e: World Pass Contract #1\n  f: 1e5\n  g: \n  h: Infinity\n  i: 0e000000000000000\n  j: 0000000000000000e000000000000000\n",
  multiline_plain:
    HEAD +
    "--- !u!114 &11400000\nMonoBehaviour:\n  m_Text: This is a long line that Unity wraps\n    onto the next line\n  next: 1\n",
  alias:
    HEAD + "--- !u!114 &11400000\nMonoBehaviour:\n  x: &a [1, 2]\n  y: *a\n",
  duplicate_key:
    HEAD + "--- !u!114 &11400000\nMonoBehaviour:\n  x: 1\n  x: 2\n",
  inverted_key:
    HEAD +
    "--- !u!1045 &1\nPluginImporter:\n  platformData:\n  - first:\n      : Any\n    second:\n      enabled: 0\n",
  duplicate_file_id:
    HEAD + "--- !u!1 &5\nGameObject:\n  m_Name: A\n--- !u!1 &5\nGameObject:\n  m_Name: B\n",
};

function show(v) {
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
}

for (const [name, src] of Object.entries(probes)) {
  console.log(`\n### ${name}`);
  // eemeli/yaml, default options (the %YAML 1.1 directive selects the yaml-1.1 schema)
  for (const [label, opts] of [
    ["yaml default", {}],
    ["yaml failsafe", { schema: "failsafe", maxAliasCount: 0, uniqueKeys: true }],
    ["yaml 1.1 intAsBigInt", { intAsBigInt: true, maxAliasCount: 0 }],
  ]) {
    try {
      const docs = YAML.parseAllDocuments(src, opts);
      const out = docs.map((d) => ({
        anchor: d.contents?.anchor,
        errors: d.errors.map((e) => e.code + ": " + e.message.split("\n")[0]),
        warnings: d.warnings.map((e) => e.code),
        js: (() => { try { return d.toJS({ maxAliasCount: opts.maxAliasCount ?? 100 }); } catch (e) { return "toJS threw: " + e.message; } })(),
      }));
      console.log(`${label}: ${show(out)}`);
    } catch (e) {
      console.log(`${label}: threw ${e.message.split("\n")[0]}`);
    }
  }
  for (const [label, schema] of [["js-yaml default", jsyaml.DEFAULT_SCHEMA], ["js-yaml failsafe", jsyaml.FAILSAFE_SCHEMA]]) {
    try {
      const docs = [];
      jsyaml.loadAll(src, (d) => docs.push(d), { schema, json: false });
      console.log(`${label}: ${show(docs)}`);
    } catch (e) {
      console.log(`${label}: threw ${e.message.split("\n")[0]}`);
    }
  }
}
