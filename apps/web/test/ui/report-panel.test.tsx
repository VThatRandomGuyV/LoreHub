// The semantic report on the revision page, in the rendered app (criteria 21 to 24 of
// docs/design/semantic-diff-integration.md): panel states, per-file summaries, events, visits
// and reloads, and repository identity.
import { afterEach, describe, expect, test } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ChangedPath, InvalidReason, ReportFile, RevisionDetail, RevisionReport } from "@lorehub/api-types";
import { changeOf, coded, diffed, event, gen, report } from "../report-data.ts";
import { FakeLoreHub, NEW_ID, OLD_ID } from "./fake-api.ts";
import { renderApp, settle, unmountAll } from "./harness.tsx";

/** The reload button's title names the report's full generation (the page shows no versions). */
const generationTitle = (generation: string) => new RegExp(`generation ${generation}$`);

const CONFLICT = "The repository changed while you were browsing";
const isReport = (url: URL) => url.pathname.endsWith("/report");
const isDetail = (url: URL) => /\/revisions\/[0-9a-f]{64}$/.test(url.pathname);

afterEach(unmountAll);

/** A repository with two revisions; the second one's details list what the report's files say (or `changes`). */
function sandbox(files: ReportFile[] = [], extra: Partial<RevisionReport> = {}, changes: ChangedPath[] = files.map(changeOf), detail: Partial<RevisionDetail> = {}) {
  const fake = new FakeLoreHub();
  fake.addRepository("game");
  const base = fake.commit("game", "main", { "a.txt": "1" }, "first");
  const rev = fake.commit("game", "main", { "a.txt": "2" }, "second");
  fake.setDetail("game", rev, { changes, ...detail });
  fake.setReport("game", rev, report(base, files, extra));
  return { fake, base, rev, page: `/s/game/revision/${rev}`, api: `/api/repos/s/game/revisions/${rev}/report` };
}

const panel = async () => (await screen.findByRole("heading", { name: "Semantic report" })).closest("section")!;
/** The row of a changed path: the list item with the link of that name. */
const row = (path: string) => screen.getByRole("link", { name: path }).closest("li")!;
const button = (within_: HTMLElement, name: RegExp | string) => within(within_).getByRole("button", { name });
/** Opens everything that short messages say only on request. */
const showDetails = (within_: HTMLElement) => { for (const b of within(within_).getAllByRole("button", { name: /^Show details/ })) fireEvent.click(b); };

describe("panel states (criterion 21)", () => {
  test("loading: only the panel waits; the changed paths are there", async () => {
    const { fake, page } = sandbox([diffed("a.uasset", { events: [event(1)] })]);
    const held = fake.hold(isReport);
    renderApp(fake, page);
    expect(within(await panel()).getByText("Looking for a semantic report…")).not.toBeNull();
    expect(row("a.uasset").textContent).not.toContain("change");
    expect(button(row("a.uasset"), /Show source text diff/)).not.toBeNull();
    held.release();
    await within(row("a.uasset")).findByText("1 change");
  });

  test("available: processor, time, generation, coverage, warnings, reload", async () => {
    const { fake, page } = sandbox(
      [diffed("a.uasset", { events: [event(1)] }), coded("b.txt", "no_handler"), coded("c.uasset", "file_limit"), coded("d.uasset", "size_limit")],
      { generation: gen(0xabc), warnings: ["merge revision", "<b>bold</b>"] },
    );
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText(/generated/);
    expect(p.textContent).toContain("1 change in 4 files");
    expect(p.textContent).toContain("processor v1 · generated " + new Date(1_700_000_000_000).toLocaleString());
    expect(within(p).getByTitle(generationTitle(gen(0xabc))).textContent).toBe("00000000");
    expect(p.textContent).toContain("1 compared · 1 not supported · 2 not compared because of limits");
    expect(p.textContent).toContain("2 files were not compared because of this report's limits (500 files, 64 MiB per file)");
    expect(within(p).getByText("Partial")).not.toBeNull();
    expect(p.textContent).toContain("A short list is not proof that nothing changed.");
    expect(p.textContent).toContain("merge revision");
    expect(within(p).getByText("<b>bold</b>")).not.toBeNull(); // literal, not bold
    expect(button(p, "Reload report")).not.toBeNull();
  });

  test("available and complete: no partial badge and no warning about coverage", async () => {
    const { fake, page } = sandbox([diffed("a.uasset"), coded("b.uasset", "added")]);
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText(/generated/);
    expect(p.textContent).not.toContain("Partial");
    expect(p.textContent).not.toContain("not proof");
  });

  test("status ok with unsupported files still says that not everything was compared", async () => {
    const { fake, page } = sandbox([diffed("a.uasset"), coded("b.txt", "no_handler")]);
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText(/not proof that nothing changed/);
    expect(within(p).queryByText("Partial")).toBeNull();
  });

  test("missing: the command, other processor versions, and 'Check again'", async () => {
    const { fake, page, rev, base } = sandbox([diffed("a.uasset", { events: [event(1)] })]);
    const current = report(base, [diffed("a.uasset", { events: [event(1)] })]);
    fake.setReport("game", rev, { otherProcessorVersions: ["3", "2"] });
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText("No semantic report for this revision");
    expect(p.textContent).toContain("Another version of LoreHub made a report, which can't be shown here.");
    showDetails(p);
    expect(p.textContent).toContain("Made by processor versions 3, 2.");
    const command = within(p).getByLabelText("Command that generates the report").textContent!;
    expect(command).toBe(`npm run lore -- report --url lore://<host>:<port>/game --repository-id ${OLD_ID} --revision ${rev} --store <reports directory>`);
    expect(p.textContent).toContain("Lore server “s”");
    expect(row("a.uasset")).not.toBeNull(); // usable without a report

    fireEvent.click(button(p, "Check again"));
    await within(p).findByText("Checked again: there is still no usable report.");
    fake.setReport("game", rev, current);
    fireEvent.click(button(p, "Check again"));
    await within(p).findByText("A report is now available.");
    await within(row("a.uasset")).findByText("1 change");
  });

  test("missing: an untrusted repository name never gets into the command", async () => {
    const fake = new FakeLoreHub();
    const name = "game; rm -rf x";
    fake.addRepository(name);
    const rev = fake.commit(name, "main", { a: "1" });
    renderApp(fake, `/s/${encodeURIComponent(name)}/revision/${rev}`);
    const p = await panel();
    await within(p).findByText("No semantic report for this revision");
    const command = within(p).getByLabelText("Command that generates the report").textContent!;
    expect(command).toContain("lore://<host>:<port>/<repository> ");
    expect(command).not.toContain("rm");
  });

  const INVALID: Record<InvalidReason, string> = {
    too_large: "The stored report is larger than LoreHub reads.",
    not_regular_file: "The stored report is not a regular file.",
    store_link: "The report store contains a link where a folder or file should be.",
    store_untrusted: "The report store's folders are not safe to read from.",
    changed_while_reading: "The report changed while it was being read. Checking again may help.",
    malformed_json: "The stored report is not valid JSON.",
    wrong_schema: "The stored report has a format this version of LoreHub does not read.",
    key_mismatch: "The stored report belongs to a different repository, revision or processor version.",
    baseline_mismatch: "The stored report names a baseline that does not fit its own revision.",
    status_not_storable: "The stored report has a status that can't be shown.",
    inconsistent_entries: "The stored report contradicts itself.",
    too_large_to_show: "The stored report lists too many files to show.",
    unreadable: "The stored report could not be read.",
  };
  test.each(Object.entries(INVALID))("invalid: %s", async (reason, words) => {
    const { fake, page, rev } = sandbox([diffed("a.uasset", { events: [event(1)] })]);
    fake.setReport("game", rev, { invalid: reason as InvalidReason });
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText("The semantic report can't be used");
    expect(p.textContent).toContain("The files below are listed without their semantic changes.");
    expect(p.textContent).not.toContain(words); // the exact reason only on request
    showDetails(within(p).getByRole("note"));
    expect(p.textContent).toContain(words);
    expect(button(p, "Check again")).not.toBeNull();
    expect(row("a.uasset").querySelector("[data-tone]")).toBeNull(); // paths without summaries
  });

  test("another baseline than the revision's: invalid, and nothing of the report is shown", async () => {
    const { fake, page, rev } = sandbox([diffed("a.uasset", { events: [event(1)] })]);
    fake.setReport("game", rev, report("9".repeat(64), [diffed("a.uasset", { events: [event(1)] })]));
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText("The semantic report can't be used");
    showDetails(within(p).getByRole("note"));
    expect(p.textContent).toContain("The report compared against a different revision.");
    expect(row("a.uasset").querySelector("[data-tone]")).toBeNull();
    expect(document.body.textContent).not.toContain("Variable added");
  });

  test("API error: the error view inside the panel, changed paths usable, and 'Try again'", async () => {
    const { fake, page, rev, base } = sandbox([diffed("a.uasset", { events: [event(1)] })]);
    fake.setReport("game", rev, { error: [504, "timeout"] });
    renderApp(fake, page);
    const p = await panel();
    const alert = await within(p).findByRole("alert");
    expect(alert.textContent).toContain("Lore took too long to answer");
    expect(row("a.uasset")).not.toBeNull();
    fake.setReport("game", rev, report(base, [diffed("a.uasset", { events: [event(1)] })]));
    fireEvent.click(button(p, "Try again"));
    await within(row("a.uasset")).findByText("1 change");
  });

  test("a lookup of the wrong shape is an error in the panel, not a crash", async () => {
    const { fake, page, rev, base } = sandbox([diffed("a.uasset")]);
    fake.setReport("game", rev, { ...report(base, [diffed("a.uasset")]), coverage: null } as unknown as RevisionReport);
    renderApp(fake, page);
    await within(await panel()).findByText("The API sent an unexpected response");
    expect(row("a.uasset")).not.toBeNull();
  });

  test("a cut response says so: in plain words above the files, with the reason on request", async () => {
    const { fake, page } = sandbox([diffed("a.uasset")], { limited: true });
    renderApp(fake, page);
    await screen.findByText("Some changes may be missing below.");
    expect(document.body.textContent).not.toContain("too long to send whole");
    fireEvent.click(screen.getByRole("button", { name: /^Show details\s*of what may be missing$/ }));
    expect(document.body.textContent).toContain("The report was too long to send whole, so some details are left out or shortened.");
  });

  test("a file that is only partly supported says so in plain words; the exact reasons are shown on request, and hidden again", async () => {
    const { fake, page } = sandbox([
      diffed("a.uasset", { status: "partial", events: [event(1)], warnings: ["before: A.N1: pins: x not decoded"], limitations: [{ code: "undecoded_properties", count: 1 }] }),
      coded("b.uasset", "handler_unsupported"),
    ]);
    renderApp(fake, page);
    await screen.findByText("1 file is only partly supported and 1 file is not supported, so some changes may be missing below.");
    const [partly, none] = [row("a.uasset"), row("b.uasset")];
    expect(within(partly).getByText("Partly supported")).not.toBeNull();
    expect(partly.textContent).toContain("Some changes in this file are not supported, so they may be missing here.");
    expect(within(none).getByText("Not supported")).not.toBeNull();
    for (const technical of ["not decoded", "could not be decoded", "uasset-diff", "format or type"]) expect(document.body.textContent).not.toContain(technical);
    showDetails(partly);
    for (const exact of ["Incomplete: some properties could not be decoded.", "pins: x not decoded", "Blueprint · read by uasset-diff"]) expect(partly.textContent).toContain(exact);
    showDetails(none);
    expect(none.textContent).toContain("LoreHub does not support this file's format or type.");
    for (const b of within(partly).getAllByRole("button", { name: /^Hide details/ })) fireEvent.click(b);
    expect(partly.textContent).not.toContain("not decoded");
  });
});

describe("per-file summaries (criterion 21)", () => {
  test("every outcome, next to its path", async () => {
    const files = [
      diffed("01.uasset", { events: [event(1), event(2)] }),
      diffed("02.uasset"),
      diffed("03.uasset", { identical: true }),
      diffed("04.uasset", { status: "partial", events: [event(3)], warnings: ["graph not decoded"] }),
      diffed("05.uasset", { status: "partial" }),
      coded("06.txt", "no_handler"),
      coded("07.uasset", "handler_unsupported"),
      coded("08.uasset", "file_limit"),
      coded("09.uasset", "size_limit"),
      coded("10.uasset", "size_unknown"),
      coded("11.uasset", "read_failed"),
      coded("12.uasset", "no_content"),
      coded("13.uasset", "handler_threw"),
      coded("14.uasset", "handler_error"),
      coded("15.uasset", "malformed_output"),
      coded("16.uasset", "added"),
      coded("17.uasset", "removed"),
      coded("18.uasset", "unchanged", { kind: "moved", previousPath: "old/18.uasset" }),
      coded("19.uasset", "unchanged", { kind: "copied", previousPath: "old/19.uasset" }),
      diffed("20.uasset", { identical: null }),
    ];
    const extra: ChangedPath = { path: "21.uasset", kind: "modified", contentChanged: true };
    const { fake, page, rev, base } = sandbox(files, {}, [...files.map(changeOf), extra]);
    renderApp(fake, page);
    await screen.findByText("Not in the report");
    const rows = new Map(files.map(f => [f.path, row(f.path)]));
    // Each row's words before its buttons, then what it says on request.
    expect(files.map(f => rows.get(f.path)!.textContent!.split("HistoryView file")[0])).toEqual([
      "01.uassetBlueprint·Modified2 changes",
      "02.uassetBlueprint·ModifiedNo semantic changes",
      "03.uassetBlueprint·ModifiedNo changes",
      "04.uassetBlueprint·Modified1 changePartly supported",
      "05.uassetBlueprint·ModifiedNot supported",
      "06.txtText·ModifiedNo semantic diff",
      "07.uassetMaterial·ModifiedNot supported",
      ...["08", "09", "10", "11", "12"].map(n => `${n}.uassetUnreal asset·ModifiedNot compared`),
      ...["13", "14", "15"].map(n => `${n}.uassetUnreal asset·ModifiedFailed`),
      "16.uassetUnreal asset·Added",
      "17.uassetUnreal asset·Removed",
      "old/18.uasset → 18.uassetUnreal asset·Moved·content unchanged",
      "old/19.uasset → 19.uassetUnreal asset·Copied·content unchanged",
      "20.uassetBlueprint·Modified0 changes listed",
    ]);
    expect(document.body.textContent).not.toContain("graph not decoded");
    showDetails(document.body);
    for (const [path, text] of [
      ["02.uasset", "The file's bytes differ, but only in data LoreHub does not compare."],
      ["04.uasset", "graph not decoded"],
      ["05.uasset", "Incomplete: the report does not say which parts were left out."],
      ["07.uasset", "LoreHub does not support this file's format or type."],
      ["08.uasset", "The revision has more changed files than this report's limit."],
      ["09.uasset", "The file is larger than this report's size limit."],
      ["10.uasset", "The file's size could not be determined, so it was not read."],
      ["11.uasset", "The content could not be read when the report was made."],
      ["12.uasset", "The content could not be read when the report was made."],
      ["13.uasset", "The file could not be read as a supported Unreal package."],
      ["14.uasset", "The file could not be read as a supported Unreal package."],
      ["15.uasset", "The stored result is malformed."],
      ["20.uasset", "The file was compared, and no change events were recorded."],
    ] as const) expect(rows.get(path)!.textContent).toContain(text);
    expect(row("21.uasset").textContent).toContain("Not in the report");
    // Added files open at the revision, removed ones at the base.
    expect(screen.getByRole("link", { name: "16.uasset" }).getAttribute("href")).toContain(`/blob/${rev}?`);
    expect(screen.getByRole("link", { name: "17.uasset" }).getAttribute("href")).toContain(`/blob/${base}?`);
  });

  test("report entries that match no changed path are listed in a warning and never merged", async () => {
    const files = [diffed("a.uasset", { events: [event(1)] }), diffed("ghost.uasset", { events: [event(2)] }), coded("c.uasset", "unchanged", { kind: "moved", previousPath: "x" })];
    const changes: ChangedPath[] = [changeOf(files[0]!), { path: "c.uasset", previousPath: "y", kind: "moved", contentChanged: false }, { path: "d.uasset", kind: "modified", contentChanged: true }];
    const { fake, page } = sandbox(files, {}, changes);
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByText(/doesn't fully match this revision/);
    expect(p.textContent).not.toContain("not among the changed paths"); // only on request
    showDetails(p);
    expect(p.textContent).toContain("2 report entries not among the changed paths (not used)");
    expect(p.textContent).toContain("2 changed paths not in the report");
    expect(screen.queryByText("ghost.uasset")).toBeNull(); // closed at first
    const entries = within(p).getByText(/2 report entries/).closest("details")!;
    act(() => { entries.open = true; });
    await within(entries).findByText("modified: ghost.uasset");
    expect(within(entries).getByText("moved: x → c.uasset")).not.toBeNull();
    expect(row("c.uasset").querySelector("[data-tone]")!.textContent).toBe("Not in the report");
    expect(document.body.textContent).not.toContain("V2");
  });

  test("an entry that contradicts the details is not shown, and says so", async () => {
    const files = [coded("a.uasset", "unchanged", { kind: "moved", previousPath: "x" })];
    const { fake, page } = sandbox(files, {}, [{ ...changeOf(files[0]!), contentChanged: true }]);
    renderApp(fake, page);
    const p = await panel();
    showDetails(p);
    expect(p.textContent).toContain("1 changed path the report contradicts (no summary shown)");
    const r = row("a.uasset");
    expect(r.querySelector("[data-tone]")!.textContent).toBe("Not shown");
    showDetails(r);
    expect(r.textContent).toContain("The report contradicts this revision's details for this file.");
  });

  test("a first revision without a base, and an empty report", async () => {
    const { fake, page } = sandbox();
    const fresh = new FakeLoreHub();
    fresh.addRepository("game");
    const first = fresh.commit("game", "main", { "a.txt": "1" });
    fresh.setReport("game", first, report(null, [coded("a.txt", "added")]));
    renderApp(fresh, `/s/game/revision/${first}`);
    await waitFor(() => expect(row("a.txt").querySelector("[data-tone]")!.textContent).toBe("Added"));
    unmountAll();
    renderApp(fake, page);
    await within(await panel()).findByText("0 files");
    expect(screen.getByText("This revision changed no paths.")).not.toBeNull();
  });
});

describe("events (criterion 24)", () => {
  const G1 = "1111111100000000aaaaaaaaaaaaaaaa";
  const G2 = "2222222200000000aaaaaaaaaaaaaaaa";
  const node = (n: number, id: string, name: string) => event(n, { kind: "node", graph: { id, name }, text: `Node added: V${n} (${name})` });
  const open = async (path: string) => {
    await screen.findByRole("link", { name: path });
    await waitFor(() => expect(row(path).querySelector(".text-\\[13px\\]")).not.toBeNull()); // the report has arrived
    return row(path);
  };

  test("the first ten changes are on the page; the rest after 'Show all'", async () => {
    const { fake, page } = sandbox([diffed("a.uasset", { events: Array.from({ length: 15 }, (_, i) => event(i)) })]);
    renderApp(fake, page);
    await screen.findByText("Variable added: V9");
    expect(screen.queryByText("Variable added: V10")).toBeNull();
    const r = row("a.uasset");
    const more = button(r, /Show all 15 changes/);
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(within(r).getAllByText(/Variable added/).length).toBe(15);
    const toggle = button(r, /Show fewer changes/);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)!.textContent).toContain("V14");
    fireEvent.click(toggle);
    expect(within(r).getAllByText(/Variable added/).length).toBe(10);
  });

  test("warnings come after the changes, grouped by message, with every note on request", async () => {
    const warnings = ["before: A.N1: pins: x not decoded", "before: A.N2: pins: x not decoded", "after: A.N1: pins: x not decoded", "a whole-file note"];
    const { fake, page } = sandbox([diffed("a.uasset", { status: "partial", events: [event(1)], warnings })]);
    renderApp(fake, page);
    const r = await open("a.uasset");
    expect(r.textContent).not.toContain("not decoded");
    showDetails(r);
    const text = r.textContent!;
    expect(text.indexOf("Variable added: V1")).toBeLessThan(text.indexOf("Some changes in this file are not supported"));
    expect(text).toContain("pins: x not decoded · 2 objects, before and after");
    expect(text).toContain("a whole-file note");
    for (const w of warnings) expect(text).toContain(w); // the full list stays reachable
  });

  test("two graphs with the same name are separate groups, told apart by a short id", async () => {
    const { fake, page } = sandbox([diffed("a.uasset", { events: [node(1, G1, "EventGraph"), node(2, G2, "EventGraph"), node(3, G1, "EventGraph"), event(4)] })]);
    renderApp(fake, page);
    const r = await open("a.uasset");
    const group = (name: string) => within(r).getByRole("region", { name });
    expect(within(group("Graph EventGraph (id 11111111)")).getAllByRole("listitem").map(li => li.textContent)).toEqual(["+added: Node added: V1 (EventGraph)", "+added: Node added: V3 (EventGraph)"]);
    expect(within(group("Graph EventGraph (id 22222222)")).getAllByRole("listitem").length).toBe(1);
    expect(group("Variables").textContent).toContain("V4");
  });

  test("markers are text, with a word for screen readers; unknown kinds and ops are kept", async () => {
    const ops = ["added", "removed", "renamed", "changed", "rewired", "exploded"];
    const { fake, page } = sandbox([diffed("a.uasset", { events: ops.map((op, i) => event(i, { op, kind: i === 5 ? "volcano" : "variable", text: `T${i}` })) })]);
    renderApp(fake, page);
    const r = await open("a.uasset");
    expect(within(r).getAllByRole("listitem").map(li => li.textContent)).toEqual(["+added: T0", "−removed: T1", "→renamed: T2", "~changed: T3", "→rewired: T4", "•exploded: T5"]);
    expect(within(r).getByRole("region", { name: "Other changes" }).textContent).toContain("T5");
  });

  test("ten of N at first, then all; what the page did not receive is said", async () => {
    const events = Array.from({ length: 350 }, (_, i) => event(i, i % 2 ? {} : { kind: "node", graph: { id: G1, name: "G" } }));
    const { fake, page } = sandbox([diffed("a.uasset", { events, eventCount: 5000, graphIds: [G1, G2] })], { limited: true });
    renderApp(fake, page);
    const r = await open("a.uasset");
    expect(r.textContent).toContain("5,000 changes");
    expect(r.textContent).toContain("350 of 5,000 changes are listed.");
    expect(r.textContent).not.toContain("The page received"); // the exact numbers only on request
    showDetails(r);
    expect(r.textContent).toContain("The page received 350 of 5000 events; the stored report has 5000.");
    expect(r.textContent).toContain("1 more graph has changes that are not shown here.");
    fireEvent.click(button(r, /Show all 5,000 changes|Show all 350 changes/));
    expect(within(r).getAllByText(/Variable added|Node added/).length).toBe(350);
  });

  test("no event was received: the count stays, and nothing reads as unchanged", async () => {
    const { fake, page } = sandbox([diffed("a.uasset", { events: [], eventCount: 40, graphIds: [G1], summary: ["a line"], assetClass: null })], { limited: true });
    renderApp(fake, page);
    const r = await open("a.uasset");
    expect(r.textContent).toContain("0 of 40 changes are listed.");
    showDetails(r);
    expect(r.textContent).toContain("The page received 0 of 40 events");
    expect(r.textContent).not.toMatch(/no (semantic )?changes/i);
  });

  test("invisible characters are made visible and HTML is shown literally, everywhere", async () => {
    const rlo = String.fromCharCode(0x202e);
    const zw = String.fromCharCode(0x200b);
    const html = "<img src=x onerror=alert(1)>";
    const bad = (s: string) => `${s}${rlo}${zw}${html}`;
    const path = `a${rlo}b.uasset`;
    const { fake, page } = sandbox([
      diffed(path, {
        assetClass: bad("class"), warnings: [bad("warning")],
        events: [event(1, { op: bad("op"), text: bad("text"), kind: "variable" }), event(2, { kind: "node", graph: { id: bad("id"), name: bad("graph") }, text: "x" })],
      }),
      coded("u.uasset", "handler_unsupported", { semantic: { ...coded("u", "handler_unsupported").semantic!, assetClass: bad("unsupported") } }),
      coded("m.uasset", "unchanged", { kind: "moved", previousPath: bad("old") }),
    ], { warnings: [bad("report warning")], processor: { version: bad("v"), handlers: [], generatedAt: 0, durationMs: 0 } });
    renderApp(fake, page);
    const shown = "a‹U+202E›b.uasset";
    const r = await open(shown);
    const visible = "‹U+202E›‹U+200B›" + html;
    showDetails(document.body);
    for (const s of ["class", "warning", "op", "text", "graph"]) expect(r.textContent).toContain(s + visible);
    expect((await panel()).textContent).toContain("report warning" + visible);
    expect(button(document.body, "Reload report").title).toContain("vv" + visible);
    expect(row("u.uasset").textContent).toContain("LoreHub does not support this file's format or type"); // #77: no text of the repository's
    expect(row("m.uasset").textContent).toContain("old" + visible);
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.textContent).not.toMatch(new RegExp(`[${rlo}${zw}]`));
    for (const el of document.querySelectorAll("[title],[aria-label]")) expect(`${el.getAttribute("title")}${el.getAttribute("aria-label")}`).not.toMatch(new RegExp(`[${rlo}${zw}]`));
  });

  test("a large report: 2,000 files, and only ten events of each on the page", async () => {
    const files = Array.from({ length: 2000 }, (_, i) => diffed(`Content/${String(i).padStart(4, "0")}.uasset`, { events: Array.from({ length: 20 }, (_, n) => event(n)) }));
    const { fake, page } = sandbox(files);
    renderApp(fake, page);
    await screen.findByText(/generated/, {}, { timeout: 15_000 });
    expect(screen.getByText("Changed paths (2000)")).not.toBeNull();
    expect(document.querySelectorAll("[data-tone=changes]").length).toBe(2000);
    expect(screen.getAllByText("Variable added: V9").length).toBe(2000);
    expect(screen.queryByText("Variable added: V10")).toBeNull();
  }, 30_000);
});

describe("visits and reloads (criterion 22)", () => {
  const FILES = [diffed("a.uasset", { events: [event(1)] })];

  test("fetched on every entry, back and forward included, and fixed within the visit", async () => {
    const { fake, page, api, rev, base } = sandbox(FILES);
    const app = renderApp(fake, page);
    const generation = async (n: number) => waitFor(() => expect(screen.getByTitle(generationTitle(gen(n)))).not.toBeNull());
    const publish = (n: number) => fake.setReport("game", rev, report(base, FILES, { generation: gen(n) }));
    await generation(1);

    publish(2);
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await settle();
    await generation(1);
    expect(fake.count(api)).toBe(1);

    await app.go(`/s/game/history/${rev}`);
    await app.go(-1); // back
    await generation(2);
    expect(fake.count(api)).toBe(2);
    publish(3);
    await app.go(page); // the same address, entered again
    await generation(3);
    publish(4);
    await app.go(`/s/game/revision/${base}`);
    await screen.findByText("No semantic report for this revision");
    publish(5);
    await app.go(-1);
    await generation(5);
    await app.go(1); // forward
    await screen.findByText("No semantic report for this revision");
    await app.go(-1);
    await generation(5);
    // The details are revision data: read once each.
    expect(fake.calls.filter(c => c === `/api/repos/s/game/revisions/${rev}`).length).toBe(1);
  });

  test("a slow lookup of one revision never shows up on another", async () => {
    const { fake, page, rev, base } = sandbox(FILES);
    const other = fake.commit("game", "main", { "a.txt": "3" }, "third");
    fake.setReport("game", other, report(rev, [coded("a.txt", "no_handler")], { generation: gen(7) }));
    const held = fake.hold(url => url.pathname.includes(rev) && isReport(url));
    const app = renderApp(fake, page);
    await screen.findByText("Looking for a semantic report…");
    await app.go(`/s/game/revision/${other}`);
    await waitFor(() => expect(screen.getByTitle(generationTitle(gen(7)))).not.toBeNull());
    held.release();
    await settle();
    expect(screen.getByTitle(generationTitle(gen(7)))).not.toBeNull();
    expect(screen.queryByTitle(generationTitle(gen(1)))).toBeNull();
    expect(document.body.textContent).not.toContain("Variable added");
    expect(base).not.toBe(other);
  });

  test("'Reload report' shows a replaced report under its new generation, and says what happened", async () => {
    const many = (from: number) => Array.from({ length: 12 }, (_, i) => event(from + i));
    const { fake, page, api, rev, base } = sandbox([diffed("a.uasset", { events: many(1) })]);
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByTitle(generationTitle(gen(1)));
    fireEvent.click(button(row("a.uasset"), /Show all 12 changes/));

    fireEvent.click(button(p, "Reload report"));
    await within(p).findByText("Reloaded: this is still the current report.");
    expect(button(row("a.uasset"), /Show fewer changes/)).not.toBeNull(); // the same report: what was open stays open

    const second = "f00dbabe" + gen(0).slice(8);
    fake.setReport("game", rev, report(base, [diffed("a.uasset", { events: many(20) })], { generation: second }));
    expect(p.textContent).not.toContain("f00dbabe"); // nothing polls
    fireEvent.click(button(p, "Reload report"));
    await within(p).findByText("This report was replaced: generation 00000000 → f00dbabe.");
    expect(within(p).getByTitle(generationTitle(second))).not.toBeNull();
    await within(row("a.uasset")).findByText("12 changes");
    expect(screen.queryByText("Variable added: V1")).toBeNull(); // nothing of the old one
    expect(button(row("a.uasset"), /Show all 12 changes/)).not.toBeNull(); // a replaced report starts closed
    expect(fake.count(api)).toBe(3);

    fake.setReport("game", rev, null);
    fireEvent.click(button(p, "Reload report"));
    await within(p).findByText("The report shown before can no longer be used.");
    expect(row("a.uasset").querySelector("[data-tone]")).toBeNull();
  });

  test("while a reload runs, the button does nothing more; a failed one says so and keeps what was loaded", async () => {
    const { fake, page, api, rev, base } = sandbox(FILES);
    renderApp(fake, page);
    const p = await panel();
    await within(p).findByTitle(generationTitle(gen(1)));
    const held = fake.hold(isReport);
    fake.setReport("game", rev, { error: [504, "timeout"] });
    fireEvent.click(button(p, "Reload report"));
    const loading = await within(p).findByRole("button", { name: "Loading…" });
    expect(loading.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(loading);
    expect(fake.count(api)).toBe(2);
    held.release();
    const alert = await within(p).findByRole("alert");
    expect(alert.textContent).toContain("was loaded earlier and may be out of date");
    expect(within(p).getByTitle(generationTitle(gen(1)))).not.toBeNull();
    fake.setReport("game", rev, report(base, FILES, { generation: gen(2) }));
    fireEvent.click(button(p, "Try again"));
    await within(p).findByTitle(generationTitle(gen(2)));
    expect(within(p).queryByRole("alert")).toBeNull();
  });

  // F032: what a reload says comes from the report as checked against this revision,
  // not from whether the API had a report at all.
  describe("reload messages follow the usable report, not the raw lookup (F032)", () => {
    const WRONG = "9".repeat(64);
    const status = (p: HTMLElement) => within(p).getByRole("status");
    /** Clicks the panel's button and waits for the lookup to come back and a message to appear. */
    async function reloadAndRead(fake: FakeLoreHub, api: string, p: HTMLElement, name: string) {
      const before = fake.count(api);
      fireEvent.click(button(p, name));
      await waitFor(() => expect(fake.count(api)).toBe(before + 1));
      await waitFor(() => expect(status(p).textContent).not.toBe(""));
      return status(p).textContent;
    }
    const UNUSABLE = "The semantic report can't be used";

    test("missing, then another baseline: still no usable report", async () => {
      const { fake, page, api, rev } = sandbox(FILES);
      fake.setReport("game", rev, null);
      renderApp(fake, page);
      const p = await panel();
      await within(p).findByRole("button", { name: "Check again" });
      fake.setReport("game", rev, report(WRONG, FILES));
      expect(await reloadAndRead(fake, api, p, "Check again")).toBe("Checked again: there is still no usable report.");
      expect(within(p).getByText(UNUSABLE)).not.toBeNull();
      expect(row("a.uasset").querySelector("[data-tone]")).toBeNull();
    });

    test("usable, then another baseline: the report shown before can't be used, whatever its generation", async () => {
      const { fake, page, api, rev } = sandbox(FILES);
      renderApp(fake, page);
      const p = await panel();
      await within(p).findByTitle(generationTitle(gen(1)));
      fake.setReport("game", rev, report(WRONG, FILES)); // same generation
      expect(await reloadAndRead(fake, api, p, "Reload report")).toBe("The report shown before can no longer be used.");
      expect(within(p).getByText(UNUSABLE)).not.toBeNull();
      expect(within(p).queryByTitle(generationTitle(gen(1)))).toBeNull();
      expect(row("a.uasset").querySelector("[data-tone]")).toBeNull();
    });

    test("usable, then another baseline under a new generation: never 'replaced'", async () => {
      const { fake, page, api, rev } = sandbox(FILES);
      renderApp(fake, page);
      const p = await panel();
      await within(p).findByTitle(generationTitle(gen(1)));
      fake.setReport("game", rev, report(WRONG, FILES, { generation: gen(2) }));
      expect(await reloadAndRead(fake, api, p, "Reload report")).toBe("The report shown before can no longer be used.");
    });

    test("another baseline, then usable: a report is now available", async () => {
      const { fake, page, api, rev, base } = sandbox(FILES);
      fake.setReport("game", rev, report(WRONG, FILES)); // the same generation as the usable one below
      renderApp(fake, page);
      const p = await panel();
      await within(p).findByText(UNUSABLE);
      fake.setReport("game", rev, report(base, FILES));
      expect(await reloadAndRead(fake, api, p, "Check again")).toBe("A report is now available.");
      expect(within(p).getByTitle(generationTitle(gen(1)))).not.toBeNull();
      await within(row("a.uasset")).findByText("1 change");
    });

    test("another baseline again and again: never 'current' or 'replaced'", async () => {
      const { fake, page, api, rev } = sandbox(FILES);
      fake.setReport("game", rev, report(WRONG, FILES));
      renderApp(fake, page);
      const p = await panel();
      await within(p).findByText(UNUSABLE);
      expect(await reloadAndRead(fake, api, p, "Check again")).toBe("Checked again: there is still no usable report."); // same generation
      fake.setReport("game", rev, report(WRONG, FILES, { generation: gen(2) }));
      expect(await reloadAndRead(fake, api, p, "Check again")).toBe("Checked again: there is still no usable report."); // a new one
      expect(within(p).getByText(UNUSABLE)).not.toBeNull();
      expect(row("a.uasset").querySelector("[data-tone]")).toBeNull();
    });
  });

  test("start-over drops the report with everything else", async () => {
    const { fake, page, api } = sandbox(FILES);
    const app = renderApp(fake, page);
    await screen.findByTitle(generationTitle(gen(1)));
    fake.recreate("game");
    fireEvent.click(screen.getByRole("button", { name: "Reload report" }));
    await screen.findByText(CONFLICT);
    expect(screen.queryByTitle(generationTitle(gen(1)))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start over with the current repository" }));
    await screen.findByText(NEW_ID);
    expect(app.services.queryClient.getQueryCache().findAll({ queryKey: ["repo", "s", "game", "live", "report"] }).length).toBe(0);
    const before = fake.count(api);
    await app.go(page);
    await screen.findByTitle(generationTitle(gen(1))); // the fake's report now belongs to the new repository
    expect(fake.count(api)).toBe(before + 1);
  });
});

describe("repository identity (criterion 23)", () => {
  const FILES = [diffed("a.uasset", { events: [event(1)] })];
  const nothingShown = () => {
    expect(screen.queryByRole("link", { name: "a.uasset" })).toBeNull();
    expect(screen.queryByText("Variable added: V1")).toBeNull();
    expect(screen.queryByTitle(generationTitle(gen(1)))).toBeNull();
    expect(screen.queryByRole("heading", { name: "Semantic report" })).toBeNull();
  };

  test("the lookup is the tab's first response, the details come from the old repository", async () => {
    const { fake, page } = sandbox(FILES);
    fake.recreateListed("game"); // fresh listings say NEW_ID; the name map still says OLD_ID
    const held = fake.hold(isDetail);
    const app = renderApp(fake, page);
    expect(app.services.identities.get("s", "game")).toBeUndefined();
    await waitFor(() => expect(app.services.identities.get("s", "game")).toBe(NEW_ID));
    held.release();
    await screen.findByText(CONFLICT);
    nothingShown();
  });

  test("the details are first, the lookup comes from the new repository", async () => {
    const { fake, page } = sandbox(FILES);
    fake.recreateListed("game");
    const held = fake.hold(isReport);
    const app = renderApp(fake, page);
    await screen.findByRole("link", { name: "a.uasset" });
    held.release();
    await screen.findByText(CONFLICT);
    nothingShown();
    // Every other view of the repository too, without asking.
    const calls = fake.calls.length;
    await app.go("/s/game");
    expect(screen.getByText(CONFLICT)).not.toBeNull();
    expect(fake.calls.length).toBe(calls);
  });

  test("the explicit comparison: details already cached, and no id recorded by any response", async () => {
    const { fake, page, rev } = sandbox(FILES);
    const app = renderApp(fake, "/");
    await screen.findByRole("link", { name: "game" });
    const detail = await app.services.api.revision("s", "game", rev);
    // Cached details of one repository, and a registry that knows of none: only comparing the two answers can tell.
    app.services.identities.forget("s", "game");
    app.services.queryClient.setQueryData(app.services.q.revision("s", "game", rev).queryKey, detail);
    fake.recreateListed("game");
    const seen: string[] = [];
    const watch = new MutationObserver(() => { seen.push(document.body.textContent!); });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    await app.go(page);
    await screen.findByText(CONFLICT);
    await settle();
    watch.disconnect();
    nothingShown();
    expect(seen.some(t => t.includes("Variable added"))).toBe(false); // not even for a moment
    expect(app.services.identities.conflict("s", "game")).toMatchObject({ expected: OLD_ID, actual: NEW_ID });
    await app.go(`/s/game/history/${rev}`);
    expect(screen.getByText(CONFLICT)).not.toBeNull();
  });

  test("a lookup sent before starting over, answered after it, is refused and asked again", async () => {
    const { fake, page, api } = sandbox(FILES);
    const app = renderApp(fake, page);
    await screen.findByTitle(generationTitle(gen(1)));
    const late = fake.hold(isReport, { atRequest: true }); // answered by the old repository, then delayed
    fireEvent.click(screen.getByRole("button", { name: "Reload report" }));
    await waitFor(() => expect(late.waiting).toBe(1));
    fake.recreate("game");
    // Only the epoch is advanced: the request is not cancelled, and its answer does arrive.
    act(() => app.services.identities.forget("s", "game"));
    late.release();
    await waitFor(() => expect(fake.count(api)).toBe(3));
    await settle();
    expect(app.services.identities.get("s", "game")).not.toBe(OLD_ID);
    expect(screen.queryByText("Reloaded: this is still the current report.")).toBeNull();
    await screen.findByText(CONFLICT); // the new answer against the old details on screen
    nothingShown();
  });
});
