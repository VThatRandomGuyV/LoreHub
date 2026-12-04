/**
 * @lorehub/report-store: the stored semantic report contract
 * (docs/design/semantic-diff-integration.md, sections 4, 5.5–5.8, 7.2 and 7.3).
 *
 * Shared by the report generator (apps/cli), which writes the store, and the API, which
 * only reads it, so the key layout, trust checks, bounded read and validation exist once.
 * Node filesystem only: no Lore SDK, no parser.
 */
export {
  PROCESSOR_VERSION, STORED_REPORT_SCHEMA, PATTERNS, LOCKS_DIR, WORK_DIR,
  InvalidKeyError, isReportKey, isGeneration, checkKey, checkGeneration, keyDirSegments, reportFileName, lockFileName,
} from "./key.ts";
export type { ReportKey } from "./key.ts";
export { ReportStore, StoreError, ReportExistsError, readBounded, publishReport } from "./store.ts";
export type { StoreProblem, BoundedRead, BoundedReadFailure, PublishOptions, PublishResult } from "./store.ts";
export { KeyLock, LockHeldError, readLock, defaultLockEnvironment } from "./lock.ts";
export type { LockRecord, LockEnvironment } from "./lock.ts";
export {
  PROCESSING_MESSAGES, HANDLER_ERROR_SUMMARIES, MAX_PATH_BYTES, MAX_GRAPH_ID,
  isRepositoryPath, validateStoredReport, validateCommitReport,
} from "./envelope.ts";
export type { StoredReport, ReportLimits, InvalidReason, Validation } from "./envelope.ts";
