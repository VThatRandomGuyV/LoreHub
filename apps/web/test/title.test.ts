// What the browser tab is called (lib/title.ts, #83).
import { test } from "node:test";
import assert from "node:assert/strict";
import { atTitle, pageTitle } from "../src/lib/title.ts";

test("a tab is named by what it shows, the most specific part first", () => {
  assert.equal(pageTitle([atTitle("Quality.asset", "57a0ead12345"), "my game"]), "Quality.asset at 57a0ead12345 · my game · LoreHub");
  assert.equal(pageTitle([atTitle("", "main"), "my game"]), "main · my game · LoreHub", "a repository's root");
  assert.equal(pageTitle(["my game"]), "my game · LoreHub");
  assert.equal(pageTitle(["", "my game"]), "my game · LoreHub", "no empty parts");
});

test("a long commit message leaves room for the rest, and no character is cut in half", () => {
  assert.equal(pageTitle(["a".repeat(100), "g"]), `${"a".repeat(100)} · g · LoreHub`);
  assert.equal(pageTitle([`${"a".repeat(98)} b c`, "g"]), `${"a".repeat(98)}… · g · LoreHub`);
  assert.equal(pageTitle(["🎮".repeat(5000), "g"]), `${"🎮".repeat(99)}… · g · LoreHub`);
});
