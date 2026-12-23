// Finding the way around (#83): addresses with the short id LoreHub shows, one page back in the
// Commits, a folder's own history, large files, and what the browser tab is called.
//   npx vitest run test/ui/navigation.test.tsx
import { afterEach, expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { FakeLoreHub, OLD_ID } from "./fake-api.ts";
import { renderApp, unmountAll } from "./harness.tsx";

// What Primer's components ask of a browser and jsdom doesn't have.
globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS;
window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });

afterEach(unmountAll);

/** The fake API, with these paths (path and query) answered by the test. */
function world(files: Record<string, string> = { "Art/a.txt": "1" }) {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const head = fake.commit("game", "main", files, "first files");
  const answers = new Map<string, { status: number; body: object }>();
  const fetch = (input: string): Promise<Response> => {
    const found = answers.get(input);
    if (!found) return fake.fetch(input);
    fake.calls.push(input);
    return Promise.resolve(new Response(JSON.stringify(found.body), { status: found.status, headers: { "content-type": "application/json" } }));
  };
  const open = (path: string) => renderApp({ fetch } as unknown as FakeLoreHub, path);
  return { fake, head, answers, open };
}
const SHORT = "0123456789ab";
const lookup = `/api/repos/s/game/resolve?revision=${SHORT}`;
const link = (name: string | RegExp) => screen.findByRole("link", { name });

test("an address with the short id goes on to the full one, keeps the rest and leaves no step behind", async () => {
  const { head, answers, open, fake } = world();
  answers.set(lookup, { status: 200, body: { repositoryId: OLD_ID, revision: SHORT.padEnd(64, "c"), complete: true } });
  const short = head.slice(0, 12);
  answers.set(`/api/repos/s/game/resolve?revision=${short}`, { status: 200, body: { repositoryId: OLD_ID, revision: head, complete: true } });
  const app = open("/");
  for (const [page, rest] of [["blob", "?path=Art%2Fa.txt&branch=main"], ["tree", "?path=Art"], ["history", ""], ["revision", "?branch=main"], ["revision", "/graph?entry=0&path=Art%2Fa.txt"]]) {
    await app.go(`/s/game/${page}/${short}${rest}`);
    await waitFor(() => expect(app.location()).toBe(`/s/game/${page}/${head}${rest}`));
  }
  await app.go(-1);
  expect(app.location()).toBe(`/s/game/revision/${head}?branch=main`);
  const asked = fake.count("/api/repos/s/game/resolve", "revision=");
  expect(asked).toBe(5);
  await app.go(`/s/game/tree/${head}`);
  await link("Art");
  expect(fake.count("/api/repos/s/game/resolve", "revision=")).toBe(asked); // a full id needs no lookup
});

test("a short id that is unknown, ambiguous or not certain opens nothing by itself", async () => {
  const { answers, open } = world();
  answers.set(lookup, { status: 404, body: { error: { code: "revision_not_found", message: `no revision on this repository's branches has an id that starts with ${SHORT}` } } });
  const app = open(`/s/game/revision/${SHORT}?branch=main`);
  await screen.findByText("Revision not found");
  expect(document.title).toBe(`Revision ${SHORT} · game · LoreHub`);
  expect((await link("Open the list of commits")).getAttribute("href")).toBe("/s/game/history?branch=main");

  answers.set(lookup, { status: 409, body: { error: { code: "ambiguous_revision", message: `more than one revision id starts with ${SHORT}` } } });
  await app.go(`/s/game/revision/${SHORT}`);
  await screen.findByText("This short id fits more than one revision");

  const found = SHORT.padEnd(64, "c");
  answers.set(lookup, { status: 200, body: { repositoryId: OLD_ID, revision: found, complete: false } });
  await app.go(`/s/game/tree/${SHORT}?path=Art`);
  expect((await link(`Open revision ${SHORT}`)).getAttribute("href")).toBe(`/s/game/tree/${found}?path=Art`);
  expect(app.location()).toBe(`/s/game/tree/${SHORT}?path=Art`);

  await app.go("/s/game/tree/0123456");
  await screen.findByText(/at least the first 12 of them/);
});

test("Newer goes back one page, or to the first one under its own name", async () => {
  const { fake, open, answers, head: first } = world();
  let head = first;
  const line = [first];
  for (let i = 2; i <= 95; i++) line.unshift(head = fake.commit("game", "main", { "f.txt": String(i) }, `commit ${i}`));
  const page = (cursor: string, previousCursor: string | null) => {
    const at = line.indexOf(cursor), url = `/api/repos/s/game/history/${head}?cursor=${cursor}&limit=30`;
    const revisions = line.slice(at, at + 30).map((revision, i) => ({ revision, number: 95 - at - i, parents: [], message: `commit ${95 - at - i}`, timestamp: null, author: null }));
    answers.set(url, { status: 200, body: { repositoryId: OLD_ID, anchor: head, revisions, nextCursor: line[at + 30] ?? null, previousCursor } });
  };
  page(line[90]!, line[60]!);
  page(line[30]!, head);
  page(line[45]!, null);
  const app = open(`/s/game/history/${head}?cursor=${line[90]}`); // opened directly, as from a shared link
  expect((await link("Newer")).getAttribute("href")).toBe(`/s/game/history/${head}?cursor=${line[60]}`);
  expect(document.title).toBe(`Commits up to ${head.slice(0, 12)} · game · LoreHub`);
  await app.go(`/s/game/history/${head}?cursor=${line[30]}`);
  await screen.findByText("commit 65");
  expect((await link("Newer")).getAttribute("href")).toBe(`/s/game/history/${head}`);
  await app.go(`/s/game/history/${head}?cursor=${line[45]}`);
  expect((await link("Newest")).getAttribute("href")).toBe(`/s/game/history/${head}`);
});

test("History on a folder opens the folder's own history, which speaks of a folder", async () => {
  const { head, answers, open } = world();
  const app = open(`/s/game/tree/${head}?path=Art&branch=main`);
  const history = (await link("History of Art")).getAttribute("href")!;
  expect(history).toBe(`/s/game/file-history/${head}?path=Art&branch=main`);
  expect(document.title).toBe(`Art at ${head.slice(0, 12)} · game · LoreHub`);
  const revision = { revision: head, number: 1, parents: [], message: "first files", timestamp: null, author: null, git: null };
  answers.set(`/api/repos/s/game/file-history/${head}?path=Art&limit=30`,
    { status: 200, body: { repositoryId: OLD_ID, revision: head, path: "Art", pathKind: "directory", entries: [{ revision, path: "Art", kind: "added" }], next: null, end: "added" } });
  await app.go(history);
  expect((await link("View folder")).getAttribute("href")).toBe(`/s/game/tree/${head}?path=Art&branch=main`);
  expect((await link("Browse the folder at this revision")).getAttribute("href")).toBe(`/s/game/tree/${head}?path=Art&branch=main`);
  expect((await link("first files")).getAttribute("href")).toBe(`/s/game/revision/${head}?branch=main`); // no file to open there
  expect(document.querySelector("main")!.textContent).toMatch(/changed anything in this folder.*the folder was added in #1/s);
  expect(document.querySelector("main")!.textContent).not.toMatch(/\bfile\b/);
  expect(document.title).toBe("History of Art · game · LoreHub");
  // The repository's root has the whole history.
  await app.go(`/s/game/tree/${head}`);
  expect((await link("History")).getAttribute("href")).toBe(`/s/game/history/${head}`);
});

test("a file too large to show is offered as a download; one too large for that too is not", async () => {
  const { head, answers, open } = world();
  const large = (message: string, reason?: string) => ({ status: 413, body: { error: { code: "too_large", message, reason } } });
  answers.set(`/api/repos/s/game/blob/${head}?path=Art%2Fbig+one%26more.mp4`, large("This file is 20 MiB. LoreHub shows files up to 5 MiB.", "downloadable"));
  answers.set(`/api/repos/s/game/blob/${head}?path=huge.bin`, large("This file is 2 GiB. LoreHub shows files up to 5 MiB and downloads files up to 1 GiB."));
  const app = open(`/s/game/blob/${head}?path=${encodeURIComponent("Art/big one&more.mp4")}`);
  const download = await link("Download");
  expect([download.getAttribute("href"), download.getAttribute("download")]).toEqual([`/api/repos/s/game/download/${head}?path=Art%2Fbig+one%26more.mp4`, "big one&more.mp4"]);
  await screen.findByText(/This file is 20 MiB\. LoreHub shows files up to 5 MiB\. Download it to view it\./);
  expect(document.title).toBe(`big one&more.mp4 at ${head.slice(0, 12)} · game · LoreHub`);
  await app.go(`/s/game/blob/${head}?path=huge.bin`);
  await screen.findByText(/downloads files up to 1 GiB/);
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
});
