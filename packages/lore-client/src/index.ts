/**
 * @lorehub/lore-client: reads what a Lore revision changed, through the
 * official Lore SDK. Knows nothing about file formats: it hands each changed
 * file to @lorehub/core, which dispatches to handlers.
 *
 * Also the read-only repository browsing operations (LoreBrowser) behind the
 * repository browser. sdk.ts is the only module that calls the SDK.
 */
export { openRevision, listChanges, readWritten, RevisionOpenError } from "./revision.ts";
export type { LoreTarget, OpenRevision, OpenRevisionOptions, ListedChanges, RootFile } from "./revision.ts";
export { classify, LoreFileAction } from "./classify.ts";
export type { ClassifiedFile, OtherEntry } from "./classify.ts";
export { LoreSession, LoreCallError, LoreErrorCodes, observeLoreCalls, redactLoreToken, useLoreAccessToken } from "./sdk.ts";
export type { RepositorySpec } from "./sdk.ts";
export { checkTokenServers, isLoopbackServerUrl, LoreCredentialError, readLoreAccessTokenFile, redactSecret, REDACTED, SecretRedactor } from "./credentials.ts";
export type { DiffEntry, Address, LoreCallEvent, ModeTreeNode, BranchData, RevisionWithMetadata, MetadataValue } from "./sdk.ts";

export { LoreBrowser, DEFAULT_LIMITS, DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, MAX_MERGED_COMMITS, FILE_SEARCH_REVISIONS, NEWER_SEARCH_REVISIONS, REVISION_SEARCH_LIMIT, SHORT_REVISION_LENGTH, isRevisionHash, validatePath, gitOrigin, parseMergeRecord } from "./browse.ts";
export type {
  BrowseLimits, BrowserOptions, BrowserStats, BrowseSession, RepositoryRef, RepositoryInfo, Branch, BranchList, ResolvedBranch, ResolvedRevision,
  RevisionSummary, GitDate, HistoryPage, FileHistoryEntry, FileHistoryPage, ChangedPath, RevisionDetail, EntryKind, TreeEntry, TreeListing, Blob, Download, RepositoryGuard, CreateOutcome, CreateCall,
  GitOrigin, MergeSummary, MergedCommit, MergedPath, MergeDetail, MergedRevisions, MergesPage,
} from "./browse.ts";
export { BrowseError } from "./errors.ts";
export type { BrowseErrorCode } from "./errors.ts";
export { canonicalServerUrl, serverKey, parseRepositoryUrl } from "./server-url.ts";
export type { ServerTarget } from "./mirrors.ts";
export { DataDirLock } from "./mirrors.ts";
export { checkoutRevision, CheckoutError } from "./checkout.ts";
export type { CheckoutErrorCode, CheckoutLimits, CheckoutRequest, CheckoutResult } from "./checkout.ts";
