// The owner's form for a build target (docs/builds.md, "Letting owners set up builds"): asking for
// the engine versions again, on a repository where nothing is built, keeps what was typed and chosen.
import { afterEach, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { BuildSetup, RepositoryBuilds } from "@lorehub/api-types";
import { FakeLoreHub } from "./fake-api.ts";
import { renderApp, unmountAll } from "./harness.tsx";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
afterEach(unmountAll);

test("refreshing the versions keeps the draft and the chosen version, whatever comes and goes meanwhile", async () => {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const setup: BuildSetup = { version: "v1", branch: "main", engine: "godot", engineVersions: [], automatic: false, timeoutMinutes: 60, addable: ["windows-x86_64", "web"], editable: [] };
  const answer: RepositoryBuilds = {
    repositoryId: fake.repos.get("game")!.id, downloads: false, canManage: true, setup, kept: { packagesPerTarget: 5, packageBytes: 1, logs: 1 }, targets: [], builds: [], next: null,
  };
  let down = false;
  const { fetch } = fake;
  Object.assign(fake, {
    fetch: (input: string) => !input.startsWith("/api/repos/s/game/builds?") ? fetch(input)
      : Promise.resolve(new Response(JSON.stringify(down ? { error: { code: "bad_request", message: "no" } } : answer), { status: down ? 400 : 200, headers: { "content-type": "application/json" } })),
  });
  renderApp(fake, "/s/game/builds");

  fireEvent.click(await screen.findByRole("button", { name: "Add a build target" }));
  const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
  const save = () => screen.getByRole("button", { name: "Add target" }) as HTMLButtonElement;
  fireEvent.change(field("Build for"), { target: { value: "web" } });
  fireEvent.change(field("Project directory"), { target: { value: "client/game" } });
  fireEvent.change(field("Export preset (optional)"), { target: { value: "Demo" } });
  expect(screen.queryByLabelText("Godot version")).toBeNull();
  expect(save().disabled).toBe(true);

  /** Refreshes and waits for what the form says then. The draft is as it was typed. */
  const refresh = async (says: string) => {
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh versions" })); });
    await waitFor(() => expect(screen.getByText(says)).toBeTruthy());
    expect([field("Build for").value, field("Project directory").value, field("Export preset (optional)").value]).toEqual(["web", "client/game", "Demo"]);
  };
  await refresh("None right now.");
  setup.engineVersions = ["4.4.1"];
  await refresh("Available now: 4.4.1.");
  expect([field("Godot version").value, save().disabled]).toEqual(["4.4.1", false]);

  // A newer one appears, and somebody else adds the first target.
  setup.engineVersions = ["4.8", "4.4.1"];
  setup.version = "v2";
  answer.targets = [{ target: { id: "1", name: "windows-x86_64", branch: "main", engine: "godot", engineVersion: "4.8", platform: "windows-x86_64", automatic: false }, lastSuccessful: null, newest: null }];
  await refresh("Available now: 4.8, 4.4.1.");
  expect(field("Godot version").value).toBe("4.4.1");

  down = true;
  await refresh("LoreHub could not be asked. Try again.");
  down = false;
  setup.engineVersions = ["4.8"];
  await refresh("Available now: 4.8.");
  expect([field("Godot version").value, screen.getByRole("option", { name: "4.4.1 (not available right now)" }) !== null, save().disabled]).toEqual(["4.4.1", true, true]);
  fireEvent.change(field("Godot version"), { target: { value: "4.8" } });
  expect(save().disabled).toBe(false);
});
