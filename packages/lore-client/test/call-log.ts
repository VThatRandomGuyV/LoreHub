// Test helper: records native Lore call durations (T002), to say which call stalled when a
// live test times out, instead of raising the timeout.
import { observeLoreCalls, type LoreCallEvent } from "../src/sdk.ts";

export interface CallLog {
  /** Stops recording and restores the previous observer. */
  stop(): void;
  /** One line per call, in start order: its duration and code, or how long it has been running. */
  describe(): string;
}

export function recordLoreCalls(): CallLog {
  const calls = new Map<number, { operation: string; startedAt: number; durationMs?: number; code?: number }>();
  const previous = observeLoreCalls((e: LoreCallEvent) => {
    if (e.phase === "started") calls.set(e.id, { operation: e.operation, startedAt: performance.now() });
    else {
      const c = calls.get(e.id) ?? { operation: e.operation, startedAt: performance.now() - e.durationMs };
      calls.set(e.id, { ...c, durationMs: e.durationMs, code: e.code });
    }
  });
  return {
    stop: () => { observeLoreCalls(previous); },
    describe: () => [...calls.values()].map(c => c.durationMs === undefined
      ? `  ${c.operation}: still running after ${Math.round(performance.now() - c.startedAt)} ms`
      : `  ${c.operation}: ${Math.round(c.durationMs)} ms${c.code ? ` (failed, code ${c.code})` : ""}`).join("\n") || "  (none)",
  };
}
