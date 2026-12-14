// Authors and times (docs/design/replay-findings-bulk-plan.md, section 9): only `created-by`,
// `committed-by` and the two Git times are read from revision metadata, each validated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gitDate, recordedName, toRevisionSummary } from "../src/browse.ts";
import type { RevisionWithMetadata } from "../src/sdk.ts";

const H = "a".repeat(64);
const revision = (metadata: RevisionWithMetadata["metadata"]): RevisionWithMetadata =>
  ({ revision: H, revisionNumber: 4, parents: ["0".repeat(64), "0".repeat(64)], metadata } as unknown as RevisionWithMetadata);

test("recorded names: trimmed, 1 to 256 characters, no controls or bidi overrides, never an email address", () => {
  assert.equal(recordedName("  Ada Lovelace "), "Ada Lovelace");
  assert.equal(recordedName("渡辺 Ünïcødé"), "渡辺 Ünïcødé");
  assert.equal(recordedName("x".repeat(256)), "x".repeat(256));
  for (const bad of [undefined, 7, true, "", "   ", "x".repeat(257), "a\u0000b", "a\nb", "a\u0085b", "a‮b", "a⁦b",
    "ada@example.com", "Ada <ada@example.com>", "<ada@localhost>", "Ada (ada@mail.example.org)"]) {
    assert.equal(recordedName(bad), null, JSON.stringify(bad));
  }
  assert.equal(recordedName("@ada on chat"), "@ada on chat", "an @ alone is not an email address");
});

test("Git times: seconds and the original offset, both valid, else null", () => {
  assert.deepEqual(gitDate("1700000000 +0100"), { seconds: 1700000000, offset: "+0100" });
  assert.deepEqual(gitDate("-5 -0430"), { seconds: -5, offset: "-0430" });
  for (const bad of [undefined, 1700000000, "1700000000", "1700000000 0100", "1700000000 +2400", "1700000000 +0060", "x +0100", "Ada <a@b.c> 1700000000 +0100", "1700000000 +0100 "]) {
    assert.equal(gitDate(bad), null, JSON.stringify(bad));
  }
});

test("a revision summary exposes the two names and both Git times, nothing else from the metadata", () => {
  const s = toRevisionSummary(revision({
    message: "m", timestamp: 1700000000000, "created-by": "Ada", "committed-by": "Grace",
    "git.author-date": "1700000000 +0100", "git.committer-date": "1700000600 -0500",
    "git.commit": "f".repeat(40), "git.parents": "", "lorehub.import-id": "x",
  }));
  assert.deepEqual(s, {
    revision: H, number: 4, parents: [], message: "m", timestamp: 1700000000000, author: "Ada", committer: "Grace",
    gitDates: { authored: { seconds: 1700000000, offset: "+0100" }, committed: { seconds: 1700000600, offset: "-0500" } },
  });
  // One Git time unreadable (the importer keeps an unparsed raw value): neither is shown.
  const raw = toRevisionSummary(revision({ "created-by": "ada@example.com", "git.author-date": "garbage", "git.committer-date": "1700000600 -0500" }));
  assert.deepEqual([raw.author, raw.committer, raw.gitDates], [null, null, null]);
});
