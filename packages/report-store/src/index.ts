/**
 * @lorehub/report-store: the stored semantic report contract
 * (docs/design/semantic-diff-integration.md, sections 4, 5.5–5.8, 7.2 and 7.3).
 *
 * Shared by the report generator (apps/cli), which writes the store, and the API, which
 * only reads it, so the key layout, trust checks, bounded read and validation exist once.
 * Node filesystem only: no Lore SDK, no parser.
 */
export {
  PROCESSOR_VERSION, COMPATIBLE_PROCESSOR_VERSIONS, HANDLED_SINCE_COMPATIBLE, PROJECT_GODOT_PATH, CONFIG_INI_PATH, UNITY_ANIMATION_PATH, UNITY_ANIMATION_CLASSES, servableAsCurrent, STORED_REPORT_SCHEMA, MAX_STORED_BYTES, PATTERNS, LOCKS_DIR, WORK_DIR,
  InvalidKeyError, isReportKey, isGeneration, checkKey, checkGeneration, keyDirSegments, reportFileName, lockFileName,
} from "./key.ts";
export type { ReportKey } from "./key.ts";
export { ReportStore, StoreError, ReportExistsError, MAX_VERSION_ENTRIES, MAX_OTHER_VERSIONS, readBounded, publishReport } from "./store.ts";
export type { StoreProblem, BoundedRead, BoundedReadFailure, BoundedReadOptions, ConditionalRead, FileIdentity, PublishOptions, PublishResult } from "./store.ts";
export {
  KeyLock, LockHeldError, LockUnsupportedError, LockReleaseError, readLock, defaultLockEnvironment, lockStagingName, lockStagingGeneration,
  PUBLISHER_FILE, PUBLISHER_SCHEMA, PublisherConflictError, checkPublisher, readPublisher, registerPublisher,
} from "./lock.ts";
export type { LockRecord, LockEnvironment, LockHooks, LockReleaseOptions, PublisherRecord } from "./lock.ts";
export { forbiddenStrings, findForbidden, machineDirectories } from "./forbidden.ts";
export {
  PROCESSING_MESSAGES, handlerErrorSummary, MAX_PATH_BYTES, MAX_GRAPH_ID, SEMANTIC_HANDLERS, isSemanticHandler,
  isRepositoryPath, validateStoredReport, validateCommitReport,
} from "./envelope.ts";
export type { StoredReport, ReportLimits, InvalidReason, Validation, ValidationOptions, SemanticResult } from "./envelope.ts";
export {
  GRAPH_VIEW_LIMITS, GRAPH_SECTION_VERSION, GRAPH_KINDS, OMIT_REASONS, VIEW_TEXT, MAX_COORDINATE, GUID_FORM,
  validateGraphView, validateGraphViewSection, rebuildGraphView, rebuildSectionMeta, omissionRecords, mayCarryGraphViews,
} from "./graph-views.ts";
export type {
  GraphOmitReason, GraphValidation, StoredGraphView, StoredGraphViewSection, StoredSideView, StoredViewNode, StoredViewPin, StoredCoverage,
  StoredNodeDisplay, StoredMemberReference, StoredPinType,
} from "./graph-views.ts";
export {
  LIMITATION_CODES, LIMITATION_LIMITS, RECORD_LIMITS, VALUE_TYPES, RECORDS_SINCE_VERSION,
  validateLimitations, validateRecords, rebuildRecords, mayCarryRecords, carriesRecords,
} from "./records.ts";
export { graphHighlights, graphEventCounts, eventGraphOf } from "./graph-highlights.ts";
export type { EventTarget, GraphHighlights, Located, NodeMark, WireMark, SideMarks } from "./graph-highlights.ts";
