// Download links (F013): a link always carries the displayed file's bytes and name, including
// when navigating between two cached files. The blob: URLs are real (Node's URL.createObjectURL)
// and read back with resolveObjectURL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { createDownloadLink, linkFor, revokeDownloadLink, type DownloadLink } from "../src/lib/download.ts";

const bytesOf = async (url: string) => {
  const blob = resolveObjectURL(url);
  return blob ? [...new Uint8Array(await blob.arrayBuffer())] : null;
};

/**
 * DownloadBytes' lifecycle, step by step as React runs it: render with the props (the link
 * shown is linkFor(state, props)), then, if bytes or name changed, the effect cleanup revokes
 * the previous link and the effect creates the new one (state update, re-render).
 */
function component() {
  let state: DownloadLink | null = null;
  let deps: [Uint8Array, string] | null = null;
  const revoked: string[] = [];
  return {
    render(bytes: Uint8Array, fileName: string) {
      const shownBeforeEffect = linkFor(state, bytes, fileName);
      if (!deps || deps[0] !== bytes || deps[1] !== fileName) {
        if (state) { revokeDownloadLink(state); revoked.push(state.url); }
        state = createDownloadLink(bytes, fileName);
        deps = [bytes, fileName];
      }
      return { shownBeforeEffect, shown: linkFor(state, bytes, fileName) };
    },
    revoked,
  };
}

test("navigating between two cached files: each render offers only the displayed file's bytes and name", async () => {
  // Two files as the query cache holds them: the same array objects are returned on every visit.
  const a = { bytes: new Uint8Array([1, 2, 3]), name: "a.bin" };
  const b = { bytes: new Uint8Array([9, 8]), name: "b.bin" };
  const c = component();

  const first = c.render(a.bytes, a.name);
  assert.equal(first.shownBeforeEffect, null);
  assert.deepEqual([first.shown!.fileName, await bytesOf(first.shown!.url)], ["a.bin", [1, 2, 3]]);

  const toB = c.render(b.bytes, b.name); // cached: no loading render in between
  assert.equal(toB.shownBeforeEffect, null, "a.bin's link is never offered under b.bin's name");
  assert.deepEqual([toB.shown!.fileName, await bytesOf(toB.shown!.url)], ["b.bin", [9, 8]]);
  assert.equal(await bytesOf(first.shown!.url), null, "the previous link was revoked");

  const backToA = c.render(a.bytes, a.name);
  assert.equal(backToA.shownBeforeEffect, null);
  assert.deepEqual([backToA.shown!.fileName, await bytesOf(backToA.shown!.url)], ["a.bin", [1, 2, 3]]);
  assert.notEqual(backToA.shown!.url, first.shown!.url, "a fresh URL; the revoked one is not reused");
  assert.equal(c.revoked.length, 2);
  revokeDownloadLink(backToA.shown!);
});

test("a link matches only the same bytes and the same name", () => {
  const bytes = new Uint8Array([1]);
  const link = createDownloadLink(bytes, "x.bin");
  try {
    assert.equal(linkFor(link, bytes, "x.bin"), link);
    assert.equal(linkFor(link, bytes, "y.bin"), null, "same bytes under another name");
    assert.equal(linkFor(link, new Uint8Array([1]), "x.bin"), null, "equal content from another response");
    assert.equal(linkFor(null, bytes, "x.bin"), null);
  } finally {
    revokeDownloadLink(link);
  }
});

test("the blob is served as application/octet-stream", async () => {
  const link = createDownloadLink(new Uint8Array([60, 104, 49, 62]), "page.html"); // "<h1>"
  try {
    assert.equal(resolveObjectURL(link.url)?.type, "application/octet-stream");
  } finally {
    revokeDownloadLink(link);
  }
});
