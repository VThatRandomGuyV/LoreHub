// Self-service S2: the web app's name check (the API decides) and what a request's state tells the person.
import { test } from "node:test";
import assert from "node:assert/strict";
import { nameProblem, provisioningMessage } from "../src/lib/provisioning.ts";

test("nameProblem catches what the API refuses, and nothing it accepts", () => {
  for (const ok of ["game", "Game_2", "a", "my.repo-1", "x".repeat(100), "0123456789abcdef0123456789abcde"]) assert.equal(nameProblem(ok), null, ok);
  for (const bad of ["", ".hidden", "-x", "a/b", "a b", "naïve", "x".repeat(101), "0123456789abcdef0123456789abcdef"]) assert.notEqual(nameProblem(bad), null, bad);
});

test("provisioningMessage says what happened and what to do", () => {
  assert.match(provisioningMessage({ name: "g", state: "pending" }), /still creating g/);
  assert.match(provisioningMessage({ name: "g", state: "complete" }), /only you can view it/);
  assert.match(provisioningMessage({ name: "g", state: "failed", failure: "name_taken" }), /already has a repository named g/);
  for (const failure of ["id_taken", "retries_exhausted"] as const) assert.match(provisioningMessage({ name: "g", state: "failed", failure }), /administrator/);
  assert.match(provisioningMessage({ name: "g", state: "abandoned" }), /Nothing was shared/);
});
