/**
 * Job states and their classification (section 6.1, F038).
 *
 * `ACTIVE` and `TERMINAL` are defined here once and exported to the API and the page (which
 * polls while a state is ACTIVE, section 16.1). Both are derived from one record typed over
 * every state, so a state added without a classification fails the type check, and a test
 * (A38.1) fails if a state belongs to neither set or to both.
 */

export const JOB_STATES = Object.freeze(["queued", "running", "publishing", "succeeded", "failed", "cancelled"] as const);
export type JobState = typeof JOB_STATES[number];

const CLASSIFICATION: Readonly<Record<JobState, "active" | "terminal">> = Object.freeze({
  queued: "active",
  running: "active",
  publishing: "active",
  succeeded: "terminal",
  failed: "terminal",
  cancelled: "terminal",
});

export const ACTIVE: readonly JobState[] = Object.freeze(JOB_STATES.filter(s => CLASSIFICATION[s] === "active"));
export const TERMINAL: readonly JobState[] = Object.freeze(JOB_STATES.filter(s => CLASSIFICATION[s] === "terminal"));

export function isJobState(value: unknown): value is JobState {
  return typeof value === "string" && (JOB_STATES as readonly string[]).includes(value);
}
export function isActive(state: JobState): boolean {
  return ACTIVE.includes(state);
}
export function isTerminal(state: JobState): boolean {
  return TERMINAL.includes(state);
}
