/**
 * @lorehub/lore-client: reads what a Lore revision changed, through the
 * official Lore SDK. Knows nothing about file formats: it hands each changed
 * file to @lorehub/core, which dispatches to handlers.
 */
export { openRevision } from "./revision.ts";
export type { LoreTarget, OpenRevision } from "./revision.ts";
export { classify, LoreFileAction } from "./classify.ts";
export type { ClassifiedFile, OtherEntry } from "./classify.ts";
export { LoreSession, LoreCallError } from "./sdk.ts";
export type { DiffEntry, Address } from "./sdk.ts";
