/**
 * @lorehub/git-import (G1): imports the first-parent history of one local Git branch into a
 * fresh native Lore repository, with a durable Git SHA → Lore revision mapping. See
 * docs/git-import.md. Independent of the asset differs and the web app.
 */
export { GitError, openRepository, resolveBranch, firstParentChain, GitObjects, gitEnvironment } from "./git.ts";
export type { GitRepository } from "./git.ts";
export { parseCommit, parseLfsPointer, parseSignature, TreeReader, gitBlobId } from "./history.ts";
export type { Commit, LfsPointer, Signature } from "./history.ts";
export { ContentResolver, planCommit, UnsupportedContentError } from "./plan.ts";
export type { CaseClash, Content, OmitPolicy, PlannedCommit, Unsupported } from "./plan.ts";
export { inventory, isoDate } from "./inventory.ts";
export type { Inventory } from "./inventory.ts";
export { runImport, ImportRefused, METADATA, chainProblems, mappingProblems, metadataProblems, mergedFor, metadata } from "./importer.ts";
export type { ImportOptions, ImportResult } from "./importer.ts";
export { MERGED_KEY, MERGED_VERSION, MAX_MERGED_COMMITS, MAX_MERGED_BYTES, SOURCE_NONE, SOURCE_SEVERAL, mergeRecord, mergedCommitIds, fit as fitMergeRecord } from "./provenance.ts";
export type { MergedRecord, MergedCommitRecord, MergedPathRecord } from "./provenance.ts";
export { verifyImport } from "./verify.ts";
export type { VerifyOptions, VerifyResult } from "./verify.ts";
export { ImportState, StateError } from "./state.ts";
export type { Manifest, MappingRecord, OmittedRecord } from "./state.ts";
export { canonicalPath, overlapProblems } from "./paths.ts";
