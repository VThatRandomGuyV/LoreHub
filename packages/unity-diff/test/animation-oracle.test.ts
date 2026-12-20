// The replay coverage oracle for clips and controllers (scripts/g15/unity-animation-oracle.ts):
// matched, missing, spurious and uncheckable units are counted apart, by exact identity, on the
// differ's own output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkFile, checkValues, emptyCoverage, emptyValueCheck } from "../../../scripts/g15/unity-animation-oracle.ts";
import { diffBytes } from "../src/index.ts";

const fx = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`./fixtures/unity-6000.3.19f1-anim/${step}/${file}`, import.meta.url)), "utf8");
const enc = (s: string) => new TextEncoder().encode(s);
const STEPS = ["00-created", "01-resave", "02-key-value", "03-keys", "04-curves-added", "05-curve-removed", "06-events", "07-settings", "08-pptr-rotation",
  "09-parameters", "10-state-edit", "11-states-added-removed", "12-transition-edit", "13-transitions", "14-default-layer", "15-blendtree-substate",
  "16-threshold-position", "20-session2-resave"];

test("on every editor pair, the differ's records name every changed unit and nothing else", () => {
  const total = emptyCoverage();
  for (const file of ["Walk.anim", "Player.controller"]) {
    for (let i = 1; i < STEPS.length; i++) {
      const a = fx(STEPS[i - 1]!, file), b = fx(STEPS[i]!, file);
      const r = diffBytes(enc(a), enc(b));
      const cov = emptyCoverage();
      checkFile(a, b, r.records!, cov, !r.omittedChanges);
      assert.deepEqual([cov.missing, cov.spurious, cov.uncheckable], [0, 0, 0], `${file} ${STEPS[i]}`);
      for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += cov[k];
    }
  }
  assert.ok(total.changedUnits >= 40 && total.matched === total.changedUnits, JSON.stringify(total));
});

test("a changed unit no record names is missing; a record for an unchanged one is spurious", () => {
  const a = fx("01-resave", "Walk.anim"), b = fx("02-key-value", "Walk.anim");
  const records = diffBytes(enc(a), enc(b)).records!;
  const cov = emptyCoverage();
  checkFile(a, b, records.filter(r => r.field?.[0] !== "m_EditorCurves"), cov);
  assert.deepEqual([cov.changedUnits, cov.matched, cov.missing, cov.spurious], [2, 1, 1, 0]);
  const fake = [{ section: [{ id: "7400000" }], field: ["m_PositionCurves", "Body", "curve", "m_Curve", "0", "value"] }];
  const cov2 = emptyCoverage();
  checkFile(a, b, fake, cov2);
  assert.deepEqual([cov2.matched, cov2.missing, cov2.spurious], [0, 2, 1]);
  // A controller's change is matched by the document it is in.
  const c = emptyCoverage();
  checkFile(fx("09-parameters", "Player.controller"), fx("10-state-edit", "Player.controller"), [], c);
  assert.deepEqual([c.changedUnits, c.missing], [1, 1]);
});

test("value check: every exact changed value the differ stores is the value written in each raw version; a wrong one is caught", () => {
  const total = emptyValueCheck();
  for (const file of ["Walk.anim", "Player.controller"]) {
    for (let i = 1; i < STEPS.length; i++) {
      const a = fx(STEPS[i - 1]!, file), b = fx(STEPS[i]!, file);
      const vc = emptyValueCheck();
      checkValues(a, b, diffBytes(enc(a), enc(b)).records!, vc);
      assert.equal(vc.disagree, 0, `${file} ${STEPS[i]}`);
      for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += vc[k];
    }
  }
  assert.ok(total.checked >= 20 && total.agree === total.checked, JSON.stringify(total));
  // The substitution the coverage check alone does not see (review of 0c330a1): swapped values.
  const a = fx("01-resave", "Walk.anim"), b = fx("02-key-value", "Walk.anim");
  const records = diffBytes(enc(a), enc(b)).records!;
  const wrong = records.map(r => ({ ...r, before: r.after, after: r.before }));
  const vc = emptyValueCheck();
  checkValues(a, b, wrong, vc);
  assert.deepEqual([vc.checked, vc.disagree], [records.length, records.length]);
});
