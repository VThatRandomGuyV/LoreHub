/**
 * States (A38.1), identity, tokens, policy constants, the runner's receipt rules (A33.11)
 * and the package's dependency boundary.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PATTERNS } from "@lorehub/report-store";
import {
  ACTIVE, FAILURE_CODES, FakeClock, InvalidJobKeyError, JOB_STATES, KEY_PATTERNS, LIMITS, MAX_CLAIMS_PER_CYCLE, TERMINAL, VALIDATION_CODES,
  backoffAfterFailure, checkJobKey, classifyCode, classifyResultAnswer, hashToken, isActive, isJobKey, isRunnerCode, isTerminal, jobKeyString,
  normalizeJobKey, reportKeyOf, tokenMatches,
  type ResultAnswer,
} from "../src/index.ts";
import { KEY } from "./helpers.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

describe("A38.1 ACTIVE and TERMINAL", () => {
  test("every state belongs to exactly one of the two sets", () => {
    for (const state of JOB_STATES) {
      const memberships = Number(ACTIVE.includes(state)) + Number(TERMINAL.includes(state));
      assert.equal(memberships, 1, `${state} belongs to ${memberships} sets`);
    }
    assert.equal(ACTIVE.length + TERMINAL.length, JOB_STATES.length);
    for (const state of [...ACTIVE, ...TERMINAL]) assert.ok(JOB_STATES.includes(state));
  });

  test("the design's classification: queued, running, publishing are active (polling continues through publishing)", () => {
    assert.deepEqual([...ACTIVE], ["queued", "running", "publishing"]);
    assert.deepEqual([...TERMINAL], ["succeeded", "failed", "cancelled"]);
    assert.equal(isActive("publishing"), true);
    assert.equal(isTerminal("publishing"), false);
  });

  test("the exported sets can't be changed by a consumer", () => {
    assert.throws(() => (ACTIVE as string[]).push("x"), TypeError);
    assert.throws(() => (TERMINAL as string[]).pop(), TypeError);
    assert.throws(() => (JOB_STATES as unknown as string[]).push("x"), TypeError);
  });
});

describe("job identity", () => {
  test("the key patterns are the report store's", () => {
    for (const f of ["server", "repositoryId", "revision", "processorVersion", "generation"] as const) {
      assert.equal(KEY_PATTERNS[f].source, PATTERNS[f].source, f);
    }
  });

  test("a valid key; each malformed field is refused", () => {
    assert.ok(isJobKey(KEY));
    assert.ok(isJobKey({ ...KEY, baseline: "root" }));
    const bad: Record<string, unknown>[] = [
      { ...KEY, server: "0123" }, { ...KEY, repositoryId: "A".repeat(32) }, { ...KEY, revision: "b".repeat(63) },
      { ...KEY, baseline: "b".repeat(64) }, { ...KEY, baseline: "first-parent:xyz" }, { ...KEY, baseline: "main" },
      { ...KEY, processorVersion: "0" }, { ...KEY, processorVersion: 1 },
    ];
    for (const key of bad) {
      assert.equal(isJobKey(key), false, JSON.stringify(key));
      assert.throws(() => checkJobKey(key), InvalidJobKeyError);
    }
    assert.equal(isJobKey(null), false);
  });

  test("the baseline is part of the job's identity; the report key drops it", () => {
    assert.notEqual(jobKeyString(KEY), jobKeyString({ ...KEY, baseline: "root" }));
    assert.deepEqual(reportKeyOf(KEY), { server: KEY.server, repositoryId: KEY.repositoryId, revision: KEY.revision, processorVersion: KEY.processorVersion });
    assert.deepEqual(Object.keys(normalizeJobKey({ ...KEY, extra: "x" } as typeof KEY)), ["server", "repositoryId", "revision", "baseline", "processorVersion"]);
  });
});

describe("lease tokens", () => {
  test("only the token whose SHA-256 is stored matches", () => {
    const hash = hashToken("secret-token");
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(tokenMatches("secret-token", hash), true);
    assert.equal(tokenMatches("secret-tokeN", hash), false);
    assert.equal(tokenMatches("", hash), false);
    assert.equal(tokenMatches(hash, hash), false, "the hash itself is not the token");
    assert.equal(tokenMatches(undefined, hash), false);
    assert.equal(tokenMatches("", hashToken("")), true);
    assert.equal(tokenMatches(42, hashToken("")), false, "a non-string never matches");
  });

  test("a malformed stored hash never matches", () => {
    for (const stored of ["", "abc", "G".repeat(64), hashToken("x").toUpperCase(), hashToken("x") + "00"]) {
      assert.equal(tokenMatches("x", stored), false, stored);
    }
  });

  test("tokens are compared through timingSafeEqual, and nowhere with === against a hash", () => {
    const token = readFileSync(join(SRC, "token.ts"), "utf8");
    assert.match(token, /timingSafeEqual\(presented, Buffer\.from\(tokenHash, "hex"\)\)/);
    for (const file of readdirSync(SRC)) {
      const text = readFileSync(join(SRC, file), "utf8");
      assert.doesNotMatch(text, /tokenHash\s*[!=]==|[!=]==\s*[\w.]*tokenHash/, `${file} compares a token hash directly`);
    }
  });
});

describe("policy", () => {
  test("backoff: 30 s after the 1st failure, 2 min after the 2nd, the 3rd is final", () => {
    assert.equal(backoffAfterFailure(1), 30_000);
    assert.equal(backoffAfterFailure(2), 120_000);
    assert.equal(backoffAfterFailure(3), null);
    assert.equal(backoffAfterFailure(4), null);
    assert.throws(() => backoffAfterFailure(0), RangeError);
  });

  test("limits and the bound on claims per cycle", () => {
    assert.deepEqual({ ...LIMITS }, { failures: 3, deferrals: 10, interruptions: 3 });
    assert.equal(MAX_CLAIMS_PER_CYCLE, 14);
  });

  test("failure classification (section 8.1)", () => {
    const byKind = (kind: string) => Object.keys(FAILURE_CODES).filter(c => classifyCode(c as keyof typeof FAILURE_CODES) === kind).sort();
    assert.deepEqual(byKind("retryable"), ["internal_error", "lore_error", "lore_unavailable", "lost", "operator_required", "timeout", "worker_crashed"]);
    assert.deepEqual(byKind("deferral"), ["store_busy", "store_locked"]);
    assert.deepEqual(byKind("interruption"), ["publication_interrupted"]);
    assert.deepEqual(byKind("final"), [
      "baseline_mismatch", "digest_mismatch", "forbidden_content", "identity_mismatch", "invalid_report", "recovery_blocked",
      "report_too_large", "repository_not_found", "revision_not_found", "store_conflict", "store_error",
    ]);
    for (const code of VALIDATION_CODES) assert.equal(classifyCode(code), "final");
    for (const apiOnly of ["lost", "store_locked", "store_busy", "publication_interrupted", "digest_mismatch", "store_error", "store_conflict", "recovery_blocked"]) {
      assert.equal(isRunnerCode(apiOnly), false, apiOnly);
    }
    assert.equal(isRunnerCode("toString"), false, "inherited names are not codes");
  });

  test("FakeClock moves only forward and only when told", () => {
    const clock = new FakeClock(1000);
    assert.equal(clock.now(), 1000);
    assert.equal(clock.advance(500), 1500);
    assert.equal(clock.set(2000), 2000);
    assert.throws(() => clock.set(1999), RangeError);
    assert.throws(() => clock.advance(-1), RangeError);
    assert.throws(() => clock.advance(0.5), RangeError);
  });
});

describe("A33.11 the runner's receipt rules for a result answer", () => {
  const answer = (status: number, code?: string): ResultAnswer => ({ kind: "answer", status, code });
  const cases: [string, ResultAnswer, string, string][] = [
    ["409 result_in_progress", answer(409, "result_in_progress"), "resend", "discard"],
    ["409 stale", answer(409, "stale"), "discard", "discard"],
    ["409 digest_conflict", answer(409, "digest_conflict"), "discard", "discard"],
    ["409 unknown code", answer(409, "publication_in_progress"), "discard", "discard"],
    ["409 no code", answer(409), "discard", "discard"],
    ["409 null code", { kind: "answer", status: 409, code: null }, "discard", "discard"],
    ["410", answer(410, "cancelled"), "discard", "discard"],
    ["202", answer(202), "done", "done"],
    ["200", answer(200), "done", "done"],
    ["422", answer(422, "invalid_report"), "done", "done"],
    ["503", answer(503), "resend", "discard"],
    ["429 (I10: the runner listener's rate limit, transient)", answer(429), "resend", "discard"],
    ["no answer", { kind: "no_answer" }, "resend", "discard"],
    ["400", answer(400), "report_internal_error", "report_internal_error"],
    ["411", answer(411), "report_internal_error", "report_internal_error"],
    ["413", answer(413), "report_internal_error", "report_internal_error"],
    ["401 (not in the table)", answer(401), "discard", "discard"],
    ["500 (not in the table)", answer(500), "discard", "discard"],
  ];
  for (const [name, a, whileValid, afterLease] of cases) {
    test(name, () => {
      assert.equal(classifyResultAnswer(a, true), whileValid);
      assert.equal(classifyResultAnswer(a, false), afterLease);
    });
  }
});

describe("dependency boundary (section 4)", () => {
  test("src imports only node:crypto, its own files, and report-store types", () => {
    for (const file of readdirSync(SRC)) {
      const text = readFileSync(join(SRC, file), "utf8");
      for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?[^;]*?\sfrom\s+"([^"]+)"/gm)) {
        const [, , typeOnly, spec] = m;
        if (spec.startsWith("./")) continue;
        if (spec === "node:crypto") continue;
        assert.ok(spec === "@lorehub/report-store" && typeOnly, `${file} imports ${spec}${typeOnly ? " (type)" : ""}`);
      }
      assert.doesNotMatch(text, /(?<![#\w.])require\(|\bimport\(/, `${file} loads modules dynamically`);
    }
  });

  test("the package declares no runtime dependencies", () => {
    const pkg = JSON.parse(readFileSync(join(SRC, "..", "package.json"), "utf8"));
    assert.equal(pkg.dependencies, undefined);
  });
});
