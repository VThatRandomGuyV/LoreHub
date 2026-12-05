/** Package-internal: the connection of each open store, for `testing.ts` only (never exported from index.ts). */
import type { Database } from "./driver.ts";

export const connections = new WeakMap<object, Database>();

/** The steps of a backup, in order; `link` is the commit point (see backup.ts). */
export type BackupStep = "create" | "vacuum" | "sync" | "verify" | "link" | "unlink-temporary" | "sync-directory";

/**
 * Fault injection for the backup tests only (set through `testing.ts`): called before each step
 * with the paths involved; a throw stands for that step failing.
 */
export const backupFaults: { before?: (step: BackupStep, paths: { temporary: string; target: string }) => void } = {};
