/**
 * The job store's schema and its forward-only migrations (section 14.2).
 *
 * - The file is marked with `PRAGMA application_id` (LORE_JOBS). Only a file with no schema at
 *   all (no table, view, index or trigger) and no application id or user version counts as new.
 *   Anything else must be a complete LoreHub job store: its application id, at least one
 *   migration record, and exactly the schema its recorded migrations create (compared with the
 *   same migrations replayed in memory; only the statistics tables of `ANALYZE` are ignored, by
 *   exact name). A foreign, incomplete or altered schema is refused
 *   before anything is written: the store never adopts a file it did not create.
 * - `schema_migrations` records each applied migration with a SHA-256 of its SQL. Migrations are
 *   never edited once released: a recorded checksum that differs from the code's is refused, and
 *   so is a database recording a version this code does not know (written by a newer LoreHub;
 *   there is no downgrade).
 * - Each migration runs in its own `BEGIN IMMEDIATE` transaction together with its record, so a
 *   crash or an error leaves the previous version intact. Two processes opening the same file
 *   serialize on that lock, and the second finds the migration already applied.
 *
 * The constraints are structural (types, formats, the fields of a current attempt going
 * together, append-only history). They are defence in depth: the lifecycle rules are in
 * `@lorehub/jobs` and are not repeated here.
 */
import { createHash } from "node:crypto";
import { loadSqlite, type Database } from "./driver.ts";

/** `PRAGMA application_id`: "LHJB" (0x4C484A42). */
export const APPLICATION_ID = 0x4c484a42;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const hex = (col: string, n: number) => `(length(${col}) = ${n} AND ${col} NOT GLOB '*[^0-9a-f]*')`;
const STATES = `('queued', 'running', 'publishing', 'succeeded', 'failed', 'cancelled')`;
const bool = (col: string) => `${col} IN (0, 1)`;

/** Version 1: jobs, their attempts and their history (sections 6.2, 6.7). */
const V1 = `
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  revision TEXT NOT NULL CHECK ${hex("revision", 64)},
  baseline TEXT NOT NULL CHECK (baseline = 'root' OR (substr(baseline, 1, 13) = 'first-parent:' AND ${hex("substr(baseline, 14)", 64)})),
  processor_version TEXT NOT NULL CHECK (length(processor_version) BETWEEN 1 AND 6 AND processor_version NOT GLOB '*[^0-9]*' AND processor_version NOT GLOB '0*'),
  state TEXT NOT NULL CHECK (state IN ${STATES}),
  cycle INTEGER NOT NULL CHECK (cycle >= 1),
  replace INTEGER NOT NULL CHECK (${bool("replace")}),
  replace_generation TEXT CHECK (replace_generation IS NULL OR ${hex("replace_generation", 32)}),
  available_at INTEGER NOT NULL CHECK (available_at >= 0),
  claims INTEGER NOT NULL CHECK (claims >= 0),
  failures INTEGER NOT NULL CHECK (failures >= 0),
  deferrals INTEGER NOT NULL CHECK (deferrals >= 0),
  interruptions INTEGER NOT NULL CHECK (interruptions >= 0),
  -- The cycle's current or last attempt: its record is in job_attempts; the lease fields live here.
  attempt_id TEXT,
  token_hash TEXT CHECK (token_hash IS NULL OR ${hex("token_hash", 64)}),
  lease_expires_at INTEGER,
  cancel_requested INTEGER CHECK (cancel_requested IS NULL OR ${bool("cancel_requested")}),
  published_generation TEXT CHECK (published_generation IS NULL OR ${hex("published_generation", 32)}),
  external INTEGER NOT NULL CHECK (${bool("external")}),
  code TEXT,
  lock_left TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  -- Incremented by every write: each update is a compare-and-set on it.
  row_version INTEGER NOT NULL CHECK (row_version >= 1),
  CHECK ((attempt_id IS NULL) = (token_hash IS NULL)
     AND (attempt_id IS NULL) = (lease_expires_at IS NULL)
     AND (attempt_id IS NULL) = (cancel_requested IS NULL)),
  CHECK (state NOT IN ('running', 'publishing') OR attempt_id IS NOT NULL),
  UNIQUE (server, repository_id, revision, baseline, processor_version),
  FOREIGN KEY (id, attempt_id) REFERENCES job_attempts (job_id, attempt_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

-- The claim and the sweep: queued jobs by availableAt then creation; running jobs.
CREATE INDEX jobs_by_state ON jobs (state, available_at, id);

CREATE TABLE job_attempts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs (id) DEFERRABLE INITIALLY DEFERRED,
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) > 0),
  cycle INTEGER NOT NULL CHECK (cycle >= 1),
  runner_id TEXT NOT NULL CHECK (length(runner_id) > 0),
  generation TEXT NOT NULL CHECK ${hex("generation", 32)},
  claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at >= claimed_at),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded', 'failed', 'lost', 'cancelled', 'deferred', 'interrupted')),
  code TEXT,
  result_digest TEXT,
  CHECK ((ended_at IS NULL) = (outcome IS NULL)),
  UNIQUE (job_id, attempt_id)
) STRICT;

CREATE INDEX job_attempts_by_job ON job_attempts (job_id, seq);
-- A generation names the API's own files in the report store (section 5): never two attempts with one.
CREATE UNIQUE INDEX job_attempts_generation ON job_attempts (generation);

CREATE TABLE job_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs (id) DEFERRABLE INITIALLY DEFERRED,
  at INTEGER NOT NULL CHECK (at >= 0),
  cycle INTEGER NOT NULL CHECK (cycle >= 1),
  rule TEXT NOT NULL CHECK (length(rule) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('transition', 'stale_call')),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ${STATES}),
  to_state TEXT NOT NULL CHECK (to_state IN ${STATES}),
  attempt_id TEXT,
  runner_id TEXT,
  caller_runner_id TEXT,
  code TEXT
) STRICT;

CREATE INDEX job_events_by_job ON job_events (job_id, seq);

-- History is append-only; an attempt's identity never changes; nothing is deleted (retention is stage 7).
CREATE TRIGGER job_events_no_update BEFORE UPDATE ON job_events BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END;
CREATE TRIGGER job_events_no_delete BEFORE DELETE ON job_events BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END;
CREATE TRIGGER job_attempts_no_delete BEFORE DELETE ON job_attempts BEGIN SELECT RAISE(ABORT, 'job_attempts rows are kept'); END;
CREATE TRIGGER job_attempts_identity BEFORE UPDATE OF job_id, attempt_id, cycle, runner_id, generation, claimed_at ON job_attempts
  WHEN NEW.job_id IS NOT OLD.job_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.cycle IS NOT OLD.cycle
    OR NEW.runner_id IS NOT OLD.runner_id OR NEW.generation IS NOT OLD.generation OR NEW.claimed_at IS NOT OLD.claimed_at
  BEGIN SELECT RAISE(ABORT, 'an attempt''s identity does not change'); END;
CREATE TRIGGER jobs_no_delete BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'jobs are kept'); END;
`;

/**
 * Version 2 (stage 4a): runner records (section 12) and the repository name a job was enqueued
 * with (a hint for cloning, section 5; never part of the identity).
 *
 * - A runner's token is kept only as its SHA-256. Revocation sets `revoked_at`; a runner row is
 *   never deleted (history names runner ids).
 * - `servers` and `repositories` are the runner's scope (section 13.6): JSON arrays of server keys
 *   and repository ids (repositories NULL: every repository of those servers).
 */
const V2 = `
CREATE TABLE runners (
  id TEXT PRIMARY KEY CHECK ${hex("id", 32)},
  name TEXT NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 64),
  token_hash TEXT NOT NULL UNIQUE CHECK ${hex("token_hash", 64)},
  servers TEXT NOT NULL CHECK (json_valid(servers) AND json_type(servers) = 'array'),
  repositories TEXT CHECK (repositories IS NULL OR (json_valid(repositories) AND json_type(repositories) = 'array')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT;

CREATE TRIGGER runners_no_delete BEFORE DELETE ON runners BEGIN SELECT RAISE(ABORT, 'runner records are kept'); END;
CREATE TRIGGER runners_identity BEFORE UPDATE OF id, name, token_hash, servers, repositories, created_at ON runners
  WHEN NEW.id IS NOT OLD.id OR NEW.name IS NOT OLD.name OR NEW.token_hash IS NOT OLD.token_hash OR NEW.servers IS NOT OLD.servers
    OR NEW.repositories IS NOT OLD.repositories OR NEW.created_at IS NOT OLD.created_at
  BEGIN SELECT RAISE(ABORT, 'a runner record changes only by revocation'); END;
CREATE TRIGGER runners_revoke_once BEFORE UPDATE OF revoked_at ON runners
  WHEN OLD.revoked_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a runner is revoked once'); END;

CREATE TABLE job_hints (
  job_id INTEGER PRIMARY KEY REFERENCES jobs (id) DEFERRABLE INITIALLY DEFERRED,
  repository_name TEXT NOT NULL CHECK (length(repository_name) BETWEEN 1 AND 255)
) STRICT;
`;

/**
 * Version 3 (stage 7a, docs/discovery.md): automatic discovery's checkpoint per monitored branch,
 * the newest revision of the branch whose job has been enqueued (oldest first, so every older new
 * revision has one too). Keyed by the repository id, never its name: a repository replaced under
 * the same name starts with no checkpoint. `branch` is the branch's name as Lore spells it.
 */
const V3 = `
CREATE TABLE discovery_checkpoints (
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  branch TEXT NOT NULL CHECK (length(branch) BETWEEN 1 AND 255),
  revision TEXT NOT NULL CHECK ${hex("revision", 64)},
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (server, repository_id, branch)
) STRICT;
`;

/**
 * Version 4 (item 4, D031; docs/access-control.md): who may read which repository.
 *
 * - A principal is a verified identity: the token issuer and its subject. Its email is display
 *   only (the last one the provider sent), never identity.
 * - A grant lets one principal read one repository, keyed by the server key and the Lore
 *   repository id, never the name: a repository renamed keeps its grants, and a repository made
 *   again under an old name has none. `repository_name` records the name at the time of the
 *   grant, for display. Revoking deletes the grant.
 * - A community repository may be read by every authenticated principal, but only while the
 *   configuration enables community visibility (off by default).
 */
const V4 = `
CREATE TABLE principals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 255),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  email TEXT CHECK (email IS NULL OR length(email) BETWEEN 1 AND 320),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  last_seen_at INTEGER CHECK (last_seen_at IS NULL OR last_seen_at >= 0),
  UNIQUE (issuer, subject)
) STRICT;

CREATE TABLE repository_grants (
  principal_id INTEGER NOT NULL REFERENCES principals (id),
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  repository_name TEXT NOT NULL CHECK (length(repository_name) BETWEEN 1 AND 255),
  granted_at INTEGER NOT NULL CHECK (granted_at >= 0),
  PRIMARY KEY (principal_id, server, repository_id)
) STRICT;

CREATE TABLE community_repositories (
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  repository_name TEXT NOT NULL CHECK (length(repository_name) BETWEEN 1 AND 255),
  enabled_at INTEGER NOT NULL CHECK (enabled_at >= 0),
  PRIMARY KEY (server, repository_id)
) STRICT;
`;

/**
 * Version 5 (self-service S1; docs/design/self-service-repositories.md section 4.1,
 * docs/access-control.md): a role on each grant. `owner` implies read, so every existing read
 * check keeps working unchanged. Every existing grant becomes `read`: the migration creates no
 * owner and changes no access. The partial index finds a repository's owners for the last-owner
 * invariant.
 */
const V5 = `
ALTER TABLE repository_grants ADD COLUMN role TEXT NOT NULL DEFAULT 'read' CHECK (role IN ('read', 'owner'));
CREATE INDEX repository_grants_owners ON repository_grants (server, repository_id) WHERE role = 'owner';
`;

/**
 * Version 6 (self-service S2; docs/design/self-service-repositories.md sections 4.1–4.5,
 * docs/repository-provisioning.md): who may create repositories through LoreHub on which server,
 * and the creation intents.
 *
 * - A creator row lets one principal create on one server key (SS-1); creating also needs the
 *   server enabled for provisioning in the configuration.
 * - An intent is keyed by the repository id LoreHub chose for it (random, 32 hex), never by its
 *   name. `pending` reserves the name within LoreHub (the partial unique index) and counts toward
 *   the limits; it ends once, by a conditional update, as `complete` (Lore listed the id and the
 *   owner grant was written in the same transaction), `failed` (with a reason) or `abandoned`
 *   (by the administrator). An ended intent never changes and no intent is deleted: the rows are
 *   the provenance record and the hourly admission count.
 * - `creates` counts the native create calls made for the intent; `listed_name` is the name Lore
 *   listed the id under at completion (the requested one, unless renamed meanwhile).
 */
const V6 = `
CREATE TABLE repository_creators (
  principal_id INTEGER NOT NULL REFERENCES principals (id),
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  allowed_at INTEGER NOT NULL CHECK (allowed_at >= 0),
  PRIMARY KEY (principal_id, server)
) STRICT;

CREATE TABLE repository_provisioning (
  repository_id TEXT PRIMARY KEY CHECK ${hex("repository_id", 32)},
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description TEXT NOT NULL CHECK (length(description) <= 1000),
  principal_id INTEGER NOT NULL REFERENCES principals (id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'complete', 'failed', 'abandoned')),
  failure TEXT CHECK (((state = 'failed') = (failure IS NOT NULL))
    AND (failure IS NULL OR failure IN ('name_taken', 'invalid_name', 'refused', 'id_taken', 'retries_exhausted'))),
  listed_name TEXT CHECK (((state = 'complete') = (listed_name IS NOT NULL)) AND (listed_name IS NULL OR length(listed_name) BETWEEN 1 AND 255)),
  creates INTEGER NOT NULL CHECK (creates >= 0),
  next_attempt_at INTEGER NOT NULL CHECK (next_attempt_at >= 0),
  requested_at INTEGER NOT NULL CHECK (requested_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= requested_at)
) STRICT;

-- At most one pending intent per name on a server: concurrent LoreHub requests can't both reserve it.
CREATE UNIQUE INDEX provisioning_pending_name ON repository_provisioning (server, name) WHERE state = 'pending';
CREATE INDEX provisioning_by_principal ON repository_provisioning (principal_id, requested_at);
CREATE INDEX provisioning_by_state ON repository_provisioning (state, next_attempt_at);

CREATE TRIGGER provisioning_no_delete BEFORE DELETE ON repository_provisioning BEGIN SELECT RAISE(ABORT, 'provisioning intents are kept'); END;
CREATE TRIGGER provisioning_identity BEFORE UPDATE OF repository_id, server, name, description, principal_id, requested_at ON repository_provisioning
  WHEN NEW.repository_id IS NOT OLD.repository_id OR NEW.server IS NOT OLD.server OR NEW.name IS NOT OLD.name
    OR NEW.description IS NOT OLD.description OR NEW.principal_id IS NOT OLD.principal_id OR NEW.requested_at IS NOT OLD.requested_at
  BEGIN SELECT RAISE(ABORT, 'a provisioning intent''s identity does not change'); END;
CREATE TRIGGER provisioning_ended BEFORE UPDATE ON repository_provisioning
  WHEN OLD.state <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'a provisioning intent that has ended never changes'); END;
`;

/**
 * Version 7 (self-service S3; docs/discovery.md, "Enrolled repositories"): which repositories
 * discovery follows besides its configured targets, keyed by server key and repository id, never
 * the name (a renamed repository stays enrolled; another one made under the name is not).
 *
 * - `enrolled`: discovery follows the repository's default branch; `not_enrolled`: automatic
 *   enrollment found the shared target limit reached; `unenrolled`: the administrator turned it
 *   off. One row per repository, rewritten only by a later decision: automatic enrollment decides
 *   only a repository that has no row yet, so an administrator's decision is never overridden.
 * - `decided_by`: `creation` (when LoreHub completed its creation), `backlog` (a repository
 *   created through LoreHub before this migration, or while discovery was off, decided when
 *   discovery started) or `admin`. The administrator never leaves a repository `not_enrolled`
 *   (a refused enrollment writes nothing), and only the administrator unenrolls.
 * - `first_sight`: what discovery enqueues while the default branch has no checkpoint: `head`
 *   only (the existing rule), or `all` its revisions (a repository enrolled when LoreHub created
 *   it, empty then, so every revision was pushed after enrollment).
 * - `repository_name`: the name when decided (display only; null when unknown).
 */
const V7 = `
CREATE TABLE discovery_enrollments (
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  repository_name TEXT CHECK (repository_name IS NULL OR length(repository_name) BETWEEN 1 AND 255),
  state TEXT NOT NULL CHECK (state IN ('enrolled', 'not_enrolled', 'unenrolled')),
  decided_by TEXT NOT NULL CHECK (decided_by IN ('creation', 'backlog', 'admin')
    AND (state <> 'unenrolled' OR decided_by = 'admin') AND (state <> 'not_enrolled' OR decided_by <> 'admin')),
  first_sight TEXT NOT NULL CHECK (first_sight IN ('head', 'all')),
  decided_at INTEGER NOT NULL CHECK (decided_at >= 0),
  PRIMARY KEY (server, repository_id)
) STRICT;
`;

/**
 * Version 8 (game builds; docs/builds.md): the builds an operator set up, and every build.
 *
 * - `runners.kind`: a token registered for builds is refused by the report runner's listener, and
 *   the other way round. Every record made before this migration is a report runner.
 * - `build_configurations`: the opt-in. A row is one fixed recipe for one repository, by server
 *   key and repository id, never the name: a repository made again under the same name has no
 *   builds. `branch` is the branch the operator trusts. A removed row stays, because its builds
 *   point at it, and frees its name.
 * - `builds`: one row per run, with its own copy of the recipe, so a changed configuration never
 *   rewrites history. A run that ended never changes (except that its package may be removed
 *   later): a retry is another row, with `retry_of`.
 * - `builds_active`: at most one queued or running build per identity (server, repository id,
 *   revision, recipe key).
 * - `recipe` is the normal form `@lorehub/builds` writes. The engine's name and options are
 *   checked there, so that adding an engine needs no migration.
 */
const V8 = `
ALTER TABLE runners ADD COLUMN kind TEXT NOT NULL DEFAULT 'reports' CHECK (kind IN ('reports', 'builds'));
CREATE TRIGGER runners_kind BEFORE UPDATE OF kind ON runners WHEN NEW.kind IS NOT OLD.kind
  BEGIN SELECT RAISE(ABORT, 'a runner record changes only by revocation'); END;

CREATE TABLE build_configurations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  -- As listed when the configuration was last written (display only).
  repository_name TEXT NOT NULL CHECK (length(repository_name) BETWEEN 1 AND 255),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  branch TEXT NOT NULL CHECK (length(branch) BETWEEN 1 AND 255),
  recipe TEXT NOT NULL CHECK (json_valid(recipe)),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  removed_at INTEGER CHECK (removed_at IS NULL OR removed_at >= created_at)
) STRICT;
CREATE UNIQUE INDEX build_configurations_name ON build_configurations (server, repository_id, name) WHERE removed_at IS NULL;
CREATE TRIGGER build_configurations_no_delete BEFORE DELETE ON build_configurations BEGIN SELECT RAISE(ABORT, 'build configurations are kept'); END;
CREATE TRIGGER build_configurations_identity BEFORE UPDATE ON build_configurations
  WHEN NEW.id IS NOT OLD.id OR NEW.server IS NOT OLD.server OR NEW.repository_id IS NOT OLD.repository_id OR OLD.removed_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a build configuration keeps its repository, and never changes once removed'); END;

CREATE TABLE builds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  configuration_id INTEGER NOT NULL REFERENCES build_configurations (id),
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  revision TEXT NOT NULL CHECK ${hex("revision", 64)},
  recipe TEXT NOT NULL CHECK (json_valid(recipe)),
  recipe_key TEXT NOT NULL CHECK ${hex("recipe_key", 64)},
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  trigger TEXT NOT NULL CHECK (length(trigger) BETWEEN 1 AND 16),
  retry_of INTEGER REFERENCES builds (id),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped')),
  cancel_requested INTEGER NOT NULL CHECK (${bool("cancel_requested")}),
  -- The claim: set together, and kept after the end so that a repeated result gets the same answer.
  builder_id TEXT REFERENCES runners (id),
  token_hash TEXT CHECK (token_hash IS NULL OR ${hex("token_hash", 64)}),
  lease_expires_at INTEGER,
  phase TEXT CHECK (phase IS NULL OR length(phase) BETWEEN 1 AND 32),
  code TEXT CHECK (code IS NULL OR length(code) BETWEEN 1 AND 64),
  summary TEXT CHECK (summary IS NULL OR length(summary) BETWEEN 1 AND 4000),
  engine_build TEXT CHECK (engine_build IS NULL OR length(engine_build) BETWEEN 1 AND 200),
  warnings INTEGER CHECK (warnings IS NULL OR warnings >= 0),
  package_name TEXT CHECK (package_name IS NULL OR length(package_name) BETWEEN 1 AND 200),
  package_bytes INTEGER CHECK (package_bytes IS NULL OR package_bytes > 0),
  package_sha256 TEXT CHECK (package_sha256 IS NULL OR ${hex("package_sha256", 64)}),
  package_removed_at INTEGER,
  queued_at INTEGER NOT NULL CHECK (queued_at >= 0),
  started_at INTEGER,
  finished_at INTEGER,
  CHECK ((started_at IS NULL) = (builder_id IS NULL) AND (started_at IS NULL) = (token_hash IS NULL) AND (started_at IS NULL) = (lease_expires_at IS NULL)),
  CHECK (state <> 'queued' OR started_at IS NULL),
  CHECK (state NOT IN ('running', 'succeeded', 'failed') OR started_at IS NOT NULL),
  CHECK ((finished_at IS NULL) = (state IN ('queued', 'running'))),
  CHECK ((state = 'failed') = (code IS NOT NULL)),
  CHECK ((state = 'succeeded') = (package_name IS NOT NULL) AND (package_name IS NULL) = (package_bytes IS NULL)
     AND (package_name IS NULL) = (package_sha256 IS NULL) AND (package_removed_at IS NULL OR package_name IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX builds_active ON builds (server, repository_id, revision, recipe_key) WHERE state IN ('queued', 'running');
CREATE INDEX builds_by_configuration ON builds (configuration_id, id);
CREATE INDEX builds_by_revision ON builds (server, repository_id, revision);
CREATE TRIGGER builds_no_delete BEFORE DELETE ON builds BEGIN SELECT RAISE(ABORT, 'builds are kept'); END;
CREATE TRIGGER builds_identity BEFORE UPDATE ON builds
  WHEN NEW.id IS NOT OLD.id OR NEW.configuration_id IS NOT OLD.configuration_id OR NEW.server IS NOT OLD.server OR NEW.repository_id IS NOT OLD.repository_id
    OR NEW.revision IS NOT OLD.revision OR NEW.recipe IS NOT OLD.recipe OR NEW.recipe_key IS NOT OLD.recipe_key OR NEW.timeout_ms IS NOT OLD.timeout_ms
    OR NEW.trigger IS NOT OLD.trigger OR NEW.retry_of IS NOT OLD.retry_of OR NEW.queued_at IS NOT OLD.queued_at
  BEGIN SELECT RAISE(ABORT, 'what a build runs does not change'); END;
CREATE TRIGGER builds_ended BEFORE UPDATE ON builds
  WHEN OLD.finished_at IS NOT NULL AND (OLD.package_removed_at IS NOT NULL OR NEW.package_removed_at IS NULL
    OR NEW.state IS NOT OLD.state OR NEW.finished_at IS NOT OLD.finished_at OR NEW.code IS NOT OLD.code OR NEW.token_hash IS NOT OLD.token_hash
    OR NEW.package_sha256 IS NOT OLD.package_sha256 OR NEW.package_bytes IS NOT OLD.package_bytes OR NEW.package_name IS NOT OLD.package_name)
  BEGIN SELECT RAISE(ABORT, 'a build that has ended never changes; only its package may be removed'); END;
`;

/**
 * Version 9 (automatic game builds; docs/builds.md): the switch, the branch heads discovery saw,
 * and each configuration's last successful build.
 *
 * - `build_configurations.automatic`: off for every configuration made before this migration.
 * - `build_heads`: one row each time discovery saw a configuration's branch at another revision
 *   than before. The ids are the order of observation; a branch that returns to an older revision
 *   gets a new row. `build_id` is the build that answers for the head, written with it in one
 *   transaction. It may belong to another configuration with the same recipe, and changes only
 *   when that build had to be queued again.
 * - `build_configurations.last_successful_id`: the build whose package is kept whatever happens.
 *   `last_successful_head` is its place among the heads: a success of an earlier head doesn't
 *   replace it. For a build that belongs to no head it is the newest head at that time (0: none).
 *   Existing configurations keep the package version 8 protected, the one that finished last;
 *   nothing is concluded from it about the branch.
 * - `builds.skippable`: only discovery asked for this build, so a newer head may skip it while it
 *   waits. Every older build was asked for by the operator.
 * - `builds.withdrawn`: stopped only because its configuration was removed, not by a cancel. It
 *   doesn't settle the head of another configuration that shares it.
 */
const V9 = `
ALTER TABLE builds ADD COLUMN skippable INTEGER NOT NULL DEFAULT 0 CHECK (${bool("skippable")});
ALTER TABLE builds ADD COLUMN withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (${bool("withdrawn")});
ALTER TABLE build_configurations ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0 CHECK (${bool("automatic")});
ALTER TABLE build_configurations ADD COLUMN last_successful_id INTEGER REFERENCES builds (id);
ALTER TABLE build_configurations ADD COLUMN last_successful_head INTEGER NOT NULL DEFAULT 0 CHECK (last_successful_head >= 0);
UPDATE build_configurations SET last_successful_id = (SELECT b.id FROM builds b
  WHERE b.configuration_id = build_configurations.id AND b.state = 'succeeded' AND b.package_removed_at IS NULL ORDER BY b.finished_at DESC, b.id DESC LIMIT 1)
  WHERE removed_at IS NULL;

CREATE TABLE build_heads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  configuration_id INTEGER NOT NULL REFERENCES build_configurations (id),
  branch TEXT NOT NULL CHECK (length(branch) BETWEEN 1 AND 255),
  revision TEXT NOT NULL CHECK ${hex("revision", 64)},
  observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
  build_id INTEGER NOT NULL REFERENCES builds (id)
) STRICT;
CREATE INDEX build_heads_by_configuration ON build_heads (configuration_id, id);
CREATE INDEX build_heads_by_build ON build_heads (build_id);
CREATE TRIGGER build_heads_no_delete BEFORE DELETE ON build_heads BEGIN SELECT RAISE(ABORT, 'observed heads are kept'); END;
CREATE TRIGGER build_heads_history BEFORE UPDATE ON build_heads
  WHEN NEW.id IS NOT OLD.id OR NEW.configuration_id IS NOT OLD.configuration_id OR NEW.branch IS NOT OLD.branch OR NEW.revision IS NOT OLD.revision OR NEW.observed_at IS NOT OLD.observed_at
  BEGIN SELECT RAISE(ABORT, 'an observed head does not change'); END;
`;

/**
 * Version 10 (owners set up builds; docs/builds.md): the repositories whose owners may do so, by
 * server key and repository id. Empty after the migration: nobody gets anything by an upgrade.
 * Withdrawing a permission deletes its row and changes no configuration.
 *
 * - `platforms`: the allowed ones by name, as a JSON list, so one that LoreHub learns later is not
 *   allowed by an older permission. `engine` likewise.
 * - `automatic`: targets added under it build every new head.
 */
const V10 = `
CREATE TABLE build_permissions (
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  -- As listed when the permission was given (display only).
  repository_name TEXT NOT NULL CHECK (length(repository_name) BETWEEN 1 AND 255),
  branch TEXT NOT NULL CHECK (length(branch) BETWEEN 1 AND 255),
  engine TEXT NOT NULL CHECK (length(engine) BETWEEN 1 AND 32),
  platforms TEXT NOT NULL CHECK (json_valid(platforms) AND json_type(platforms) = 'array' AND json_array_length(platforms) > 0),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  automatic INTEGER NOT NULL CHECK (${bool("automatic")}),
  allowed_at INTEGER NOT NULL CHECK (allowed_at >= 0),
  PRIMARY KEY (server, repository_id)
) STRICT;
`;

/** Every migration, in order. Released migrations are never edited (their checksum is recorded). */
export const MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({ version: 1, name: "jobs, attempts and history", sql: V1 }),
  Object.freeze({ version: 2, name: "runners and job hints", sql: V2 }),
  Object.freeze({ version: 3, name: "discovery checkpoints", sql: V3 }),
  Object.freeze({ version: 4, name: "principals and repository grants", sql: V4 }),
  Object.freeze({ version: 5, name: "repository grant roles", sql: V5 }),
  Object.freeze({ version: 6, name: "repository creators and provisioning intents", sql: V6 }),
  Object.freeze({ version: 7, name: "discovery enrollments", sql: V7 }),
  Object.freeze({ version: 8, name: "game builds", sql: V8 }),
  Object.freeze({ version: 9, name: "automatic game builds", sql: V9 }),
  Object.freeze({ version: 10, name: "owners set up builds", sql: V10 }),
]);

export const SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

const RECORD_TABLE = `CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version >= 1),
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT`;

function checkMigrationList(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new SchemaError(`migration ${i} has version ${m.version}; versions must be 1, 2, 3, …`);
  });
}

interface Recorded { version: number; name: string; checksum: string }

/**
 * The statistics tables `ANALYZE` (and `PRAGMA optimize`) may create: they hold statistics for the
 * query planner, not schema, and are compared by exact name (F048: a `LIKE 'sqlite_stat%'` filter
 * also matched names such as `sqliteXstat_payload`, because `_` is a LIKE wildcard). sqlite_stat2
 * and sqlite_stat3 are from older SQLite releases.
 */
export const STATISTICS_TABLES: readonly string[] = Object.freeze(["sqlite_stat1", "sqlite_stat2", "sqlite_stat3", "sqlite_stat4"]);

/** The schema objects of a database, in a comparable form, without the statistics tables. */
function schemaObjects(db: Database): string[] {
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  return rows
    .filter(r => !(r.type === "table" && STATISTICS_TABLES.includes(r.name)))
    .map(r => JSON.stringify([r.type, r.name, r.tbl_name, r.sql]));
}

/** The schema the first `version` migrations create, replayed once in memory and cached. */
const expectedCache = new WeakMap<readonly Migration[], Map<number, string[]>>();
function expectedSchema(migrations: readonly Migration[], version: number): string[] {
  let byVersion = expectedCache.get(migrations);
  if (!byVersion) expectedCache.set(migrations, byVersion = new Map());
  let objects = byVersion.get(version);
  if (!objects) {
    const { DatabaseSync } = loadSqlite();
    const mem = new DatabaseSync(":memory:");
    try {
      mem.exec(RECORD_TABLE);
      for (const m of migrations.slice(0, version)) mem.exec(m.sql);
      objects = schemaObjects(mem);
    } finally {
      mem.close();
    }
    byVersion.set(version, objects);
  }
  return objects;
}

/**
 * Reads the schema state without changing anything: `null` for an empty new file, else the
 * applied migrations. Refuses a file that is not a complete LoreHub job store: another
 * application, any schema object in an unmarked file (views included), a LoreHub mark without
 * migration records, records that do not match `migrations` (an edited migration, or a version
 * from a newer LoreHub), or a schema that differs from the one the recorded migrations create.
 */
export function inspectSchema(db: Database, migrations: readonly Migration[] = MIGRATIONS): Recorded[] | null {
  const appId = Number((db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id);
  const userVersion = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  const objects = schemaObjects(db);
  if (appId === 0 && userVersion === 0 && objects.length === 0) return null;
  if (appId !== APPLICATION_ID) {
    throw new SchemaError(appId === 0
      ? `not a LoreHub job store (no LoreHub application_id; ${objects.length} schema objects, user_version ${userVersion})`
      : `not a LoreHub job store (application_id ${appId})`);
  }
  if (!objects.some(o => o.startsWith('["table","schema_migrations",'))) throw new SchemaError("a LoreHub job store without its migration record");
  const recorded = db.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all() as unknown as Recorded[];
  if (recorded.length === 0) throw new SchemaError("an incomplete LoreHub job store: marked, but no migration is recorded");
  recorded.forEach((r, i) => {
    if (r.version !== i + 1) throw new SchemaError(`migration records are not 1…n (found ${r.version} at ${i + 1})`);
    const known = migrations[i];
    if (!known) throw new SchemaError(`schema version ${recorded.length} is newer than this LoreHub knows (${migrations.length}); there is no downgrade`);
    if (r.checksum !== checksum(known.sql)) throw new SchemaError(`migration ${r.version} (${r.name}) differs from the one applied to this database`);
  });
  const expected = expectedSchema(migrations, recorded.length);
  const missing = expected.filter(o => !objects.includes(o));
  const extra = objects.filter(o => !expected.includes(o));
  if (missing.length > 0 || extra.length > 0) {
    const name = (o: string) => { const [type, n] = JSON.parse(o) as string[]; return `${type} ${n}`; };
    throw new SchemaError(`the schema differs from the one migrations 1–${recorded.length} create (missing or changed: ${missing.map(name).join(", ") || "none"}; extra or changed: ${extra.map(name).join(", ") || "none"})`);
  }
  return recorded;
}

/** The schema version of an open job store (0 for an empty new file). Read-only. */
export function schemaVersion(db: Database, migrations: readonly Migration[] = MIGRATIONS): number {
  return inspectSchema(db, migrations)?.length ?? 0;
}

/**
 * Brings the database to the last migration, one transaction per migration. `now` is recorded
 * as `applied_at`. Returns the versions applied by this call. A database that is already up to
 * date is only read (no write lock), so opening a store never waits for another writer.
 */
export function migrate(db: Database, now: () => number, migrations: readonly Migration[] = MIGRATIONS): number[] {
  checkMigrationList(migrations);
  db.exec("BEGIN");
  try {
    const recorded = inspectSchema(db, migrations);
    db.exec("COMMIT");
    if (recorded?.length === migrations.length) return [];
  } catch (error) {
    rollback(db);
    throw error;
  }
  const applied: number[] = [];
  for (;;) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-read under the write lock: another process may have migrated meanwhile.
      const recorded = inspectSchema(db, migrations);
      const next = migrations[recorded?.length ?? 0];
      if (!next) {
        db.exec("COMMIT");
        return applied;
      }
      if (recorded === null) {
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
        db.exec(RECORD_TABLE);
      }
      db.exec(next.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(next.version, next.name, checksum(next.sql), now());
      db.exec("COMMIT");
      applied.push(next.version);
    } catch (error) {
      rollback(db);
      throw error;
    }
  }
}

/** ROLLBACK, tolerating "no transaction is active" (SQLite may have rolled back already, for example after an I/O error). */
export function rollback(db: Database): void {
  try {
    db.exec("ROLLBACK");
  } catch (error) {
    if (!/no transaction is active/.test(String((error as Error)?.message))) throw error;
  }
}
