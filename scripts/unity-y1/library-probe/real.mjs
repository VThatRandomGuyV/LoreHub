// Scratch: run eemeli/yaml (failsafe, no aliases) over real editor files, with and without
// removing the " stripped" header suffix, and compare scalar values with the source lines.
// Usage: node real.mjs <deps-dir> <file>...  (research only, see ../README.md)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";

const req = createRequire(path.join(process.argv[2], "package.json"));
const YAML = req("yaml");

for (const file of process.argv.slice(3)) {
  const raw = readFileSync(file, "utf8");
  for (const [label, src] of [["as is", raw], ["stripped removed", raw.replace(/^(--- !u!\d+ &-?\d+) stripped$/gm, "$1")]]) {
    const t0 = performance.now();
    const docs = YAML.parseAllDocuments(src, { schema: "failsafe", maxAliasCount: 0, uniqueKeys: true });
    const ms = (performance.now() - t0).toFixed(1);
    const errs = docs.flatMap((d) => d.errors.map((e) => e.code));
    const js = docs.map((d) => { try { return d.toJS({ maxAliasCount: 0 }); } catch (e) { return { threw: e.message }; } });
    const text = JSON.stringify(js);
    const notes = [];
    // Values only: document fileIDs are anchors (yaml keeps them as strings), not in toJS output.
    for (const needle of ["World Pass Contract #1", "World Pass Contract #2", "-0", "0e000000000000000"]) {
      if (raw.includes(needle)) notes.push(`${JSON.stringify(needle)} in source: ${text.includes(JSON.stringify(needle).slice(1, -1)) ? "kept" : "LOST"}`);
    }
    console.log(`${path.basename(path.dirname(file))}/${path.basename(file)} [${label}] docs=${docs.length} errors=${errs.length ? [...new Set(errs)].join(",") : 0} ${ms}ms; ${notes.join("; ")}`);
  }
}
