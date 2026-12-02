// The native call wrapper reports each call's duration to an observer (T002 diagnostics),
// without changing its outcome. Fake calls only: no Lore server, no native work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import { call, LoreCallError, observeLoreCalls, type LoreCallEvent } from "../src/sdk.ts";

const complete = (status: number) => ({ tag: LoreEventTag.COMPLETE, data: { status, error: status ? { message: "nope" } : undefined } }) as unknown as LoreEvent;
const fluent = (events: () => Promise<LoreEvent[]>) => () => ({ collectAsync: events });

function observe(t: { after(fn: () => void): void }) {
  const events: LoreCallEvent[] = [];
  const previous = observeLoreCalls(e => { events.push(e); });
  t.after(() => { observeLoreCalls(previous); });
  return events;
}

test("a call reports started, then finished with its duration and code 0", async t => {
  const events = observe(t);
  await call("branch list", fluent(async () => { await new Promise(r => setTimeout(r, 20)); return [complete(0)]; }));
  assert.equal(events.length, 2);
  const [started, finished] = events;
  assert.deepEqual([started.phase, started.operation, finished.phase, finished.operation, started.id === finished.id],
    ["started", "branch list", "finished", "branch list", true]);
  assert.ok(finished.phase === "finished" && finished.code === 0 && finished.durationMs >= 15, JSON.stringify(finished));
});

test("a failed call reports its Lore code; a call without a completion event reports -1", async t => {
  const events = observe(t);
  await assert.rejects(call("revision info", fluent(async () => [complete(79)])), (e: unknown) => e instanceof LoreCallError && e.code === 79);
  await assert.rejects(call("revision info", fluent(async () => [])), (e: unknown) => e instanceof LoreCallError && e.code === -1);
  await assert.rejects(call("revision info", fluent(async () => { throw new Error("native failure"); })), LoreCallError);
  assert.deepEqual(events.filter(e => e.phase === "finished").map(e => e.phase === "finished" && e.code), [79, -1, -1]);
});

test("a call stopped by its guard never starts and reports nothing", async t => {
  const events = observe(t);
  let ran = false;
  await assert.rejects(call("tree load", () => { ran = true; return { collectAsync: async () => [complete(0)] }; }, () => { throw new Error("timed out"); }), /timed out/);
  assert.deepEqual([ran, events], [false, []]);
});

test("an observer that throws changes nothing; observeLoreCalls returns the previous observer", async () => {
  const mine = () => { throw new Error("observer bug"); };
  const previous = observeLoreCalls(mine);
  try {
    const events = await call("repository info", fluent(async () => [complete(0)]));
    assert.equal(events.length, 1);
    await assert.rejects(call("repository info", fluent(async () => [complete(89)])), (e: unknown) => e instanceof LoreCallError && e.code === 89);
  } finally {
    assert.equal(observeLoreCalls(previous), mine);
  }
});
