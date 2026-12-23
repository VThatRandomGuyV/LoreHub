/**
 * Game builds in the job store's file (migration 8; docs/builds.md): the operator's build
 * configurations and every build. It shares the job store's connection, so the API stays the one
 * writer, and one backup covers both.
 *
 * Every method is one transaction. A build is held by the lease token of its claim: a caller
 * whose token no longer holds the build gets `null` and changes nothing, so an old builder can
 * never overwrite a newer run. Log and package files are the API's business, not this store's.
 */
import { isActive, parseRecipe, recipeKey, type BuildFailure, type BuildState, type InstalledEngines, type Recipe, type Trigger } from "@lorehub/builds";
import { tokenMatches, type Clock } from "@lorehub/jobs";
import { deepFreeze } from "./codec.ts";
import type { Database, StatementSync } from "./driver.ts";
import { connections } from "./internal.ts";
import { rollback } from "./schema.ts";
import type { SqliteJobStore } from "./sqlite-store.ts";

/** A configuration's name: part of a package's file name, so letters, digits, `.`, `_` and `-`. */
export const BUILD_CONFIGURATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);
const SERVER = HEX(16), REPOSITORY = HEX(32), REVISION = HEX(64);
const ROW_ID = /^[1-9][0-9]{0,15}$/;

export interface ConfigurationInput {
  /** Server key. */
  server: string;
  repositoryId: string;
  /** Display only. */
  repositoryName: string;
  name: string;
  /** The branch the operator trusts, as Lore spells it. */
  branch: string;
  recipe: Recipe;
  timeoutMs: number;
}

export interface BuildConfiguration extends ConfigurationInput {
  id: string;
  createdAt: number;
  updatedAt: number;
  removedAt: number | null;
}

export interface FinishedPackage { name: string; bytes: number; sha256: string }
export interface BuildPackage extends FinishedPackage {
  /** When retention removed the file; null while it can be downloaded. */
  removedAt: number | null;
}

export interface Build {
  id: string;
  configurationId: string;
  /** The configuration's name and the repository's name now (display only). */
  configurationName: string;
  repositoryName: string;
  server: string;
  repositoryId: string;
  revision: string;
  recipe: Recipe;
  recipeKey: string;
  timeoutMs: number;
  trigger: Trigger;
  retryOf: string | null;
  state: BuildState;
  cancelRequested: boolean;
  /** The builder's name; null while queued. */
  builder: string | null;
  phase: string | null;
  code: BuildFailure | null;
  summary: string | null;
  engineBuild: string | null;
  warnings: number | null;
  package: BuildPackage | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  leaseExpiresAt: number | null;
}

export interface ClaimOffer {
  /** The builder's record id. */
  builderId: string;
  servers: readonly string[];
  /** Null: every repository of those servers. */
  repositories: readonly string[] | null;
  engines: InstalledEngines;
  tokenHash: string;
  leaseMs: number;
  /** The most builds running at once, on all builders together. */
  concurrent: number;
}

/** A build the sweep ended, and the build it queued in its place, if any. */
export interface EndedBuild { build: Build; requeued: Build | null }

const SELECT = `SELECT b.*, c.name AS configuration_name, c.repository_name, r.name AS builder_name
  FROM builds b JOIN build_configurations c ON c.id = b.configuration_id LEFT JOIN runners r ON r.id = b.builder_id`;

export class SqliteBuildStore {
  readonly clock: Clock;
  readonly #db: Database;
  readonly #statements = new Map<string, StatementSync>();

  constructor(jobs: SqliteJobStore) {
    const db = connections.get(jobs);
    if (!db) throw new Error("the build store needs an open job store");
    this.#db = db;
    this.clock = jobs.clock;
  }

  // ----- configurations -----

  /** Adds the repository's configuration `name`, or replaces its settings. Builds already made keep theirs. */
  configure(input: ConfigurationInput): { configuration: BuildConfiguration; created: boolean } {
    if (!SERVER.test(input.server) || !REPOSITORY.test(input.repositoryId)) throw new TypeError("a build configuration needs a server key and a repository id");
    if (!BUILD_CONFIGURATION_NAME.test(input.name)) throw new TypeError("a build configuration's name is 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit");
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new TypeError("a build's time limit must be a positive number of milliseconds");
    const recipe = JSON.stringify(parseRecipe(input.recipe));
    return this.#write(now => {
      const current = this.#sql("SELECT id FROM build_configurations WHERE server = ? AND repository_id = ? AND name = ? AND removed_at IS NULL")
        .get(input.server, input.repositoryId, input.name) as { id: number } | undefined;
      const id = current?.id ?? Number(this.#sql(`INSERT INTO build_configurations (server, repository_id, repository_name, name, branch, recipe, timeout_ms, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.server, input.repositoryId, input.repositoryName, input.name, input.branch, recipe, input.timeoutMs, now, now).lastInsertRowid);
      if (current) {
        this.#sql("UPDATE build_configurations SET repository_name = ?, branch = ?, recipe = ?, timeout_ms = ?, updated_at = ? WHERE id = ?")
          .run(input.repositoryName, input.branch, recipe, input.timeoutMs, now, id);
      }
      return { configuration: this.#configuration(String(id))!, created: !current };
    });
  }

  /** The configurations in use, by repository and name; with `removed`, all of them. */
  configurations(removed = false): BuildConfiguration[] {
    return this.#read(() => this.#sql("SELECT * FROM build_configurations WHERE ?1 OR removed_at IS NULL ORDER BY server, repository_name, name, id")
      .all(removed ? 1 : 0).map(decodeConfiguration));
  }

  configuration(id: string): BuildConfiguration | null {
    return this.#read(() => this.#configuration(id));
  }

  /** Ends the opt-in: no new builds, queued ones are cancelled, and running ones are asked to stop. Null: no such configuration in use. */
  removeConfiguration(id: string): { configuration: BuildConfiguration; cancelled: Build[] } | null {
    return this.#write(now => {
      const current = this.#configuration(id);
      if (!current || current.removedAt !== null) return null;
      this.#sql("UPDATE build_configurations SET removed_at = ? WHERE id = ?").run(now, Number(id));
      const active = this.#sql("SELECT id FROM builds WHERE configuration_id = ? AND state IN ('queued', 'running')").all(Number(id)) as Array<{ id: number }>;
      return { configuration: this.#configuration(id)!, cancelled: active.map(b => this.#cancel(String(b.id), now)!) };
    });
  }

  // ----- queueing -----

  /**
   * Queues a build of `revision` with the configuration's recipe as it is now. When the same
   * build (same repository, revision and recipe) is queued or running, that one is returned
   * instead; `reuse` also returns one that succeeded and still has its package.
   */
  enqueue(input: { configurationId: string; revision: string; trigger: Trigger; retryOf?: string; reuse?: boolean }): { build: Build; created: boolean } | null {
    if (!REVISION.test(input.revision)) throw new TypeError("a build needs a full revision hash");
    return this.#write(now => {
      const c = this.#configuration(input.configurationId);
      if (!c || c.removedAt !== null) return null;
      const key = recipeKey(c.recipe);
      const same = this.#sql(`SELECT id FROM builds WHERE server = ?1 AND repository_id = ?2 AND revision = ?3 AND recipe_key = ?4
        AND (state IN ('queued', 'running') OR (?5 AND state = 'succeeded' AND package_removed_at IS NULL)) ORDER BY id DESC LIMIT 1`)
        .get(c.server, c.repositoryId, input.revision, key, input.reuse ? 1 : 0) as { id: number } | undefined;
      if (same) return { build: this.#get(String(same.id))!, created: false };
      return { build: this.#insert(now, c, { revision: input.revision, recipe: c.recipe, recipeKey: key, timeoutMs: c.timeoutMs, trigger: input.trigger, retryOf: input.retryOf ?? null }), created: true };
    });
  }

  get(id: string): Build | null {
    return this.#read(() => this.#get(id));
  }

  /** Newest first. */
  list(filter: { configurationId?: string; state?: BuildState; limit?: number } = {}): Build[] {
    return this.#read(() => this.#sql(`${SELECT} WHERE (?1 IS NULL OR b.configuration_id = ?1) AND (?2 IS NULL OR b.state = ?2) ORDER BY b.id DESC LIMIT ?3`)
      .all(filter.configurationId === undefined ? null : rowId(filter.configurationId) ?? 0, filter.state ?? null, filter.limit ?? -1).map(decodeBuild));
  }

  /** How many builds there are in each state that has any. */
  counts(): Partial<Record<BuildState, number>> {
    return this.#read(() => Object.fromEntries(this.#sql("SELECT state, count(*) AS n FROM builds GROUP BY state").all().map(r => [r.state, r.n])));
  }

  /** Cancels a queued build, or asks a running one to stop. An ended build stays as it is. Null: no such build. */
  cancel(id: string): Build | null {
    return this.#write(now => this.#cancel(id, now));
  }

  // ----- a builder's calls -----

  /** Gives the oldest queued build this builder can run to it; null when there is none, or enough builds run already. */
  claim(offer: ClaimOffer): Build | null {
    return this.#write(now => {
      const running = this.#sql("SELECT count(*) AS n FROM builds WHERE state = 'running'").get() as { n: number };
      if (running.n >= offer.concurrent) return null;
      const next = this.#sql(`SELECT b.id FROM builds b
        WHERE b.state = 'queued' AND b.server IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR b.repository_id IN (SELECT value FROM json_each(?2)))
          AND EXISTS (SELECT 1 FROM json_each(?3) e WHERE e.value = json_extract(b.recipe, '$.engine') || ' ' || json_extract(b.recipe, '$.engineVersion'))
        ORDER BY b.id LIMIT 1`)
        .get(JSON.stringify(offer.servers), offer.repositories === null ? null : JSON.stringify(offer.repositories), JSON.stringify(engineNames(offer.engines))) as { id: number } | undefined;
      if (!next) return null;
      this.#sql("UPDATE builds SET state = 'running', builder_id = ?, token_hash = ?, lease_expires_at = ?, started_at = ? WHERE id = ?")
        .run(offer.builderId, offer.tokenHash, now + offer.leaseMs, now, next.id);
      return this.#get(String(next.id));
    });
  }

  /** The running build this token holds, or null. */
  held(id: string, token: string): Build | null {
    return this.#read(() => (this.#holds(id, token) ? this.#get(id) : null));
  }

  /** Renews the lease and records the phase. Null: the token no longer holds the build. */
  heartbeat(id: string, token: string, phase: string | null, leaseMs: number): Build | null {
    return this.#write(now => {
      if (!this.#holds(id, token)) return null;
      this.#sql("UPDATE builds SET lease_expires_at = ?, phase = coalesce(?, phase) WHERE id = ?").run(now + leaseMs, phase, Number(id));
      return this.#get(id);
    });
  }

  /**
   * Ends a build whose package the caller has already put in place: `succeeded`, or `cancelled`
   * and without a package when it was asked to stop before this, however far it had come. The same
   * token's second call gets the ended build again. Null: the token does not hold the build, or it
   * ended another way.
   */
  succeed(id: string, token: string, result: { package: FinishedPackage; engineBuild: string; warnings: number }): Build | null {
    return this.#write(now => {
      if (!this.#holds(id, token)) {
        const ended = this.#endedBy(id, token);
        return ended?.state === "cancelled" || ended?.package?.sha256 === result.package.sha256 ? ended : null;
      }
      if (this.#get(id)!.cancelRequested) return this.#end(id, now, null);
      const p = result.package;
      this.#sql(`UPDATE builds SET state = 'succeeded', phase = NULL, finished_at = ?, engine_build = ?, warnings = ?, package_name = ?, package_bytes = ?, package_sha256 = ? WHERE id = ?`)
        .run(now, result.engineBuild, result.warnings, p.name, p.bytes, p.sha256, Number(id));
      return this.#get(id);
    });
  }

  /** Ends a build without a package: `cancelled` when it was asked to stop, whatever the builder says went wrong. */
  fail(id: string, token: string, result: { code: BuildFailure; summary: string | null; engineBuild: string | null }): Build | null {
    return this.#write(now => {
      if (!this.#holds(id, token)) {
        const ended = this.#endedBy(id, token);
        return ended && ended.state !== "succeeded" ? ended : null;
      }
      return this.#end(id, now, result);
    });
  }

  // ----- upkeep -----

  /**
   * Ends the running builds whose lease ran out (`builder_lost`) or that ran over their time
   * limit by more than `graceMs` (`timeout`). A lost build that was no requeue itself is queued
   * once more.
   */
  sweep(graceMs: number): EndedBuild[] {
    return this.#write(now => {
      const due = this.#sql("SELECT id, started_at + timeout_ms + ?1 <= ?2 AS late FROM builds WHERE state = 'running' AND (lease_expires_at <= ?2 OR started_at + timeout_ms + ?1 <= ?2)")
        .all(graceMs, now) as Array<{ id: number; late: number }>;
      return due.map(({ id, late }) => {
        const build = this.#end(String(id), now, { code: late ? "timeout" : "builder_lost", summary: null, engineBuild: null });
        const c = this.#configuration(build.configurationId)!;
        const again = build.code === "builder_lost" && build.trigger !== "requeue" && c.removedAt === null;
        return { build, requeued: again ? this.#insert(now, c, { ...build, trigger: "requeue", retryOf: build.id }) : null };
      });
    });
  }

  /** Gives every running build a full lease: the API was away, so no heartbeat could arrive. Returns how many. */
  renewLeases(leaseMs: number): number {
    return this.#write(now => Number(this.#sql("UPDATE builds SET lease_expires_at = max(lease_expires_at, ?) WHERE state = 'running'").run(now + leaseMs).changes));
  }

  /** The builds whose package is still kept, with whether their configuration is in use. */
  packages(): Array<{ build: Build; inUse: boolean }> {
    return this.#read(() => this.#sql(`${SELECT.replace("SELECT b.*", "SELECT b.*, c.removed_at IS NULL AS in_use")} WHERE b.state = 'succeeded' AND b.package_removed_at IS NULL ORDER BY b.id`)
      .all().map(row => ({ build: decodeBuild(row), inUse: row.in_use === 1 })));
  }

  /** Records that a build's package file is gone (or about to go). */
  packageRemoved(id: string): void {
    this.#write(now => {
      this.#sql("UPDATE builds SET package_removed_at = ? WHERE id = ? AND state = 'succeeded' AND package_removed_at IS NULL").run(now, Number(id));
    });
  }

  // ----- rows -----

  #configuration(id: string): BuildConfiguration | null {
    const row = this.#sql("SELECT * FROM build_configurations WHERE id = ?").get(rowId(id) ?? 0);
    return row ? decodeConfiguration(row) : null;
  }

  #get(id: string): Build | null {
    const row = this.#sql(`${SELECT} WHERE b.id = ?`).get(rowId(id) ?? 0);
    return row ? decodeBuild(row) : null;
  }

  #insert(now: number, c: BuildConfiguration, run: Pick<Build, "revision" | "recipe" | "recipeKey" | "timeoutMs" | "trigger" | "retryOf">): Build {
    const { lastInsertRowid } = this.#sql(`INSERT INTO builds (configuration_id, server, repository_id, revision, recipe, recipe_key, timeout_ms, trigger, retry_of, state, cancel_requested, queued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)`)
      .run(Number(c.id), c.server, c.repositoryId, run.revision, JSON.stringify(run.recipe), run.recipeKey, run.timeoutMs, run.trigger, run.retryOf === null ? null : Number(run.retryOf), now);
    return this.#get(String(lastInsertRowid))!;
  }

  #tokenIs(id: string, token: string): boolean {
    const row = this.#sql("SELECT token_hash FROM builds WHERE id = ?").get(rowId(id) ?? 0) as { token_hash: string | null } | undefined;
    return tokenMatches(token, row?.token_hash ?? "");
  }

  /** Whether the token holds the build now. A lease that ran out still holds until the sweep ends it. */
  #holds(id: string, token: string): boolean {
    return this.#tokenIs(id, token) && this.#get(id)!.state === "running";
  }

  #endedBy(id: string, token: string): Build | null {
    return this.#tokenIs(id, token) ? this.#get(id) : null;
  }

  #cancel(id: string, now: number): Build | null {
    const build = this.#get(id);
    if (!build || !isActive(build.state)) return build;
    this.#sql("UPDATE builds SET cancel_requested = 1 WHERE id = ?").run(Number(id));
    return build.state === "queued" ? this.#end(id, now, null) : this.#get(id);
  }

  /** Ends an active build: `cancelled` when that was asked for, otherwise `failed` with the result's code. */
  #end(id: string, now: number, result: { code: BuildFailure; summary: string | null; engineBuild: string | null } | null): Build {
    const failed = this.#get(id)!.cancelRequested ? null : result;
    this.#sql("UPDATE builds SET state = ?, code = ?, summary = ?, engine_build = ?, finished_at = ? WHERE id = ?")
      .run(failed ? "failed" : "cancelled", failed?.code ?? null, failed?.summary || null, result?.engineBuild || null, now, Number(id));
    return this.#get(id)!;
  }

  #sql(sql: string): StatementSync {
    let s = this.#statements.get(sql);
    if (!s) this.#statements.set(sql, s = this.#db.prepare(sql));
    return s;
  }

  #write<T>(body: (now: number) => T): T {
    return this.#transaction("BEGIN IMMEDIATE", body);
  }

  #read<T>(body: () => T): T {
    return this.#transaction("BEGIN", body);
  }

  #transaction<T>(begin: string, body: (now: number) => T): T {
    this.#db.exec(begin);
    try {
      const out = body(this.clock.now());
      this.#db.exec("COMMIT");
      return out;
    } catch (error) {
      rollback(this.#db);
      throw error;
    }
  }
}

/** A row id as the API writes it; anything else names no row. */
function rowId(id: string): number | null {
  return typeof id === "string" && ROW_ID.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : null;
}

/** `godot 4.8`, one string per installed engine version. */
export const engineNames = (engines: InstalledEngines): string[] => Object.entries(engines).flatMap(([engine, versions]) => (versions ?? []).map(v => `${engine} ${v}`));

function decodeConfiguration(row: Record<string, unknown>): BuildConfiguration {
  return deepFreeze({
    id: String(row.id), server: row.server as string, repositoryId: row.repository_id as string, repositoryName: row.repository_name as string,
    name: row.name as string, branch: row.branch as string, recipe: parseRecipe(JSON.parse(row.recipe as string)), timeoutMs: row.timeout_ms as number,
    createdAt: row.created_at as number, updatedAt: row.updated_at as number, removedAt: row.removed_at as number | null,
  });
}

function decodeBuild(row: Record<string, unknown>): Build {
  const state = row.state as BuildState;
  return deepFreeze({
    id: String(row.id), configurationId: String(row.configuration_id), configurationName: row.configuration_name as string, repositoryName: row.repository_name as string,
    server: row.server as string, repositoryId: row.repository_id as string, revision: row.revision as string,
    recipe: parseRecipe(JSON.parse(row.recipe as string)), recipeKey: row.recipe_key as string, timeoutMs: row.timeout_ms as number,
    trigger: row.trigger as Trigger, retryOf: row.retry_of === null ? null : String(row.retry_of),
    state, cancelRequested: row.cancel_requested === 1, builder: row.builder_name as string | null, phase: row.phase as string | null,
    code: row.code as BuildFailure | null, summary: row.summary as string | null, engineBuild: row.engine_build as string | null, warnings: row.warnings as number | null,
    package: row.package_name === null ? null : {
      name: row.package_name as string, bytes: row.package_bytes as number, sha256: row.package_sha256 as string, removedAt: row.package_removed_at as number | null,
    },
    queuedAt: row.queued_at as number, startedAt: row.started_at as number | null, finishedAt: row.finished_at as number | null,
    leaseExpiresAt: state === "running" ? row.lease_expires_at as number : null,
  });
}
