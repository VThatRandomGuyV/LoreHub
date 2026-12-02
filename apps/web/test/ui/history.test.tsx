// Rapid history navigation (F017): pages are addressed by cursor; a slow page that arrives after
// the user moved on never replaces the page on screen, and each page shows exactly its own
// revisions. Page size is the API default of 30 (HISTORY_LIMIT).
import { afterEach, expect, test } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { FakeLoreHub } from "./fake-api.ts";
import { renderApp, settle, unmountAll } from "./harness.tsx";

afterEach(unmountAll);

/** The commit messages listed on screen, newest first (plain DOM queries: role queries over 30 items are slow in jsdom). */
const listed = () => [...document.querySelectorAll("main ol > li")].map(li => li.querySelector("a")!.textContent);
const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `commit ${from - i}`);
const hrefOf = (text: string) => screen.getByText(text).closest("a")!.getAttribute("href")!;
const cursorOf = (href: string) => new URL(href, "http://x").searchParams.get("cursor");

test("slow pages arriving after the user moved on never replace the page on screen; each page lists exactly its revisions", async () => {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  let head = "";
  for (let i = 1; i <= 65; i++) head = fake.commit("game", "main", { "f.txt": String(i) }, `commit ${i}`);
  const newest = `/s/game/history/${head}`;
  const app = renderApp(fake, newest);

  await screen.findByText("commit 65");
  expect(listed()).toEqual(range(65, 36));
  const page2 = hrefOf("Older →");

  // Older, then back to the newest page before page 2 arrives.
  const slow2 = fake.hold(url => url.searchParams.get("cursor") === cursorOf(page2));
  fireEvent.click(screen.getByText("Older →"));
  await waitFor(() => expect(slow2.waiting).toBe(1));
  expect(screen.getByRole("status").textContent).toContain("Loading history");
  await app.go(-1);
  await screen.findByText("commit 65");
  slow2.release();
  await settle();
  expect(app.location()).toBe(newest);
  expect(listed()).toEqual(range(65, 36));

  // Page 2, then page 3 and straight back to page 2 before page 3 arrives.
  await app.go(page2);
  await screen.findByText("commit 35");
  expect(listed()).toEqual(range(35, 6));
  const page3 = hrefOf("Older →");
  const slow3 = fake.hold(url => url.searchParams.get("cursor") === cursorOf(page3));
  fireEvent.click(screen.getByText("Older →"));
  await waitFor(() => expect(slow3.waiting).toBe(1));
  await app.go(-1);
  await screen.findByText("commit 35");
  slow3.release();
  await settle();
  expect(app.location()).toBe(page2);
  expect(listed()).toEqual(range(35, 6));

  // Forward to page 3: its own five revisions, and the way back to the newest page.
  await app.go(1);
  await screen.findByText("commit 5");
  expect(listed()).toEqual(range(5, 1));
  expect(screen.queryByText("Older →")).toBeNull();
  expect(hrefOf("← Newest")).toBe(newest);
});
