// Light and dark (#83): the first paint has the right theme, and no colour is fixed to one of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("index.html names the themes ThemeProvider uses, so the page is right before any script runs", () => {
  const html = read("index.html"), css = read("src/index.css");
  assert.match(html, /<html [^>]*data-color-mode="auto" data-light-theme="light" data-dark-theme="dark"/);
  assert.match(html, /<meta name="color-scheme" content="light dark" \/>/, "also before the stylesheet has arrived");
  assert.match(html, /<body class="bg-canvas /);
  assert.match(read("src/main.tsx"), /<ThemeProvider colorMode="auto">/);
  // Both themes set the same tokens with the same specificity, so the dark one has to come second.
  const at = (theme: string) => css.indexOf(`@import "@primer/primitives/dist/css/functional/themes/${theme}.css"`);
  assert.ok(at("light") > 0 && at("dark") > at("light"));
});

test("a palette colour in a class is one that index.css maps to a theme token", () => {
  const mapped = new Set([...read("src/index.css").matchAll(/--color-([a-z]+-\d+): var\(/g)].map(m => m[1]!));
  const files = readdirSync(new URL("../src", import.meta.url), { recursive: true, encoding: "utf8" }).filter(f => /\.tsx?$/.test(f));
  assert.ok(files.length > 30 && mapped.size > 10);
  const fixed = files.flatMap(f => [...read(`src/${f.replaceAll("\\", "/")}`)
    .matchAll(/\b(?:bg|text|border(?:-[lrtbxy])?|ring|outline|fill|stroke|divide|decoration)-(white|black|[a-z]+-\d{2,3})\b/g)]
    .filter(m => !mapped.has(m[1]!)).map(m => `${f}: ${m[0]}`));
  assert.deepEqual(fixed, [], "map the colour in index.css (@theme inline), or it stays the same on a dark page");
});
