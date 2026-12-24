/**
 * @lorehub/jobs-sqlite: the JobStore of @lorehub/jobs on SQLite (`node:sqlite`, stage 3 of
 * docs/design/report-processing-pipeline.md; notes in docs/jobs-sqlite.md), and the build store
 * (docs/builds.md) on the same file. Metadata only: reports stay in the file report store, logs
 * and packages in the builds directory.
 */
export {
  SqliteJobStore, ConcurrentUpdateError, RunnerExistsError, GrantError, RUNNER_NAME, RUNNER_KINDS, PRINCIPAL_SEEN_REFRESH_MS, GRANT_ROLES,
  ProvisioningError, PROVISIONING_STATES, DEFAULT_PROVISIONING_LIMITS, HOUR_MS, ENROLLMENT_STATES, enrollmentKey,
} from "./sqlite-store.ts";
export type {
  SqliteJobStoreOptions, RunnerRecord, RunnerKind, CheckpointRef, DiscoveryCheckpoint, PrincipalRef, PrincipalRecord, PrincipalWithGrants, RepositoryKey, RepositoryEntry,
  GrantRole, GrantEntry, RepositoryAccess, ReadableRepository, Collaborator, PrincipalLookup,
  CreatorRecord, ProvisioningState, ProvisioningFailure, ProvisioningIntent, ProvisioningLimits,
  EnrollmentState, DiscoveryEnrollment, DiscoveryCapacity, DiscoveryUsage,
} from "./sqlite-store.ts";
export { SqliteBuildStore, BUILD_CONFIGURATION_NAME } from "./build-store.ts";
export type { BuildPermission, OwnerSetup } from "./build-setup.ts";
export type { Build, BuildConfiguration, BuildHead, BuildPackage, BuildRepository, ClaimOffer, ConfigurationInput, EndedBuild, FinishedPackage, Observation, OwnerChange } from "./build-store.ts";
export { backupJobStore, BackupError, checkJobStoreFile } from "./backup.ts";
export type { BackupResult, JobStoreCounts } from "./backup.ts";
export { MIGRATIONS, SCHEMA_VERSION, APPLICATION_ID, SchemaError, schemaVersion } from "./schema.ts";
export type { Migration } from "./schema.ts";
export { CorruptRowError } from "./codec.ts";
export { MINIMUM_NODE, MINIMUM_SQLITE, UnsupportedRuntimeError, checkNodeVersion, atLeast, isBusy } from "./driver.ts";
