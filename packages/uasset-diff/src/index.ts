/**
 * @lorehub/uasset-diff: readable, structured diffs of Unreal .uasset files.
 * Standalone: no editor, no version control system, no network.
 */
export { diffFiles, diffBytes, compareSnapshots, formatText, snapshotFile, EXIT_CODES } from "./files.ts";
export type { DiffResult, Status } from "./files.ts";
export { diffEvents, diffSnapshots } from "./diff.ts";
export { describe } from "./format.ts";
export { buildSnapshot, identityIssues, isSupported } from "./snapshot.ts";
export type { Snapshot } from "./snapshot.ts";
export type { Change, ChangeEvent } from "./events.ts";
export { uassetHandler } from "./handler.ts";
