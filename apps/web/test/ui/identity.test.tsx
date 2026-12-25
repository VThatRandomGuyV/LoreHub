// Repository identity (F012, F016, F017) in the rendered app: a changed repository id seen by
// any request replaces every view of that repository, cached ones included, and the server's
// repository list; both start-over actions recover with the current repository.
import { afterEach, expect, test } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { FakeLoreHub, NEW_ID, OLD_ID } from "./fake-api.ts";
import { renderApp, settle, unmountAll } from "./harness.tsx";

const CONFLICT = "The repository changed while you were browsing";

afterEach(unmountAll);

function sandbox() {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const r1 = fake.commit("game", "main", { "one.txt": "1", "Docs/guide.txt": "g" }, "first");
  return { fake, r1 };
}

/** Opens a pinned folder, recreates the repository, and enters the view again: its branch selector sees the new id. */
async function conflictInPinnedView() {
  const { fake, r1 } = sandbox();
  const app = renderApp(fake, `/s/game/tree/${r1}`);
  await screen.findByRole("link", { name: "one.txt" });
  await screen.findByRole("combobox"); // the auxiliary branch list arrived with the first id
  fake.recreate("game");
  await app.go(`/s/game/tree/${r1}`); // a new visit: the branch list is fetched again; the listing comes from the cache
  await screen.findByText(CONFLICT);
  return { fake, r1, app };
}

test("a changed id seen only by the pinned view's branch selector replaces the view, although its listing is cached", async () => {
  const { fake, r1, app } = await conflictInPinnedView();
  expect(fake.count(`/api/repos/s/game/tree/${r1}`)).toBe(1); // the listing was never asked again
  expect(screen.queryByRole("link", { name: "one.txt" })).toBeNull();
  expect(document.body.textContent).toContain("may have been deleted and made again under the same name");
  fireEvent.click(screen.getByRole("button", { name: /^Show details/ })); // the ids only on request
  expect(screen.getByText(/now has Lore repository id/).textContent).toContain(NEW_ID.slice(0, 12));

  // Every other page of the repository shows the conflict instead of its content, without asking the API.
  await app.go(`/s/game/history/${r1}`);
  expect(screen.getByText(CONFLICT)).not.toBeNull();
  await app.go(`/s/game/tree/${r1}?path=Docs`);
  expect(screen.getByText(CONFLICT)).not.toBeNull();
  expect(fake.count("/api/repos/s/game/history")).toBe(0);
  expect(fake.count("/api/repos/s/game/tree", "path=Docs")).toBe(0);

  // The server's repository list too.
  await app.go("/");
  await screen.findByText(CONFLICT);
  expect(screen.queryByRole("link", { name: "game" })).toBeNull();
});

test("'Start over with the current repository' forgets the old id, drops cached data and shows the current repository", async () => {
  const { fake, r1, app } = await conflictInPinnedView();
  const treeReads = fake.count(`/api/repos/s/game/tree/${r1}`);

  fireEvent.click(screen.getByRole("button", { name: "Start over with the current repository" }));
  await screen.findByText(NEW_ID); // the repository header of the branch view
  expect(app.location()).toBe("/s/game");
  expect(screen.queryByText(CONFLICT)).toBeNull();
  expect(app.services.identities.get("s", "game")).toBe(NEW_ID);
  await screen.findByRole("link", { name: "one.txt" });
  // Read again: the cached listing was dropped. (Possibly twice: React Router applies the
  // navigation in a transition, after the synchronous identity update has re-rendered the old
  // pinned route once; that route's requests are cancelled when it unmounts.)
  expect(fake.count(`/api/repos/s/game/tree/${r1}`)).toBeGreaterThan(treeReads);
  expect(screen.getByText(NEW_ID)).not.toBeNull();
});

test("'Back to the repository list' starts over with the whole server and lists the current repository", async () => {
  const { app } = await conflictInPinnedView();

  fireEvent.click(screen.getByRole("button", { name: "Back to the repository list" }));
  await waitFor(() => expect(app.location()).toBe("/"));
  await screen.findByText(NEW_ID); // the list shows each repository's id
  expect(screen.queryByText(CONFLICT)).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "game" }));
  await screen.findByRole("link", { name: "one.txt" });
  expect(screen.queryByText(CONFLICT)).toBeNull();
});

test("a changed id seen by the repository list replaces it; recovering from the list fetches it once more", async () => {
  const { fake } = sandbox();
  renderApp(fake, "/");
  await screen.findByText(OLD_ID);
  fake.recreate("game");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByText(CONFLICT);
  expect(screen.queryByText(OLD_ID)).toBeNull();

  const lists = fake.count("/api/servers/s/repositories");
  fireEvent.click(screen.getByRole("button", { name: "Back to the repository list" }));
  await screen.findByText(NEW_ID);
  await settle();
  expect(fake.count("/api/servers/s/repositories")).toBe(lists + 1);
});

test("F016: an empty repository list answered before starting over is discarded and asked again", async () => {
  const fake = new FakeLoreHub();
  const app = renderApp(fake, "/");
  await screen.findByText("This server has no repositories.");

  // The list is answered (empty) but delayed in transit; meanwhile a repository is created and
  // the user starts over. Only the epoch can tell that the empty answer is out of date: it names
  // no repository whose identity could be checked. Not cancelled, to exercise that check alone.
  const late = fake.hold(url => url.pathname === "/api/servers/s/repositories", { atRequest: true });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(late.waiting).toBe(1));
  fake.addRepository("game", NEW_ID);
  fake.commit("game", "main", { "one.txt": "1" });
  app.services.identities.forgetServer("s");
  late.release();

  await screen.findByText(NEW_ID); // the superseded answer was refused and the list asked again once
  expect(fake.count("/api/servers/s/repositories")).toBe(3);
});
