// Negative controls for check.ts (research only). Each control corrupts a temporary copy of the
// snapshots (or injects a fault into the checker) and requires check.ts to fail with a specific
// message. The unmodified copy must pass. Exit code 1 if any control is not detected.
//
//   node scripts/unity-y1/prototype/controls.ts <LOREHUB_OUT dir>
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const source = process.argv[2];
if (!source) throw new Error("usage: controls.ts <dir>");
const check = path.join(import.meta.dirname, "check.ts");

type Control = { name: string; expect: RegExp; edit?: (dir: string) => void; fault?: string; empty?: boolean };
const sub = (file: string, from: string | RegExp, to: string | ((m: string) => string)) => (dir: string) => {
  const p = path.join(dir, file);
  const before = readFileSync(p, "utf8");
  const after = typeof to === "string" ? before.replace(from, to) : before.replace(from, to);
  if (after === before) throw new Error(`control edit did not apply to ${file}`);
  writeFileSync(p, after);
};

const controls: Control[] = [
  { name: "baseline passes", expect: /all checks passed/ },
  { name: "empty output directory", empty: true, expect: /steps\.log missing/ },
  { name: "missing step directory", edit: (d) => rmSync(path.join(d, "07-instance-edits"), { recursive: true }), expect: /missing step directory 07-instance-edits/ },
  { name: "missing snapshot file", edit: (d) => rmSync(path.join(d, "04-props", "Data.asset")), expect: /missing 04-props\/Data\.asset/ },
  { name: "missing .meta file", edit: (d) => rmSync(path.join(d, "09-variant", "CrateVariant.prefab.meta")), expect: /missing 09-variant\/CrateVariant\.prefab\.meta/ },
  { name: "refused generator step", edit: (d) => appendFileSync(path.join(d, "steps.log"), "REFUSED remove GameObject CrateB/Body: InvalidOperationException\n"), expect: /generator step refused/ },
  { name: "snapshot missing from steps.log", edit: sub("steps.log", /snapshot 12-reorder\r?\n/, ""), expect: /lacks "snapshot 12-reorder"/ },
  { name: "probe text changed", edit: sub("04-props/Data.asset", "  - World Pass Contract #1\n", "  - World Pass Contract\n"), expect: /probe 0/ },
  { name: "long hex changed", edit: sub("04-props/Data.asset", /longs: ff/, "longs: fe"), expect: /longs hex/ },
  { name: "duplicate document fileID", edit: (d) => { const p = path.join(d, "06-instances", "Main.unity"); const t = readFileSync(p, "utf8"); const m = /^--- !u!1 &(\d+)$/m.exec(t)!; writeFileSync(p, t.replace(/^--- !u!4 &\d+$/m, `--- !u!4 &${m[1]}`)); }, expect: /duplicate document fileID/ },
  { name: "non-canonical reference fileID", edit: sub("02-rename/Main.unity", "m_Father: {fileID: 0}", "m_Father: {fileID: 00}"), expect: /not canonical int64/ },
  { name: "uppercase guid value", edit: sub("06-instances/Main.unity", /(?<=guid: )[0-9a-f]{32}/, (m) => m.toUpperCase()), expect: /not 32 lowercase hex/ },
  { name: "reference key renamed (GUID)", edit: sub("06-instances/Main.unity", /guid: (?=[0-9a-f]{32})/, "GUID: "), expect: /malformed reference mapping/ },
  { name: "reference key order changed", edit: sub("06-instances/Main.unity", /\{fileID: (-?\d+), guid: ([0-9a-f]{32}), type: (\d+)\}/, "{guid: $2, fileID: $1, type: $3}"), expect: /not canonical references|references differ/ },
  { name: "placeholder removed", edit: sub("08-stripped/Main.unity", /^--- !u!1 &\d+ stripped\nGameObject:\n(  .*\n){3}/m, ""), expect: /stripped documents, expected 2/ },
  { name: "added record removed", edit: sub("07-instance-edits/Main.unity", /    m_AddedComponents:\n    - targetCorrespondingSourceObject: .*\n      insertIndex: -1\n      addedObject: .*\n/, "    m_AddedComponents: []\n"), expect: /m_AddedComponents entries, expected 1/ },
  { name: "GameObject renamed unexpectedly", edit: sub("05-components/Main.unity", "m_Name: Boss", "m_Name: Enemy"), expect: /GameObjects .* expected/ },
  { name: "fault: reader drops a reference", fault: "drop-ref", expect: /only in text/ },
  { name: "fault: reader drops a document", fault: "drop-doc", expect: /reader documents differ from the header scan/ },
  { name: "fault: probe decoded wrongly", fault: "flip-probe", expect: /probe 0/ },
];

let missed = 0;
for (const c of controls) {
  const dir = mkdtempSync(path.join(tmpdir(), "y1-control-"));
  try {
    if (!c.empty) cpSync(source, dir, { recursive: true });
    else mkdirSync(dir, { recursive: true });
    c.edit?.(dir);
    const r = spawnSync(process.execPath, [check, dir], { encoding: "utf8", env: { ...process.env, Y1_CHECK_FAULT: c.fault ?? "" } });
    const out = r.stdout + r.stderr;
    const baseline = c.name === "baseline passes";
    const ok = baseline ? r.status === 0 && c.expect.test(out) : r.status !== 0 && c.expect.test(out);
    if (!ok) missed++;
    console.log(`${ok ? "detected" : "MISSED  "} ${c.name}${ok ? "" : `: exit ${r.status}\n${out.split("\n").slice(0, 5).join("\n")}`}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(missed ? `${missed} controls not detected` : `all ${controls.length} controls behaved as expected`);
process.exitCode = missed ? 1 : 0;
