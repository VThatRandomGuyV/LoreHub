// Self-service S2: the web app's name check (the API decides) and what a request's state tells the person.
import { test } from "node:test";
import assert from "node:assert/strict";
import { automaticReportsMessage, nameProblem, provisioningMessage } from "../src/lib/provisioning.ts";

test("nameProblem catches what the API refuses, and nothing it accepts", () => {
  for (const ok of ["game", "Game_2", "a", "my.repo-1", "x".repeat(100), "0123456789abcdef0123456789abcde"]) assert.equal(nameProblem(ok), null, ok);
  for (const bad of ["", ".hidden", "-x", "a/b", "a b", "naïve", "x".repeat(101), "0123456789abcdef0123456789abcdef"]) assert.notEqual(nameProblem(bad), null, bad);
});

test("provisioningMessage says what happened and what to do", () => {
  assert.match(provisioningMessage({ name: "g", state: "pending" }), /still creating g/);
  // F102: what happened at creation, never a claim about current ownership or visibility.
  const complete = provisioningMessage({ name: "g", state: "complete" });
  assert.match(complete, /^LoreHub created g and made you its owner when it was created\./);
  assert.doesNotMatch(complete, /only you|private|you are its owner|is yours/i);
  assert.match(provisioningMessage({ name: "g", state: "failed", failure: "name_taken" }), /already has a repository named g/);
  for (const failure of ["id_taken", "retries_exhausted"] as const) assert.match(provisioningMessage({ name: "g", state: "failed", failure }), /administrator/);
  assert.match(provisioningMessage({ name: "g", state: "abandoned" }), /Nothing was shared/);
});

test("S3: automaticReportsMessage tells the owner whether pushes are reported, and whom to ask when not", () => {
  assert.deepEqual(automaticReportsMessage("on").tone, "success");
  assert.equal(automaticReportsMessage("at_limit").text, "Automatic reports are off for this repository, because LoreHub already watches as many as it can. Ask your administrator.");
  for (const state of ["at_limit", "turned_off", "unavailable"] as const) {
    assert.equal(automaticReportsMessage(state).tone, "attention");
    assert.match(automaticReportsMessage(state).text, /administrator/);
  }
  // F104: a decision still to come is not presented as a refusal.
  assert.deepEqual([automaticReportsMessage("pending").tone, /being set up/.test(automaticReportsMessage("pending").text)], ["success", true]);
});
