// The test cleanup helper itself: every step runs, failures are rethrown afterwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanupAll, cleanupStack } from "./cleanup.ts";

test("cleanupAll runs every step even when earlier ones throw, then rethrows", async () => {
  const ran: string[] = [];
  const boom = new Error("HTTP shutdown failed");
  await assert.rejects(cleanupAll(
    () => { ran.push("close server"); throw boom; },
    async () => { ran.push("close browser"); },
    () => { ran.push("remove directory"); },
  ), e => e === boom);
  assert.deepEqual(ran, ["close server", "close browser", "remove directory"]);

  await assert.rejects(cleanupAll(() => { throw new Error("a"); }, async () => { throw new Error("b"); }),
    (e: unknown) => e instanceof AggregateError && e.errors.map((x: Error) => x.message).join() === "a,b");
  await cleanupAll();
});

test("cleanupStack releases in reverse order of acquisition, through one after hook", async () => {
  let hook: (() => unknown) | undefined;
  const defer = cleanupStack({ after: fn => { hook = fn; } });
  const ran: number[] = [];
  defer(() => { ran.push(1); });
  defer(() => { ran.push(2); throw new Error("x"); });
  defer(() => { ran.push(3); });
  await assert.rejects(Promise.resolve(hook!()), /x/);
  assert.deepEqual(ran, [3, 2, 1]);
});
