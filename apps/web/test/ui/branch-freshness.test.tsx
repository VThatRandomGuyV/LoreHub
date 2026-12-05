// Branch freshness (F011, F017, F051) in the rendered app: entering a branch view resolves the
// server's current head through /resolve, never from the branch list, which may be stale; an
// open view keeps its snapshot through focus and reconnect events (delivered to the client
// QueryClientProvider mounted) until "Check for newer revisions"; back and forward resolve
// again; links stay pinned; the branch selector enters a new visit.
import { afterEach, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryObserver } from "@tanstack/react-query";
import { FakeLoreHub, NEW_ID } from "./fake-api.ts";
import { renderApp, settle, unmountAll } from "./harness.tsx";

const BRANCHES = "/api/repos/s/game/branches";
const RESOLVE = "/api/repos/s/game/resolve";

afterEach(() => {
  unmountAll();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});

function sandbox() {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const r1 = fake.commit("game", "main", { "one.txt": "1" }, "first");
  return { fake, r1 };
}

const fileLink = (name: string) => screen.findByRole("link", { name });

test("an open branch view keeps its snapshot through focus and reconnect; only 'Check for newer revisions' refetches it", async () => {
  const { fake, r1 } = sandbox();
  const app = renderApp(fake, "/s/game");
  expect((await fileLink("one.txt")).getAttribute("href")).toBe(`/s/game/blob/${r1}?path=one.txt&branch=main`);

  // Control: a query that does refetch on these events, to prove they reach the mounted client.
  let controlFetches = 0;
  const control = new QueryObserver(app.services.queryClient, {
    queryKey: ["control"], queryFn: async () => ++controlFetches, staleTime: 0, refetchOnWindowFocus: true, refetchOnReconnect: true,
  });
  const stop = control.subscribe(() => {});
  await settle();

  fake.commit("game", "main", { "two.txt": "2" }, "second"); // someone pushes
  await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
  await settle();
  await act(async () => { onlineManager.setOnline(false); onlineManager.setOnline(true); });
  await settle();
  stop();

  expect(controlFetches).toBe(3); // first fetch, focus, reconnect
  expect(fake.count(RESOLVE)).toBe(1);
  expect(fake.count(BRANCHES)).toBe(1);
  expect(screen.queryByRole("link", { name: "two.txt" })).toBeNull();
  expect(screen.getByRole("link", { name: "one.txt" })).not.toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Check for newer revisions" }));
  await fileLink("two.txt");
  expect(fake.count(RESOLVE)).toBe(2);
  expect(fake.count(BRANCHES)).toBe(2); // the selector's list too, but the head came from /resolve
});

test("every entry into a branch view resolves the head again, back and forward included; pinned pages stay pinned", async () => {
  const { fake } = sandbox();
  const app = renderApp(fake, "/s/game");
  await fileLink("one.txt");

  const r2 = fake.commit("game", "main", { "two.txt": "2" }, "second");
  fireEvent.click(screen.getAllByRole("link", { name: "game" })[0]!); // the repository title: same URL, new visit
  await fileLink("two.txt");
  expect(screen.getByText(/\(its head when you opened this view\)/)).not.toBeNull();

  fireEvent.click(screen.getByRole("link", { name: "History from this revision" }));
  await screen.findByRole("link", { name: "second" });
  await waitFor(() => expect(app.location()).toBe(`/s/game/history/${r2}?branch=main`));

  fake.commit("game", "main", { "three.txt": "3" }, "third");
  await app.go(-1); // back into the branch view
  await fileLink("three.txt");

  fake.commit("game", "main", { "four.txt": "4" }, "fourth");
  await app.go(1); // forward to the history page, pinned to r2
  await screen.findByRole("link", { name: "second" });
  expect(screen.queryByRole("link", { name: "fourth" })).toBeNull();

  await app.go(-1);
  await fileLink("four.txt");
});

test("the branch selector enters a new visit of the chosen branch, from a branch view and from a pinned view", async () => {
  const { fake, r1 } = sandbox();
  fake.commit("game", "feature", { "feature.txt": "f" }, "feature work", r1);
  const app = renderApp(fake, "/s/game");
  await fileLink("one.txt");

  fireEvent.change(screen.getByRole("combobox"), { target: { value: "feature" } });
  await fileLink("feature.txt");
  expect(app.location()).toBe("/s/game?branch=feature");

  fake.commit("game", "feature", { "feature.txt": "f", "more.txt": "m" }, "more feature work");
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "main" } });
  await fileLink("one.txt");
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "feature" } });
  await fileLink("more.txt");

  await app.go(`/s/game/tree/${r1}`); // pinned, reached without a branch
  await fileLink("one.txt");
  const select = await screen.findByRole("combobox") as HTMLSelectElement;
  expect(select.value).toBe("");
  fireEvent.change(select, { target: { value: "feature" } });
  await fileLink("more.txt");
  expect(app.location()).toBe("/s/game?branch=feature");
});

// ---------------------------------------------------------------- F051: enumeration is not resolution

const CONFLICT = "The repository changed while you were browsing";

test("a stale branch list does not decide the head: entering and refreshing a branch view use /resolve", async () => {
  const { fake, r1 } = sandbox();
  fake.freezeBranchList("game"); // the server's shared list read stays at r1
  const r2 = fake.commit("game", "main", { "one.txt": "1", "two.txt": "2" }, "second");
  const app = renderApp(fake, "/s/game");
  expect((await fileLink("two.txt")).getAttribute("href")).toBe(`/s/game/blob/${r2}?path=two.txt&branch=main`);
  expect(fake.count(`/api/repos/s/game/tree/${r1}`)).toBe(0); // the listed (stale) head was never read

  const r3 = fake.commit("game", "main", { "one.txt": "1", "two.txt": "2", "three.txt": "3" }, "third");
  fireEvent.click(screen.getByRole("button", { name: "Check for newer revisions" }));
  await fileLink("three.txt");
  expect(fake.count(RESOLVE)).toBe(2);
  expect(screen.getByRole("link", { name: "History from this revision" }).getAttribute("href")).toBe(`/s/game/history/${r3}?branch=main`);

  // Navigation: a new visit resolves again, still without trusting the frozen list.
  const r4 = fake.commit("game", "main", { "four.txt": "4" }, "fourth");
  await app.go("/s/game?branch=main");
  expect((await fileLink("four.txt")).getAttribute("href")).toBe(`/s/game/blob/${r4}?path=four.txt&branch=main`);
});

test("a branch missing from a stale list opens, and the selector offers it", async () => {
  const { fake, r1 } = sandbox();
  fake.freezeBranchList("game");
  fake.commit("game", "late", { "late.txt": "l" }, "late work", r1); // created after the shared read
  renderApp(fake, "/s/game?branch=late");
  await fileLink("late.txt");
  await waitFor(() => expect(fake.count(BRANCHES)).toBe(1));
  const select = await screen.findByRole("combobox") as HTMLSelectElement;
  expect(select.value).toBe("late");
  expect([...select.options].map(o => o.value)).toEqual(["main", "late"]);
});

test("the branch name is resolved regardless of case; links carry the server's spelling", async () => {
  const { fake, r1 } = sandbox();
  renderApp(fake, "/s/game?branch=MAIN");
  expect((await fileLink("one.txt")).getAttribute("href")).toBe(`/s/game/blob/${r1}?path=one.txt&branch=main`);
});

test("a missing branch is reported with a way to the default branch; a branch without revisions is an empty state", async () => {
  const { fake } = sandbox();
  const app = renderApp(fake, "/s/game?branch=gone");
  await screen.findByText(/The server has no branch named "gone"/);
  expect(screen.getByRole("link", { name: "Open the default branch" }).getAttribute("href")).toBe("/s/game");

  fake.createEmptyBranch("game", "fresh");
  await app.go("/s/game?branch=fresh");
  await screen.findByText(/The branch "fresh" has no revisions yet/);
  expect(fake.count("/api/repos/s/game/tree")).toBe(0);
  const r2 = fake.commit("game", "fresh", { "first.txt": "f" }, "first on fresh");
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect((await fileLink("first.txt")).getAttribute("href")).toBe(`/s/game/blob/${r2}?path=first.txt&branch=fresh`);
});

test("a branch that appears later opens on retry, without a stale list's help", async () => {
  const { fake, r1 } = sandbox();
  fake.freezeBranchList("game");
  renderApp(fake, "/s/game?branch=late");
  await screen.findByText(/The server has no branch named "late"/);
  fake.commit("game", "late", { "late.txt": "l" }, "late work", r1);
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await fileLink("late.txt");
});

test("a resolve answer from another repository replaces the branch view", async () => {
  const { fake } = sandbox();
  const app = renderApp(fake, "/s/game");
  await fileLink("one.txt");
  fake.recreate("game", NEW_ID);
  await app.go("/s/game"); // a new visit: /resolve answers with the new id
  await screen.findByText(CONFLICT);
  expect(screen.queryByRole("link", { name: "one.txt" })).toBeNull();
});

test("F052: an empty stale branch list proves nothing: a missing branch keeps its recovery actions and opens on 'Check again'", async () => {
  const fake = new FakeLoreHub();
  fake.addRepository("game"); // no branches yet
  fake.freezeBranchList("game"); // the shared list read stays empty throughout
  renderApp(fake, "/s/game?branch=late");
  await screen.findByText(/The server has no branch named "late"/);
  await waitFor(() => expect(fake.count(BRANCHES)).toBe(1)); // the empty list has arrived
  expect(screen.queryByText(/This repository has no branches/)).toBeNull();
  expect(screen.getByRole("link", { name: "Open the default branch" }).getAttribute("href")).toBe("/s/game");

  const r1 = fake.commit("game", "late", { "late.txt": "l" }, "late work"); // created with a revision
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect((await fileLink("late.txt")).getAttribute("href")).toBe(`/s/game/blob/${r1}?path=late.txt&branch=late`);
  expect(fake.count(RESOLVE)).toBe(2);
  expect(fake.count(BRANCHES), "the retry resolved the branch without the list").toBe(1);
  const select = await screen.findByRole("combobox") as HTMLSelectElement;
  expect([...select.options].map(o => o.value)).toEqual(["late"]); // still not listed; offered because it resolved
});
