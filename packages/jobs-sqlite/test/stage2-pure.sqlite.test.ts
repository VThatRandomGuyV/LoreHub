/**
 * A33.9: the stage 2 transition, idempotency and recovery tests (A33.1, A33.4–A33.8, A34.1,
 * A34.12, A34.14), unchanged, with every transition and admission they compute also run through
 * the SQLite store (sqlite-harness.ts) and required to give the same result and stored state.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { useHarness } from "../../jobs/test/harness.ts";
import { closeAll, crossChecks, sqliteHarness } from "./sqlite-harness.ts";

useHarness(sqliteHarness);
await import("../../jobs/test/transitions.test.ts");
await import("../../jobs/test/idempotency.test.ts");
await import("../../jobs/test/recovery.test.ts");

after(closeAll);

/** Inputs a store cannot receive, so they are not cross-checked (the pure tests still run them). */
const BY_DESIGN = [
  /^restart on publishing/, // R0 leaves publishing jobs to R2, which needs disk observations; the store suite covers it
  /\(job id [^1-9]/, // test jobs whose id is not a row id
  /\(time not representable by a clock\)/, // a negative or fractional time
  /\(malformed claim fields the store generates itself\)/, // the store draws the generation and token
];

test("the pure tests were cross-checked through the SQLite store", () => {
  // Runs after the imported tests (node:test runs a file's top-level tests in order).
  assert.ok(crossChecks.steps >= 300, `${crossChecks.steps} transitions cross-checked`);
  assert.ok(crossChecks.admissions >= 40, `${crossChecks.admissions} admissions cross-checked`);
  for (const s of crossChecks.skipped) assert.ok(BY_DESIGN.some(p => p.test(s)), `unexpected skip: ${s}`);
  console.log(`# cross-checked ${crossChecks.steps} transitions and ${crossChecks.admissions} admissions; skipped ${crossChecks.skipped.length}: ${crossChecks.skipped.join("; ")}`);
});
