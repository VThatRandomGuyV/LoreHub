/**
 * @lorehub/uasset-diff: readable, structured diffs of Unreal .uasset files.
 * Standalone: no editor, no version control system, no network.
 */
export { diffFiles, diffBytes, compareSnapshots, formatText, snapshotFile, EXIT_CODES } from "./files.ts";
export type { DiffOptions, DiffResult, Status } from "./files.ts";
export { LARGE_ARRAY, VERIFIED_GENERIC_CLASSES } from "./generic.ts";
export type { GenericSnapshot, SideCoverage } from "./generic.ts";
export { packageLayout } from "./uasset/layout.ts";
export { diffEvents, diffSnapshots } from "./diff.ts";
export { describe } from "./format.ts";
export { buildSnapshot, identityIssues, isSupported } from "./snapshot.ts";
export type { Snapshot } from "./snapshot.ts";
export type { Change, ChangeEvent, Opaque } from "./events.ts";
export { uassetHandler } from "./handler.ts";
