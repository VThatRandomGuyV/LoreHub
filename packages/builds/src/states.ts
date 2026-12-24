/** A build's states, what started it, and why it can fail. */

/**
 * `queued` → `running` → `succeeded`, `failed` or `cancelled`. A queued build can also be
 * `cancelled`, or `skipped` when discovery saw a newer head of the branch before it started
 * (automatic builds only). The last four never change: another run of the same revision is another
 * build.
 */
export const BUILD_STATES = ["queued", "running", "succeeded", "failed", "cancelled", "skipped"] as const;
export type BuildState = (typeof BUILD_STATES)[number];

/** Queued or running: at most one such build exists per identity. */
export const isActive = (state: BuildState): boolean => state === "queued" || state === "running";

/**
 * `automatic`: discovery saw this head of a trusted branch. `requeue`: LoreHub started it again
 * once, because the builder of the one before stopped responding.
 */
export const TRIGGERS = ["manual", "retry", "requeue", "automatic"] as const;
export type Trigger = (typeof TRIGGERS)[number];

/** A step of a running build, as the builder names it (`checkout`, `import`, `export`, ...). */
export const PHASE = /^[a-z][a-z-]{0,31}$/;

/** What `skipped` means to the person who pushed. */
export const SKIPPED = "The trusted branch moved on before this build started, so the newer revision is built instead.";

/** Every failure code, with what it means to the person who pushed. */
export const BUILD_FAILURES = {
  revision_not_found: "The Lore server doesn't have this revision of the repository.",
  checkout_failed: "The revision's files could not be downloaded.",
  checkout_too_large: "The revision is larger than the builder's limits.",
  unsupported_content: "The revision contains something the builder can't check out.",
  engine_not_installed: "The builder's engine installation is missing or incomplete.",
  engine_not_licensed: "The builder's engine has no valid license. Tell your LoreHub administrator.",
  project_not_found: "There is no engine project in the configured project directory.",
  unsupported_project: "The project needs something these builds don't support.",
  engine_version_mismatch: "The project was saved with another engine version than the one configured.",
  preset_not_found: "The project has no such export preset or build profile for this platform.",
  scenes_missing: "The project's list of scenes to build is empty, or a scene in it is missing.",
  packages_unavailable: "Packages that the project needs could not be installed.",
  script_errors: "The game's scripts don't compile.",
  engine_failed: "The engine stopped with an error.",
  output_missing: "The engine finished without producing the expected game files.",
  output_too_large: "The packaged game is larger than the configured limit.",
  timeout: "The build took longer than its time limit.",
  disk_full: "The builder ran out of disk space.",
  storage_full: "LoreHub has no room left for the package.",
  sandbox_failed: "The engine's sandbox stopped before the build finished (for example, out of memory).",
  builder_lost: "The builder stopped responding.",
  internal_error: "Something went wrong in LoreHub's builder.",
} as const;
export type BuildFailure = keyof typeof BUILD_FAILURES;

export const isBuildFailure = (v: unknown): v is BuildFailure => typeof v === "string" && Object.hasOwn(BUILD_FAILURES, v);
