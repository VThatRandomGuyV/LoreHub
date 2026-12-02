// Test helper: resource cleanup that always runs to the end (same as apps/api/test/cleanup.ts).

/**
 * Runs every step in order, each one even when an earlier step threw, then rethrows:
 * the error itself when one step failed, an AggregateError when several did. Use it in
 * `after` hooks, so a failed HTTP shutdown doesn't leave a LoreBrowser (and its data
 * directory lock) open or a temporary directory behind.
 */
export async function cleanupAll(...steps: Array<() => unknown>): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} cleanup steps failed`);
}

/**
 * A cleanup stack for one test: `defer(fn)` registers a step, and the steps run in reverse
 * order (last acquired, first released) through cleanupAll in a single `t.after`, whether
 * the test passed or an assertion failed. Register each resource as soon as it exists.
 */
export function cleanupStack(t: { after(fn: () => unknown): void }): (step: () => unknown) => void {
  const steps: Array<() => unknown> = [];
  t.after(() => cleanupAll(...steps.reverse()));
  return step => { steps.push(step); };
}
