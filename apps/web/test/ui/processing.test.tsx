// Stage 5: the report's job on the revision page (docs/design/report-processing-pipeline.md,
// section 16; A38.2 to A38.5). The fake API holds the job; a manual clock drives the polling.
import { afterEach, describe, expect, test } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { JobCode, ReportProcessing } from "@lorehub/api-types";
import { formatTime } from "../../src/lib/format.ts";
import { JOB_CODE_WORDING } from "../../src/lib/processing.ts";
import { diffed, event, gen, report } from "../report-data.ts";
import { FakeLoreHub, NEW_ID } from "./fake-api.ts";
import { ManualClock, renderApp, settle, unmountAll } from "./harness.tsx";

afterEach(unmountAll);

const CONFLICT = "The repository changed while you were browsing";
const G2 = "2222222200000000aaaaaaaaaaaaaaaa";
const FILES = [diffed("a.txt", { events: [event(1)] })];

const job = (state: ReportProcessing["state"], over: Partial<ReportProcessing> = {}): ReportProcessing => ({
  state, replacing: false, cancelRequested: false, claims: state === "queued" ? 0 : 1, failures: 0, maxAttempts: 3, retryAt: null, code: null, progress: null, ...over,
});

/** A repository whose second revision changed a.txt; with a report of it unless `withReport` is false. */
function sandbox(processing: ReportProcessing | null, withReport = false) {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const base = fake.commit("game", "main", { "a.txt": "one\n" }, "first");
  const rev = fake.commit("game", "main", { "a.txt": "two\n" }, "second");
  if (withReport) fake.setReport("game", rev, report(base, FILES));
  fake.setProcessing("game", rev, processing);
  const clock = new ManualClock();
  const at = `/api/repos/s/game/revisions/${rev}`;
  return {
    fake, base, rev, clock, page: `/s/game/revision/${rev}`,
    statusCalls: () => fake.count(`${at}/processing`),
    lookups: () => fake.count(`${at}/report`),
    set: (p: ReportProcessing | null) => fake.setProcessing("game", rev, p),
    publish: (generation: string) => fake.setReport("game", rev, report(base, FILES, { generation })),
  };
}

const panel = async () => (await screen.findByRole("heading", { name: "Semantic report" })).closest("section")!;
const row = (path: string) => screen.getByRole("link", { name: path }).closest("li")!;
const note = (p: HTMLElement) => within(p).getAllByRole("note")[0]!;

describe("the lifecycle (A38.2, A38.3)", () => {
  test("queued → running (cloning, counts) → publishing → succeeded: polled every 3 s through publishing, then exactly one lookup", async () => {
    const s = sandbox(job("queued"));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("A report is being made");
    expect(p.textContent).toContain("Waiting for a runner.");
    expect(within(p).queryByText("How to generate one")).toBeNull(); // a job is making it
    expect([s.statusCalls(), s.lookups(), s.clock.pending]).toEqual([0, 1, [3000]]);

    s.set(job("running", { progress: { phase: "cloning" } }));
    await s.clock.advance(3000);
    await within(p).findByText("Opening the revision on the Lore server…");
    expect(p.textContent).toContain("Being generated.");
    expect(p.querySelector("progress")).toBeNull(); // no count yet: nothing is made up

    s.set(job("running", { progress: { phase: "comparing", filesDone: 2, filesTotal: 5 } }));
    await s.clock.advance(3000);
    await within(p).findByText("2 of 5 changed files processed");
    const bar = within(p).getByRole("progressbar", { name: "Changed files processed" }) as HTMLProgressElement;
    expect([bar.value, bar.max]).toEqual([2, 5]);

    s.set(job("publishing"));
    await s.clock.advance(3000);
    await within(p).findByText("Being published.");
    expect(s.clock.pending).toEqual([3000]); // still polling while publishing

    s.publish(G2);
    s.set(job("succeeded"));
    await s.clock.advance(3000);
    await within(p).findByText("A report is now available.");
    expect(within(p).getByTitle(`Generation ${G2}`)).not.toBeNull();
    expect(within(row("a.txt")).getByText("1 change")).not.toBeNull();
    expect([s.statusCalls(), s.lookups(), s.clock.pending]).toEqual([4, 2, []]);
    await s.clock.advance(10 * 60_000);
    expect([s.statusCalls(), s.lookups()]).toEqual([4, 2]);
    expect(within(p).queryByRole("note")).toBeNull();
  });

  for (const [state, title, reason] of [
    ["failed", "Generating a report failed", "The repository was not found on the Lore server."],
    ["cancelled", "Generating a report was cancelled", "An operator cancelled it."],
  ] as const) {
    test(`a first generation that ends ${state}: one lookup, the 'no report' view with the reason, the instructions back`, async () => {
      const s = sandbox(job("running"));
      renderApp(s.fake, s.page, { clock: s.clock });
      const p = await panel();
      await within(p).findByText("A report is being made");
      s.set(job(state, state === "failed" ? { code: "repository_not_found", failures: 1 } : {}));
      await s.clock.advance(3000);
      await within(p).findByText(title);
      expect(note(p).textContent).toContain(reason);
      expect(p.textContent).toContain("No semantic report for this revision");
      expect(within(p).getByText("How to generate one")).not.toBeNull();
      expect([s.statusCalls(), s.lookups(), s.clock.pending]).toEqual([1, 2, []]);
    });
  }

  test("a job that ended before the page was opened is shown, and nothing is polled", async () => {
    const s = sandbox(job("failed", { code: "lore_unavailable", failures: 3 }));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("Generating a report failed");
    expect(note(p).textContent).toContain("The Lore server could not be reached.");
    await s.clock.advance(60_000);
    expect([s.statusCalls(), s.lookups()]).toEqual([0, 1]);
  });

  test("no job (or an API that doesn't process reports): no status request ever", async () => {
    const s = sandbox(null, true);
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByTitle(`Generation ${gen(1)}`);
    expect(within(p).queryByRole("note")).toBeNull();
    await s.clock.advance(60_000);
    expect([s.statusCalls(), s.clock.pending]).toEqual([0, []]);
  });

  test("a retry: the attempt, the reason by code and the time it waits for; cancelling; no free text", async () => {
    const retryAt = 1_800_000_090_000;
    const s = sandbox(job("queued", { failures: 1, claims: 1, code: "lore_unavailable", retryAt }));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText(`Waiting to try again (attempt 2 of 3): the Lore server could not be reached. Not before ${formatTime(retryAt)}.`);
    s.set(job("running", { failures: 1, claims: 2, cancelRequested: true }));
    await s.clock.advance(3000);
    await within(p).findByText("Being cancelled.");
  });
});

describe("replacement (design 16.2, A38.4, A38.5)", () => {
  test("active: the earlier report stays current and usable, text diffs open; then 'replaced'", async () => {
    const s = sandbox(job("running", { replacing: true, progress: { phase: "comparing", filesDone: 0, filesTotal: 1 } }), true);
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("A new report is being made");
    expect(note(p).textContent).toContain("The report below stays the current one until the new one is published.");
    expect(note(p).textContent).toContain("0 of 1 changed file processed");
    expect(within(p).getByTitle(`Generation ${gen(1)}`)).not.toBeNull();
    const r = row("a.txt");
    expect(within(r).getByText("1 change")).not.toBeNull();
    fireEvent.click(within(r).getByRole("button", { name: /Show text diff/ }));
    await waitFor(() => expect(r.textContent).not.toContain("Reading both versions"));
    expect(within(r).getByRole("button", { name: /Hide text diff/ })).not.toBeNull();

    s.set(job("publishing", { replacing: true }));
    await s.clock.advance(3000);
    await within(p).findByText("Being published.");
    expect(within(p).getByTitle(`Generation ${gen(1)}`)).not.toBeNull();

    s.publish(G2);
    s.set(job("succeeded", { replacing: true }));
    await s.clock.advance(3000);
    await within(p).findByText(`This report was replaced: generation 00000000 → 22222222.`);
    expect(within(p).getByTitle(`Generation ${G2}`)).not.toBeNull();
    expect(within(p).queryByRole("note")).toBeNull();
    expect([s.lookups(), s.clock.pending]).toEqual([2, []]);
  });

  for (const [state, title, line] of [
    ["failed", "Replacement failed", "The report was larger than allowed. This is the earlier report."],
    ["cancelled", "Replacement cancelled", "An operator cancelled it. This is the earlier report."],
  ] as const) {
    test(`${state}: the earlier report stays, with '${title}'`, async () => {
      const s = sandbox(job("running", { replacing: true }), true);
      renderApp(s.fake, s.page, { clock: s.clock });
      const p = await panel();
      await within(p).findByText("A new report is being made");
      s.set(job(state, { replacing: true, ...(state === "failed" && { code: "report_too_large", failures: 1 }) }));
      await s.clock.advance(3000);
      await within(p).findByText(title);
      expect(note(p).textContent).toContain(line);
      expect(within(p).getByTitle(`Generation ${gen(1)}`)).not.toBeNull();
      expect(within(row("a.txt")).getByText("1 change")).not.toBeNull();
      expect(p.textContent).not.toContain("was replaced");
      expect([s.lookups(), s.clock.pending]).toEqual([2, []]);
    });
  }

  test("a first generation's failure says nothing beside a report that appeared some other way", async () => {
    const s = sandbox(job("failed", { code: "lore_error", failures: 3 }), true);
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByTitle(`Generation ${gen(1)}`);
    expect(within(p).queryByRole("note")).toBeNull();
  });

  test("an unusable earlier report with a replacement active: the invalid view with the state, without the --replace advice", async () => {
    const s = sandbox(job("queued", { replacing: true }));
    s.fake.setReport("game", s.rev, { invalid: "malformed_json" });
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("The semantic report can't be used");
    expect(p.textContent).toContain("A new report is being made");
    expect(p.textContent).toContain("Waiting for a runner.");
    expect(p.textContent).not.toContain("--replace");
    s.set(job("failed", { replacing: true, code: "store_conflict", failures: 1 }));
    await s.clock.advance(3000);
    await within(p).findByText("Generating a report failed");
    expect(p.textContent).toContain("An unusable report was in the way and was left alone for an operator.");
    expect(p.textContent).toContain("--replace");
  });

  test("the earlier report deleted by hand during a replacement: the 'no report' view with the state", async () => {
    const s = sandbox(job("running", { replacing: true }));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("No semantic report for this revision");
    expect(p.textContent).toContain("A report is being made");
    expect(within(p).queryByText("How to generate one")).toBeNull();
  });
});

describe("visits, races and identity (A38.2)", () => {
  test("leaving the page stops the polling; coming back asks afresh", async () => {
    const s = sandbox(job("queued"));
    const app = renderApp(s.fake, s.page, { clock: s.clock });
    await within(await panel()).findByText("A report is being made");
    await s.clock.advance(3000);
    expect(s.statusCalls()).toBe(1);
    await app.go(`/s/game/history/${s.rev}`);
    await screen.findByRole("navigation", { name: "History pages" });
    expect(s.clock.pending).toEqual([]);
    await s.clock.advance(60_000);
    expect(s.statusCalls()).toBe(1);
    s.set(job("running", { progress: { phase: "cloning" } }));
    await app.go(-1);
    const p = await panel();
    await within(p).findByText("Opening the revision on the Lore server…"); // from the new visit's lookup
    expect(s.lookups()).toBe(2);
  });

  test("an answer that arrives after the page was left is dropped, and starts no lookup", async () => {
    const s = sandbox(job("running"));
    const app = renderApp(s.fake, s.page, { clock: s.clock });
    await within(await panel()).findByText("A report is being made");
    const held = s.fake.hold(url => url.pathname.endsWith("/processing"));
    await s.clock.advance(3000);
    expect(held.waiting).toBe(1);
    await app.go(`/s/game/revision/${s.base}`);
    const p = await panel();
    await within(p).findByText("No semantic report for this revision");
    s.publish(G2);
    s.set(job("succeeded"));
    held.release();
    await settle();
    expect(s.lookups()).toBe(1); // the earlier page's terminal answer was not acted on
    expect(p.textContent).not.toContain("A report");
    expect(s.clock.pending).toEqual([]);
  });

  test("a status answer older than the latest lookup never overwrites it", async () => {
    const s = sandbox(job("running", { progress: { phase: "cloning" } }));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("Opening the revision on the Lore server…");
    const held = s.fake.hold(url => url.pathname.endsWith("/processing"), { atRequest: true });
    await s.clock.advance(3000); // asked while still cloning; the answer is delayed
    s.set(job("running", { progress: { phase: "comparing", filesDone: 3, filesTotal: 5 } }));
    fireEvent.click(within(p).getByRole("button", { name: "Check again" }));
    await within(p).findByText("3 of 5 changed files processed");
    held.release();
    await settle();
    expect(p.textContent).toContain("3 of 5 changed files processed");
    expect(p.textContent).not.toContain("Opening the revision");
    expect(s.clock.pending).toEqual([3000]); // one poller, from the new lookup
  });

  test("the repository recreated under its name while polling: the job's end leads to one lookup, which shows the conflict; polling stops", async () => {
    const s = sandbox(job("running"));
    renderApp(s.fake, s.page, { clock: s.clock });
    await within(await panel()).findByText("A report is being made");
    s.fake.recreate("game", NEW_ID);
    s.set(job("failed", { code: "identity_mismatch", failures: 1 })); // the new repository's; the old id now has no job
    await s.clock.advance(3000);
    await screen.findByText(CONFLICT);
    expect([s.statusCalls(), s.lookups(), s.clock.pending]).toEqual([1, 2, []]);
    await s.clock.advance(60_000);
    expect(s.statusCalls()).toBe(1);
  });
});

describe("bounds and failures (A38.2)", () => {
  test("after 30 minutes the page stops asking and says so; 'Check again' starts afresh", { timeout: 60_000 }, async () => {
    const s = sandbox(job("queued"));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("A report is being made");
    await s.clock.advance(30 * 60_000 + 3000);
    await within(p).findByText("Still not finished after 30 minutes, so this page has stopped checking.");
    expect(s.statusCalls()).toBe(599); // every 3 s; the 600th tick is past the bound and asks nothing
    expect(s.clock.pending).toEqual([]);
    s.set(job("running"));
    fireEvent.click(within(note(p)).getByRole("button", { name: "Check again" }));
    await within(p).findByText("Being generated.");
    expect(p.textContent).not.toContain("30 minutes");
    expect(s.clock.pending).toEqual([3000]);
  });

  test("failures back off 3 → 6 → 12 → 30 s, stop after 2 minutes and say so; a success in between resumes; 'Check again' recovers", async () => {
    const s = sandbox(job("running"));
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText("A report is being made");

    s.fake.setProcessing("game", s.rev, { error: [503, "busy"] });
    await s.clock.advance(3000);
    await within(p).findByText("The status could not be checked just now. Trying again…");
    expect(s.clock.pending).toEqual([3000]);
    s.fake.setProcessing("game", s.rev, job("running"));
    await s.clock.advance(3000);
    await waitFor(() => expect(p.textContent).not.toContain("could not be checked"));
    expect(s.clock.pending).toEqual([3000]);

    s.fake.setProcessing("game", s.rev, { error: [500, "internal_error"] });
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      waits.push(s.clock.pending[0]!);
      await s.clock.advance(s.clock.pending[0]!);
    }
    // 1 at 0 s; then 3, 6, 12, 30, 30, 30: the 8th failure is 141 s after the first.
    expect(waits).toEqual([3000, 3000, 6000, 12_000, 30_000, 30_000, 30_000]);
    expect(s.clock.pending).toEqual([30_000]);
    await s.clock.advance(30_000);
    await within(p).findByText("The status can't be checked at the moment, so this page has stopped checking.");
    expect(s.clock.pending).toEqual([]);
    expect(p.textContent).not.toContain("Trying again");
    expect(p.textContent).toContain("A report is being made"); // the last state known

    s.fake.setProcessing("game", s.rev, job("running", { progress: { phase: "cloning" } }));
    fireEvent.click(within(note(p)).getByRole("button", { name: "Check again" }));
    await within(p).findByText("Opening the revision on the Lore server…");
    expect(s.clock.pending).toEqual([3000]);
  });

  test("a malformed job state is an error, not a guess", async () => {
    const s = sandbox({ ...job("queued"), progress: { phase: "cloning" } });
    renderApp(s.fake, s.page, { clock: s.clock });
    const p = await panel();
    await within(p).findByText(/progress outside a running attempt/);
    expect(s.clock.pending).toEqual([]);
  });

  test("every code has words, and the page shows them, never anything the API could send as text", async () => {
    for (const code of Object.keys(JOB_CODE_WORDING) as JobCode[]) {
      const s = sandbox(job("failed", { code, failures: 1 }));
      renderApp(s.fake, s.page, { clock: s.clock });
      const p = await panel();
      await within(p).findByText("Generating a report failed");
      const words = JOB_CODE_WORDING[code];
      expect(note(p).textContent).toContain(words.charAt(0).toUpperCase() + words.slice(1));
      expect(note(p).textContent).not.toContain(code);
      unmountAll();
    }
  });
});
