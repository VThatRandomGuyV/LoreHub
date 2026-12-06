/**
 * @lorehub/jobs: the durable report job lifecycle (docs/design/report-processing-pipeline.md,
 * stage 2; implementation notes in docs/jobs.md).
 *
 * Pure rules and an in-memory store. No Lore SDK, HTTP framework, database driver or
 * filesystem; `node:crypto` only for token hashing, the constant-time comparison and the
 * in-memory store's random ids.
 */
export { KEY_PATTERNS, InvalidJobKeyError, isJobKey, checkJobKey, normalizeJobKey, jobKeyString, reportKeyOf, sameReportKey, checkReportKey, isGenerationId } from "./key.ts";
export type { JobKey } from "./key.ts";
export { JOB_STATES, ACTIVE, TERMINAL, isJobState, isActive, isTerminal } from "./states.ts";
export type { JobState } from "./states.ts";
export {
  LEASE_MS, HEARTBEAT_MS, SWEEP_MS, LIMITS, FAILURE_BACKOFF_MS, DEFERRAL_DELAY_MS, INTERRUPTION_DELAY_MS, MAX_CLAIMS_PER_CYCLE,
  FAILURE_CODES, VALIDATION_CODES, backoffAfterFailure, classifyCode, isFailureCode, isRunnerCode, isValidationCode,
} from "./policy.ts";
export type { CodeKind, CodeInfo, FailureCode, DeferralCode, RefusalCode, ValidationCode } from "./policy.ts";
export { hashToken, tokenMatches, isTokenHash } from "./token.ts";
export { FakeClock, systemClock } from "./clock.ts";
export type { Clock } from "./clock.ts";
export { attemptRecord } from "./job.ts";
export type { Job, Attempt, AttemptOutcome, AttemptRecord, HistoryEntry } from "./job.ts";
export { createJob, transition, admitResult, expire, observe, isCurrent, inScope, claimable, InvalidTransitionError } from "./transition.ts";
export type { LifecycleEvent, RunnerInfo, EnvelopeIdentity, ResultVerdict, Answer, AnswerCode, TransitionResult, ResultOffer, Admission } from "./transition.ts";
export { decidePublicationRecovery, planPublicationRecovery, completePublicationRecovery, findLiveOwners, planStartup, decideReconciliation } from "./recovery.ts";
export type {
  ReportObservation, LockObservation, LockStagingObservation, PublicationObservation, ReconcileDecision, HostIdentity, RecoveryAction, RecoveryDecision, RecoveryDirectory, RecoveryPlan, RecoveryCompletion, LiveOwner, R0Step, StartupPlan,
} from "./recovery.ts";
export { classifyResultAnswer, classifyHeartbeatAnswer, classifyFailureAnswer, resendDelayMs, RESEND_BACKOFF_MS, LOCAL_LEASE_MS } from "./receipt.ts";
export type { ResultReceipt, ResultAnswer, HeartbeatReceipt, FailureReceipt, CallAnswer, ResendTiming } from "./receipt.ts";
export { expireAll, newAttemptIdentity, claimLoop, attemptRecordsOf } from "./store-steps.ts";
export type { AttemptIdentity, ClaimLoop } from "./store-steps.ts";
export { UnknownJobError } from "./store.ts";
export type { JobStore, StoreEvent, EnqueueResult, ClaimOptions, Claimed, StartupOutcome } from "./store.ts";
export { InMemoryJobStore } from "./memory-store.ts";
export type { InMemoryJobStoreOptions } from "./memory-store.ts";
