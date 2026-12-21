// Text decoding, invisible-character display, app URLs and route matching, and the dev
// server's loopback rules. Pure functions: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchRoutes } from "react-router";
import { assertLoopbackHost, loopbackApiOrigin } from "../dev-loopback.ts";
import { formatSize, shortHash } from "../src/lib/format.ts";
import { baseName, isValidPath, parentPath, pathSegments, routes } from "../src/lib/routes.ts";
import { decodeText, firstLine, hasBidiControls, showSpaces, splitLines, visibleMessage, visibleName } from "../src/lib/text.ts";

const h = "ab".repeat(32);
const ch = (n: number) => String.fromCharCode(n);

test("bytes are text only when they hold no NUL and decode as UTF-8", () => {
  const enc = new TextEncoder();
  assert.deepEqual(decodeText(enc.encode("héllo\n")), { kind: "text", text: "héllo\n" });
  assert.deepEqual(decodeText(new Uint8Array()), { kind: "text", text: "" });
  assert.deepEqual(decodeText(new Uint8Array([0x61, 0x00, 0x62])), { kind: "binary", reason: "nul" });
  assert.deepEqual(decodeText(new Uint8Array([0xc3, 0x28])), { kind: "binary", reason: "not-utf8" });
  assert.deepEqual(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0x00])), { kind: "binary", reason: "nul" }, "UTF-16 is not shown as text");
});

test("lines split on LF, CRLF and CR; a final line break adds no line", () => {
  assert.deepEqual(splitLines("a\nb\r\nc\rd"), ["a", "b", "c", "d"]);
  assert.deepEqual(splitLines("a\n"), ["a"]);
  assert.deepEqual(splitLines("a\n\n"), ["a", ""]);
  assert.deepEqual(splitLines("\n"), [""]);
  assert.deepEqual(splitLines(""), []);
  assert.equal(firstLine("subject\r\nbody"), "subject");
});

test("bidi controls are detected; invisible characters in names and messages are shown as code points", () => {
  const rlo = ch(0x202e);
  assert.ok(hasBidiControls(`access${rlo}level`));
  assert.ok(hasBidiControls(`x${ch(0x2066)}y`));
  assert.ok(!hasBidiControls("plain text\twith tabs\n"));

  assert.equal(visibleName(`invoice${rlo}fdp.exe`), "invoice‹U+202E›fdp.exe");
  assert.equal(visibleName(`a${ch(0x200b)}b${ch(0xfeff)}`), "a‹U+200B›b‹U+FEFF›");
  assert.equal(visibleName("tab\tnew\nline"), "tab‹U+0009›new‹U+000A›line");
  assert.equal(visibleName(`del${ch(0x7f)} c1${ch(0x85)} ls${ch(0x2028)}`), "del‹U+007F› c1‹U+0085› ls‹U+2028›");
  assert.equal(visibleName("Ünïcödé 名前 ok"), "Ünïcödé 名前 ok", "ordinary non-ASCII text is untouched");

  assert.equal(visibleMessage(`line 1\nline\t2\r\n${rlo}x`), "line 1\nline\t2\r\n‹U+202E›x");
  assert.equal(visibleMessage(`bell${ch(7)}`), "bell‹U+0007›");
});

test("app URLs: the files and branch commits pages take a branch; every other page is pinned to a hash", () => {
  assert.equal(routes.files("local", "my game"), "/local/my%20game");
  assert.equal(routes.files("local", "g", "feature/x", "Content/AI"), "/local/g?branch=feature%2Fx&path=Content%2FAI");
  assert.equal(routes.tree("local", "g", h, ""), `/local/g/tree/${h}`);
  assert.equal(routes.tree("local", "g", h, "Docs", "main"), `/local/g/tree/${h}?path=Docs&branch=main`);
  assert.equal(routes.blob("local", "g", h, "a b.txt"), `/local/g/blob/${h}?path=a+b.txt`);
  assert.equal(routes.history("local", "g", h, null, "main"), `/local/g/history/${h}?branch=main`);
  assert.equal(routes.revision("local", "g", h), `/local/g/revision/${h}`);
  assert.equal(routes.revision("local", "g", h, "main", "Assets/a b.cs"), `/local/g/revision/${h}?file=Assets%2Fa+b.cs&branch=main`);
  assert.equal(routes.fileHistory("local", "g", h, "a.txt", "main"), `/local/g/file-history/${h}?path=a.txt&branch=main`);
  assert.equal(routes.fileHistory("local", "g", h, "new.txt", null, { revision: "c".repeat(64), path: "old.txt" }), `/local/g/file-history/${h}?path=new.txt&from=${"c".repeat(64)}&at=old.txt`);
  assert.equal(routes.commits("local", "g"), "/local/g/history");
  assert.equal(routes.commits("local", "g", "feature/x"), "/local/g/history?branch=feature%2Fx");
});

test("route matching decodes names that need encoding, slashes included", () => {
  const table = [
    { path: "/" }, { path: "/:server/:repo" }, { path: "/:server/:repo/tree/:rev" }, { path: "/:server/:repo/blob/:rev" },
    { path: "/:server/:repo/history" }, { path: "/:server/:repo/history/:rev" }, { path: "/:server/:repo/revision/:rev" }, { path: "*" },
  ];
  const match = (url: string) => {
    const m = matchRoutes(table, url);
    const last = m?.[m.length - 1];
    return last ? { route: last.route.path, params: last.params } : null;
  };
  for (const name of ["my game", "a/b", "tree", "100%", "名前", "a?b#c"]) {
    const url = routes.tree("local", name, h, "");
    assert.deepEqual(match(url), { route: "/:server/:repo/tree/:rev", params: { server: "local", repo: name, rev: h } }, name);
    assert.deepEqual(match(routes.files("local", name).split("?")[0]!), { route: "/:server/:repo", params: { server: "local", repo: name } }, name);
    assert.deepEqual(match(routes.commits("local", name, "main").split("?")[0]!), { route: "/:server/:repo/history", params: { server: "local", repo: name } }, name);
    assert.deepEqual(match(routes.history("local", name, h).split("?")[0]!), { route: "/:server/:repo/history/:rev", params: { server: "local", repo: name, rev: h } }, name);
  }
  assert.equal(match("/local/g/unknown/x")?.route, "*");
});

test("paths follow the API's rules; breadcrumbs and parents", () => {
  for (const p of ["a", "a/b.txt", "Content/AI/BB.uasset", "名前/x"]) assert.ok(isValidPath(p, false), p);
  assert.ok(isValidPath("", true));
  for (const p of ["", "/a", "a/", "a//b", "./a", "a/../b", "..", "a\\b", `a${ch(0)}b`]) assert.ok(!isValidPath(p, false), JSON.stringify(p));
  assert.deepEqual(pathSegments("Content/AI/x"), [{ name: "Content", path: "Content" }, { name: "AI", path: "Content/AI" }, { name: "x", path: "Content/AI/x" }]);
  assert.deepEqual(pathSegments(""), []);
  assert.deepEqual([parentPath("a/b/c"), parentPath("a"), baseName("a/b/c.txt"), baseName("c")], ["a/b", "", "c.txt", "c"]);
});

test("formatting", () => {
  assert.deepEqual([formatSize(0), formatSize(1023), formatSize(1024), formatSize(5 * 1024 * 1024), formatSize(1536)], ["0 B", "1023 B", "1.0 KiB", "5.0 MiB", "1.5 KiB"]);
  assert.equal(shortHash(h), h.slice(0, 12));
});

test("dev and preview servers bind loopback only; the proxy targets a loopback API only", () => {
  for (const host of [undefined, "127.0.0.1", "localhost", "::1", "LOCALHOST"]) assertLoopbackHost(host, "server");
  for (const host of [true, "0.0.0.0", "::", "192.168.1.5", "example.com", ""]) {
    assert.throws(() => assertLoopbackHost(host as string | boolean, "server"), /server.host must be 127.0.0.1/, String(host));
  }
  assert.equal(loopbackApiOrigin(undefined), "http://127.0.0.1:4300");
  assert.equal(loopbackApiOrigin("http://localhost:4400"), "http://localhost:4400");
  assert.equal(loopbackApiOrigin("http://[::1]:4300/"), "http://[::1]:4300");
  for (const bad of ["http://192.0.2.5:4300", "https://127.0.0.1:4300", "http://127.0.0.1:4300/api", "http://user:pw@127.0.0.1:4300", "http://127.0.0.1.example.com:4300", "nonsense"]) {
    assert.throws(() => loopbackApiOrigin(bad), /LOREHUB_API_URL/, bad);
  }
});

test("showSpaces: spaces HTML would drop are kept, other spaces and tabs are named", () => {
  const nb = String.fromCharCode(0xa0);
  assert.equal(showSpaces("a  b"), `a ${nb}b`);
  assert.equal(showSpaces("  a"), `${nb}${nb}a`);
  assert.equal(showSpaces("a b"), "a b", "a single inner space is untouched");
  assert.equal(showSpaces(`a${nb}b${String.fromCharCode(0x3000)}c\td`), "a‹U+00A0›b‹U+3000›c‹U+0009›d");
  assert.equal(showSpaces(visibleMessage("line 1\nline 2")), "line 1\nline 2", "line breaks are left to the caller");
});
