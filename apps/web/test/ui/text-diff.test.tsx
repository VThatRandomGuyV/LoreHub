// Text diffs on the revision page, in the rendered app (criterion 26 of
// docs/design/semantic-diff-integration.md): only the opened file's two versions are fetched,
// moves use the previous path at the base, and every result has its wording.
import { afterEach, describe, expect, test, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ChangedPath } from "@lorehub/api-types";
import { TEXT_DIFF_LIMITS } from "../../src/lib/textdiff.ts";
import { FakeLoreHub, NEW_ID, OLD_ID } from "./fake-api.ts";
import { renderApp, settle, unmountAll } from "./harness.tsx";

afterEach(unmountAll);

type Content = string | Uint8Array;

/** One revision that changes `before` to `after`; its details come from the fake, or from `changes`. */
function sandbox(before: Record<string, Content>, after: Record<string, Content>, changes?: ChangedPath[]) {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const base = fake.commit("game", "main", before, "first");
  const rev = fake.commit("game", "main", after, "second");
  if (changes) fake.setDetail("game", rev, { changes });
  return { fake, base, rev, page: `/s/game/revision/${rev}` };
}
const row = (path: string) => screen.getByRole("link", { name: path }).closest("li")!;
async function open(path: string): Promise<HTMLElement> {
  await screen.findByRole("link", { name: path });
  const r = row(path);
  fireEvent.click(within(r).getByRole("button", { name: /Show source text diff/ }));
  await waitFor(() => expect(r.textContent).not.toContain("Reading both versions"));
  return r;
}
const blobs = (fake: FakeLoreHub) => fake.calls.filter(c => c.includes("/blob/"));
/** The diff's rows as [line before, line after, marker, text]. */
const rows = (r: HTMLElement) => [...r.querySelectorAll("tr[data-row]")].map(tr => {
  const [o, n, m, text] = [...tr.querySelectorAll("td")];
  return [o!.textContent, n!.textContent, m!.querySelector("[aria-hidden]")!.textContent, text!.textContent];
});

describe("fetching", () => {
  test("nothing is fetched before opening; then exactly the two versions of that file, without a report", async () => {
    const { fake, base, rev, page } = sandbox({ "a.txt": "1\n", "b.txt": "1\n", "c.txt": "1\n" }, { "a.txt": "2\n", "b.txt": "2\n", "c.txt": "2\n" });
    fake.setReport("game", rev, { error: [500, "internal_error"] }); // text diffs don't depend on it
    renderApp(fake, page);
    await screen.findByRole("link", { name: "b.txt" });
    await settle();
    expect(blobs(fake)).toEqual([]);

    const r = await open("b.txt");
    expect(rows(r)).toEqual([["1", "", "−", "1"], ["", "1", "+", "2"]]);
    expect(blobs(fake).sort()).toEqual([`/api/repos/s/game/blob/${base}?path=b.txt`, `/api/repos/s/game/blob/${rev}?path=b.txt`].sort());

    const toggle = within(r).getByRole("button", { name: "Hide text diff of b.txt" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(rows(r)).toEqual([]);
    await open("b.txt"); // revision data: not fetched again
    expect(blobs(fake).length).toBe(2);
  });

  test("a move reads the previous path at the base; so does a copy", async () => {
    const changes: ChangedPath[] = [
      { path: "new/m.txt", previousPath: "old/m.txt", kind: "moved", contentChanged: true },
      { path: "new/c.txt", previousPath: "old/c.txt", kind: "copied", contentChanged: true },
      { path: "same.txt", previousPath: "old/same.txt", kind: "moved", contentChanged: false },
      { path: "added.txt", kind: "added", contentChanged: true },
      { path: "gone.txt", kind: "removed", contentChanged: true },
    ];
    const { fake, base, rev, page } = sandbox({ "old/m.txt": "one\n", "old/c.txt": "x\n" }, { "new/m.txt": "two\n", "new/c.txt": "y\n" }, changes);
    renderApp(fake, page);
    expect(rows(await open("new/m.txt"))).toEqual([["1", "", "−", "one"], ["", "1", "+", "two"]]);
    expect(rows(await open("new/c.txt"))).toEqual([["1", "", "−", "x"], ["", "1", "+", "y"]]);
    expect(blobs(fake).sort()).toEqual([
      `/api/repos/s/game/blob/${base}?path=old%2Fm.txt`, `/api/repos/s/game/blob/${rev}?path=new%2Fm.txt`,
      `/api/repos/s/game/blob/${base}?path=old%2Fc.txt`, `/api/repos/s/game/blob/${rev}?path=new%2Fc.txt`,
    ].sort());
    for (const path of ["same.txt", "added.txt", "gone.txt"]) expect(within(row(path)).queryByRole("button")).toBeNull();
    const links = within(row("new/m.txt")).getAllByRole("link").map(a => a.getAttribute("href"));
    expect(links).toContain(`/s/game/blob/${base}?path=old%2Fm.txt`);
  });

  test("a first revision has nothing to compare with", async () => {
    const fake = new FakeLoreHub();
    fake.addRepository("game");
    const rev = fake.commit("game", "main", { "a.txt": "1" });
    fake.setDetail("game", rev, { changes: [{ path: "a.txt", kind: "modified", contentChanged: true }] });
    renderApp(fake, `/s/game/revision/${rev}`);
    await screen.findByRole("link", { name: "a.txt" });
    expect(screen.queryByRole("button", { name: /Show source text diff/ })).toBeNull();
  });

  test("a version that can't be read: the error, 'Try again' where it can help, and links to both", async () => {
    const { fake, page } = sandbox({ "other.txt": "1" }, { "a.txt": "2" }, [{ path: "a.txt", kind: "modified", contentChanged: true }]);
    renderApp(fake, page);
    const r = await open("a.txt");
    expect((await within(r).findByRole("alert")).textContent).toContain("Path not found in this revision");
    expect(within(r).getByRole("link", { name: "the version before" })).not.toBeNull();
    expect(within(r).getByRole("link", { name: "the version after" })).not.toBeNull();
  });

  test("an opened diff does not carry over to another revision's page", async () => {
    const { fake, base, page } = sandbox({ "a.txt": "1\n" }, { "a.txt": "2\n" });
    const app = renderApp(fake, page);
    await open("a.txt");
    const third = fake.commit("game", "main", { "a.txt": "3\n" });
    await app.go(`/s/game/revision/${third}`);
    await waitFor(() => expect(row("a.txt")).not.toBeNull());
    expect(within(row("a.txt")).getByRole("button", { name: /Show source text diff/ }).getAttribute("aria-expanded")).toBe("false");
    expect(blobs(fake).some(c => c.includes(third))).toBe(false);
    expect(base).not.toBe(third);
  });
});

describe("results", () => {
  async function result(before: Content, after: Content): Promise<HTMLElement> {
    const { fake, page } = sandbox({ "a.txt": before }, { "a.txt": after }, [{ path: "a.txt", kind: "modified", contentChanged: true }]);
    renderApp(fake, page);
    return open("a.txt");
  }
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]);

  test("a unified diff with line numbers, context, markers as text, and a name", async () => {
    const before = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    const r = await result(before, before.replace("l6\n", "six\n"));
    expect(within(r).getByText("@@ -3,7 +3,7 @@")).not.toBeNull();
    expect(rows(r)).toEqual([
      ["3", "3", "", "l3"], ["4", "4", "", "l4"], ["5", "5", "", "l5"], ["6", "", "−", "l6"], ["", "6", "+", "six"], ["7", "7", "", "l7"], ["8", "8", "", "l8"], ["9", "9", "", "l9"],
    ]);
    const region = within(r).getByRole("region", { name: "Text diff of a.txt" });
    expect(region.getAttribute("tabindex")).toBe("0"); // scrollable with the keyboard
    expect(within(region).getByText("removed").className).toBe("sr-only");
    expect(r.textContent).toContain("1 line added, 1 line removed");
  });

  test("identical bytes", async () => expect((await result("a\n", "a\n")).textContent).toContain("Identical bytes"));

  test("binary", async () => {
    const r = await result(new Uint8Array([1, 0, 2]), new Uint8Array([1, 0, 3]));
    expect(r.textContent).toContain("Binary file; no text diff");
    expect(within(r).getByRole("link", { name: "the version after" })).not.toBeNull();
  });

  test("too large in bytes, in lines, and between the first and the last change", async () => {
    expect((await result("a", "b".repeat(TEXT_DIFF_LIMITS.maxBytes + 1))).textContent).toContain("Too large for an inline diff (over 2.0 MiB)");
    unmountAll();
    expect((await result("a", "\n".repeat(TEXT_DIFF_LIMITS.maxInputLines + 1))).textContent).toContain("Too large for an inline diff (over 50,000 lines)");
    unmountAll();
    const middle = "x\n".repeat(TEXT_DIFF_LIMITS.maxLines);
    const r = await result(`a\n${middle}b\n`, `c\n${middle}d\n`);
    expect(r.textContent).toContain("Too large for an inline diff (over 10,000 lines from the first change to the last)");
    expect(within(r).getByRole("link", { name: "the version before" })).not.toBeNull();
  });

  test("too many changes, and out of time", async () => {
    const lines = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join("\n");
    expect((await result(lines("a", 1500), lines("b", 1500))).textContent).toContain("Too many changes for an inline diff");
    unmountAll();
    let t = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (t += 1000));
    expect((await result("a\n", "b\n")).textContent).toContain("Too many changes for an inline diff");
    clock.mockRestore();
  });

  test("only line endings, only the final newline, only the byte order mark, and all three", async () => {
    let r = await result("a\r\nb\r\n", "a\nb\n");
    expect(r.textContent).toContain("No changes to the text: only line endings changed");
    expect(r.textContent).toContain("Line endings changed on 2 lines (CRLF → LF): lines 1, 2");
    expect(rows(r)).toEqual([]);
    unmountAll();
    r = await result("a\nb", "a\nb\n");
    expect(r.textContent).toContain("No changes to the text: only the final newline changed");
    expect(r.textContent).toContain("Final newline added");
    expect(rows(r)).toEqual([["1", "1", "", "a"], ["2", "", "−", "b"], ["", "2", "+", "b"]]);
    expect(within(r).getAllByText("\\ No newline at end of file").length).toBe(1);
    unmountAll();
    r = await result("a\n", bom);
    expect(r.textContent).toContain("No changes to the text: only the byte order mark changed");
    expect(r.textContent).toContain("Byte order mark added");
    unmountAll();
    r = await result(bom, "a");
    expect(r.textContent).toContain("only the final newline and the byte order mark changed");
    unmountAll();
    r = await result(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a\r\nb")]), "a\nb\n");
    expect(r.textContent).toContain("only line endings, the final newline, and the byte order mark changed");
  });

  test("a change of text together with line endings: both are told", async () => {
    const r = await result("a\r\nb\r\n", "a\nc\n");
    expect(r.textContent).not.toContain("No changes to the text");
    expect(r.textContent).toContain("Line endings changed on 1 line (CRLF → LF): line 1");
    expect(rows(r)).toEqual([["1", "1", "", "a"], ["2", "", "−", "b"], ["", "2", "+", "c"]]);
  });

  test("content is shown literally, invisible characters written out, with a warning for bidirectional ones", async () => {
    const rlo = String.fromCharCode(0x202e);
    const r = await result("a\n", `<img src=x>${rlo}${String.fromCharCode(0x200b)}\tend\n`);
    expect(rows(r)[1]![3]).toBe("<img src=x>‹U+202E›‹U+200B›\tend");
    expect(r.querySelector("img")).toBeNull();
    expect(within(r).getByRole("note").textContent).toContain("bidirectional");
    expect(r.textContent).not.toContain(rlo);
    unmountAll();
    expect(within(await result("a\n", "b\n")).queryByRole("note")).toBeNull();
  });

  test("500 diff lines at first, then all; a long line is cut with a count", async () => {
    const lines = (tag: string) => Array.from({ length: 400 }, (_, i) => `${tag}${i}`).join("\n") + "\n";
    let r = await result(lines("a"), lines("b"));
    expect(rows(r).length).toBe(500);
    expect(r.textContent).toContain("Showing 500 of 800 diff lines.");
    fireEvent.click(within(r).getByRole("button", { name: "Show all" }));
    expect(rows(r).length).toBe(800);
    unmountAll();
    r = await result("a\n", "x".repeat(2500) + "\n");
    expect(rows(r)[1]![3]).toBe(`${"x".repeat(2000)}… (500 more characters)`);
  });

  test("a diff past the output limit says what is missing", async () => {
    const line = (tag: string) => `${tag.repeat(1999)}\n`;
    const r = await result(Array.from({ length: 400 }, (_, i) => `${i}${line("a")}`).join(""), Array.from({ length: 400 }, (_, i) => `${i}${line("b")}`).join(""));
    expect(r.textContent).toContain("This diff is too long to show whole: these are the first 500 of 800 lines.");
  });
});

describe("repository identity", () => {
  test("a version read from another repository shows the conflict, not a diff", async () => {
    const { fake, rev, page } = sandbox({ "a.txt": "1\n" }, { "a.txt": "2\n" });
    renderApp(fake, page);
    await screen.findByRole("link", { name: "a.txt" });
    const held = fake.hold(url => url.pathname.includes(`/blob/${rev}`));
    fireEvent.click(within(row("a.txt")).getByRole("button", { name: /Show source text diff/ }));
    await settle();
    fake.recreate("game");
    held.release();
    await screen.findByText("The repository changed while you were browsing");
    expect(document.querySelector("tr[data-row]")).toBeNull();
  });

  test("the explicit comparison: cached versions of another repository than the details'", async () => {
    const { fake, base, rev, page } = sandbox({ "a.txt": "1\n" }, { "a.txt": "2\n" });
    let commits = 0;
    let diffShown = false;
    const { services } = renderApp(fake, page, { onCommit: () => { commits++; diffShown ||= document.querySelector("tr[data-row]") !== null; } });
    await screen.findByRole("link", { name: "a.txt" });
    for (const [at, text] of [[base, "1\n"], [rev, "9\n"]] as const) {
      services.queryClient.setQueryData(services.q.blob("s", "game", at, "a.txt").queryKey, { repositoryId: at === base ? OLD_ID : NEW_ID, bytes: new TextEncoder().encode(text) });
    }
    // At every commit: not even for a moment before the conflict replaces the page.
    fireEvent.click(within(row("a.txt")).getByRole("button", { name: /Show source text diff/ }));
    await screen.findByText("The repository changed while you were browsing");
    expect(commits).toBeGreaterThan(0);
    expect(diffShown).toBe(false);
    expect(document.querySelector("tr[data-row]")).toBeNull();
    expect(services.identities.conflict("s", "game")).toMatchObject({ expected: OLD_ID, actual: NEW_ID });
    expect(blobs(fake)).toEqual([]);
  });
});
