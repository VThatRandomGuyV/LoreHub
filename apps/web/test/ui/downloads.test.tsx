// Download links (F013, F017) in the rendered app: navigating between two files, cached ones
// included, every committed render offers only the displayed file's bytes under its name.
// Rendered in StrictMode, whose doubled effects create and revoke links an extra time.
//
// jsdom has no blob: URLs, so URL.createObjectURL is replaced by a registry that keeps every
// Blob it was given (to read back later) and tracks which URLs are still live.
import { afterEach, beforeEach, expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { FakeLoreHub } from "./fake-api.ts";
import { renderApp, unmountAll } from "./harness.tsx";

const FILES = { "bin/a.bin": new Uint8Array([0, 1, 2]), "bin/b.bin": new Uint8Array([0, 9, 8, 7]) };
const EXPECTED: Record<string, number[]> = { "a.bin": [0, 1, 2], "b.bin": [0, 9, 8, 7] };

const created = new Map<string, Blob>();
const live = new Set<string>();
const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };

beforeEach(() => {
  let n = 0;
  URL.createObjectURL = (blob: Blob) => {
    const url = `blob:lorehub-test/${n++}`;
    created.set(url, blob);
    live.add(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => { live.delete(url); };
});

afterEach(() => {
  unmountAll();
  URL.createObjectURL = original.create;
  URL.revokeObjectURL = original.revoke;
  created.clear();
  live.clear();
});

const bytesOf = (blob: Blob) => new Promise<number[]>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve([...new Uint8Array(reader.result as ArrayBuffer)]);
  reader.onerror = () => reject(reader.error);
  reader.readAsArrayBuffer(blob);
});

/** The Download link on screen once it offers `name`. */
async function linkFor(name: string): Promise<HTMLAnchorElement> {
  return waitFor(() => {
    const a = screen.getByRole("link", { name: "Download" }) as HTMLAnchorElement;
    expect(a.getAttribute("download")).toBe(name);
    return a;
  });
}

test("navigating between two files, cached or not: every render offers the displayed file's bytes and name only", async () => {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const r1 = fake.commit("game", "main", FILES);
  const blobPath = (p: string) => `/s/game/blob/${r1}?path=${encodeURIComponent(p)}`;

  // Every (href, download) pair a committed render put on screen.
  const offered: Array<[string, string]> = [];
  const record = () => {
    for (const a of document.querySelectorAll("a[download]")) offered.push([a.getAttribute("href")!, a.getAttribute("download")!]);
  };
  const app = renderApp(fake, blobPath("bin/a.bin"), { strict: true, onCommit: record });

  const a1 = await linkFor("a.bin");
  expect(await bytesOf(created.get(a1.href)!)).toEqual(EXPECTED["a.bin"]);

  await app.go(blobPath("bin/b.bin"));
  const b1 = await linkFor("b.bin");
  expect(await bytesOf(created.get(b1.href)!)).toEqual(EXPECTED["b.bin"]);
  expect(live.has(a1.href)).toBe(false); // revoked when the page moved on

  const reads = fake.count("/api/repos/s/game/blob");
  await app.go(-1); // back to a.bin: cached, no loading render in between
  const a2 = await linkFor("a.bin");
  expect(await bytesOf(created.get(a2.href)!)).toEqual(EXPECTED["a.bin"]);
  expect(a2.href).not.toBe(a1.href); // a fresh URL; the revoked one is not reused
  await app.go(1); // forward to b.bin: cached too
  const b2 = await linkFor("b.bin");
  expect(await bytesOf(created.get(b2.href)!)).toEqual(EXPECTED["b.bin"]);
  expect(fake.count("/api/repos/s/game/blob")).toBe(reads); // both came from the cache

  // At no committed render was a link for one file offered under the other's name.
  expect(offered.length).toBeGreaterThan(3);
  for (const [href, name] of offered) expect(await bytesOf(created.get(href)!), `${href} as ${name}`).toEqual(EXPECTED[name]);
  expect(new Set(offered.map(([, name]) => name))).toEqual(new Set(["a.bin", "b.bin"]));
  expect([...live]).toEqual([b2.href]); // only the link on screen is live
});
