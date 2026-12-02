// Branch freshness (F011, F017) in the rendered app: entering a branch view resolves the
// server's current head; an open view keeps its snapshot through focus and reconnect events
// (delivered to the client QueryClientProvider mounted) until "Check for newer revisions";
// back and forward resolve again; links stay pinned; the branch selector enters a new visit.
import { afterEach, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryObserver } from "@tanstack/react-query";
import { FakeLoreHub } from "./fake-api.ts";
import { renderApp, settle, unmountAll } from "./harness.tsx";

const BRANCHES = "/api/repos/s/game/branches";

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
  expect(fake.count(BRANCHES)).toBe(1);
  expect(screen.queryByRole("link", { name: "two.txt" })).toBeNull();
  expect(screen.getByRole("link", { name: "one.txt" })).not.toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Check for newer revisions" }));
  await fileLink("two.txt");
  expect(fake.count(BRANCHES)).toBe(2);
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
