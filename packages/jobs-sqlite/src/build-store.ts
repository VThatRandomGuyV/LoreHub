/**
 * Game builds in the job store's file (migrations 8 to 10; docs/builds.md): the build
 * configurations, every build, the branch heads discovery saw, and whose owners may configure
 * builds. It shares the job store's connection, so the API stays the one writer, and one backup covers both.
 *
 * Every method is one transaction. A build is held by the lease token of its claim: a caller
 * whose token no longer holds the build gets `null` and changes nothing, so an old builder can
 * never overwrite a newer run. Log and package files are the API's business, not this store's.
 */
import { PLATFORMS, isActive, parseRecipe, recipeKey, type BuildFailure, type Engine, type BuildState, type InstalledEngines, type Recipe, type Trigger } from "@lorehub/builds";
import { tokenMatches, type Clock } from "@lorehub/jobs";
import { ownerSetup, type BuildPermission, type OwnerSetup } from "./build-setup.ts";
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
  /** Whether discovery follows the branch and queues its new heads. */
  automatic: boolean;
  createdAt: number;
  updatedAt: number;
  removedAt: number | null;
}

/** The revision discovery saw last on a configuration's branch, and the build that answers for it. */
export interface BuildHead { branch: string; revision: string; observedAt: number; buildId: string }

/** What an observation changed. `created` is false when a build that was there already answers for the head. */
export interface Observation { build: Build; created: boolean; skipped: Build[] }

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
  /** Only discovery asked for it: a newer head skips it while it waits. */
  skippable: boolean;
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

/** A repository by its server key and its id. */
export interface BuildRepository { server: string; repositoryId: string }

/** An owner's change: another recipe for the target `id`, or with null a new target for the recipe's platform. */
export interface OwnerChange extends BuildRepository {
  /** For a new target (display only). */
  repositoryName: string;
  /** The `OwnerSetup.version` the owner saw. */
  version: string;
  id: string | null;
  recipe: Recipe;
}

/** A build the sweep ended, and the build it queued in its place, if any. */
export interface EndedBuild { build: Build; requeued: Build | null }

const SELECT = `SELECT b.*, c.name AS configuration_name, c.repository_name, r.name AS builder_name
  FROM builds b JOIN build_configurations c ON c.id = b.configuration_id LEFT JOIN runners r ON r.id = b.builder_id`;

/**
 * SQL: whether build `b` is one of configuration `c`: its own, or another configuration's build of
 * a revision that was a head of `c` too, with the recipe `c` has or had for that head.
 */
const COUNTS_FOR = `(b.configuration_id = c.id OR (b.server = c.server AND b.repository_id = c.repository_id AND EXISTS (
  SELECT 1 FROM build_heads h JOIN builds l ON l.id = h.build_id WHERE h.configuration_id = c.id AND h.revision = b.revision AND (l.recipe_key = b.recipe_key OR c.recipe = b.recipe))))`;

/**
 * SQL: whether build `b` is what building its revision for configuration `c` gives: also another
 * configuration's build with the recipe `c` has now, which `enqueue` would reuse.
 */
const SAME_FOR = `(${COUNTS_FOR} OR (b.server = c.server AND b.repository_id = c.repository_id AND b.recipe = c.recipe))`;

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

  /**
   * Ends the opt-in: no new builds, its queued ones are cancelled, and its running ones are asked
   * to stop. Builds of other configurations that waited only for its head are skipped. Null: no
   * such configuration in use.
   */
  removeConfiguration(id: string): { configuration: BuildConfiguration; cancelled: Build[]; skipped: Build[] } | null {
    return this.#write(now => {
      const current = this.#configuration(id);
      if (!current || current.removedAt !== null) return null;
      this.#sql("UPDATE build_configurations SET removed_at = ? WHERE id = ?").run(now, Number(id));
      const active = this.#sql("SELECT id FROM builds WHERE configuration_id = ? AND state IN ('queued', 'running')").all(Number(id)) as Array<{ id: number }>;
      this.#sql("UPDATE builds SET withdrawn = 1 WHERE configuration_id = ? AND state IN ('queued', 'running') AND cancel_requested = 0").run(Number(id));
      const cancelled = active.map(b => this.#cancel(String(b.id), now)!);
      return { configuration: this.#configuration(id)!, cancelled, skipped: this.#skipSuperseded(id, now) };
    });
  }

  /** Turns automatic builds on or off. Builds that wait or run stay. Null: no such configuration in use. */
  setAutomatic(id: string, on: boolean): BuildConfiguration | null {
    return this.#write(now => {
      this.#sql("UPDATE build_configurations SET automatic = ?, updated_at = ? WHERE id = ? AND removed_at IS NULL AND automatic <> ?").run(on ? 1 : 0, now, rowId(id) ?? 0, on ? 1 : 0);
      const c = this.#configuration(id);
      return c?.removedAt === null ? c : null;
    });
  }

  // ----- what owners may configure -----

  /** Lets the repository's owners set up builds within these bounds, in place of any earlier ones. */
  allowOwners(input: Omit<BuildPermission, "allowedAt">): BuildPermission {
    if (!SERVER.test(input.server) || !REPOSITORY.test(input.repositoryId)) throw new TypeError("a permission needs a server key and a repository id");
    const platforms = PLATFORMS.filter(p => input.platforms.includes(p));
    if (platforms.length === 0 || platforms.length !== input.platforms.length) throw new TypeError("a permission needs platforms, each once");
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new TypeError("a build's time limit must be a positive number of milliseconds");
    return this.#write(now => {
      this.#sql(`INSERT OR REPLACE INTO build_permissions (server, repository_id, repository_name, branch, engine, platforms, timeout_ms, automatic, allowed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.server, input.repositoryId, input.repositoryName, input.branch, input.engine, JSON.stringify(platforms), input.timeoutMs, input.automatic ? 1 : 0, now);
      return this.#permission(input)!;
    });
  }

  /** Ends the permission. Every configuration stays as it is. False: there was none. */
  disallowOwners({ server, repositoryId }: BuildRepository): boolean {
    return this.#write(() => this.#sql("DELETE FROM build_permissions WHERE server = ? AND repository_id = ?").run(server, repositoryId).changes === 1);
  }

  permissions(): BuildPermission[] {
    return this.#read(() => this.#sql("SELECT * FROM build_permissions ORDER BY server, repository_name, repository_id").all().map(decodePermission));
  }

  /** What the repository's owners may set up now. Null: nothing, the operator didn't allow it. */
  ownerSetup(repository: BuildRepository): OwnerSetup | null {
    return this.#read(() => this.#ownerSetup(repository));
  }

  /**
   * Writes an owner's change, if the rule in build-setup.ts allows it now and nothing has changed
   * since the owner looked (`changed`). It gives a target another recipe for the same engine and
   * platform, or adds one with the permission's branch, time limit and switch. Of a target that is
   * there, only the recipe changes: its name, branch, time limit, switch, builds and packages stay.
   */
  configureAsOwner(change: OwnerChange): { configuration: BuildConfiguration; created: boolean } | "not_allowed" | "changed" {
    const wanted = parseRecipe(change.recipe), recipe = JSON.stringify(wanted);
    return this.#write(now => {
      const setup = this.#ownerSetup(change);
      if (!setup) return "not_allowed";
      if (setup.version !== change.version) return "changed";
      const { permission: p, addable, editable } = setup;
      if (wanted.engine !== p.engine) return "not_allowed";
      if (change.id !== null) {
        const current = editable.find(c => c.id === change.id);
        if (!current || current.recipe.platform !== wanted.platform) return "not_allowed";
        if (JSON.stringify(current.recipe) !== recipe) this.#sql("UPDATE build_configurations SET recipe = ?, updated_at = ? WHERE id = ?").run(recipe, now, Number(current.id));
        return { configuration: this.#configuration(current.id)!, created: false };
      }
      if (!addable.includes(wanted.platform)) return "not_allowed";
      const { lastInsertRowid } = this.#sql(`INSERT INTO build_configurations (server, repository_id, repository_name, name, branch, recipe, timeout_ms, automatic, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.server, p.repositoryId, change.repositoryName, wanted.platform, p.branch, recipe, p.timeoutMs, p.automatic ? 1 : 0, now, now);
      return { configuration: this.#configuration(String(lastInsertRowid))!, created: true };
    });
  }

  /** The head discovery saw last, or null before the first one. */
  head(configurationId: string): BuildHead | null {
    return this.#read(() => this.#head(configurationId));
  }

  // ----- queueing -----

  /**
   * Queues a build of `revision` with the configuration's recipe as it is now. When the same
   * build (same repository, revision and recipe) is queued or running, that one is returned
   * instead; `reuse` also returns one that succeeded and still has its package. Somebody asked
   * for the build either way, so a newer head no longer skips it.
   */
  enqueue(input: { configurationId: string; revision: string; trigger: "manual" | "retry"; retryOf?: string; reuse?: boolean }): { build: Build; created: boolean } | null {
    if (!REVISION.test(input.revision)) throw new TypeError("a build needs a full revision hash");
    return this.#write(now => {
      const c = this.#configuration(input.configurationId);
      if (!c || c.removedAt !== null) return null;
      const same = this.#same(c, input.revision, input.reuse ?? false);
      if (same) {
        this.#sql("UPDATE builds SET skippable = 0 WHERE id = ? AND skippable = 1 AND finished_at IS NULL").run(Number(same.id));
        return { build: this.#get(same.id)!, created: false };
      }
      return { build: this.#queue(now, c, input.revision, { trigger: input.trigger, retryOf: input.retryOf ?? null, skippable: false }), created: true };
    });
  }

  /**
   * Records that discovery saw `branch` of an automatic configuration at `revision`, and decides in
   * the same transaction what that means. The revision it was at already changes nothing, however
   * its build ended. Another one is a new head, even if the branch was there before:
   *
   * - The same build that is queued, running, or succeeded with an `available` package answers for
   *   it; otherwise one is queued.
   * - Builds that wait only for this configuration's earlier heads are skipped. One that somebody
   *   asked for stays, and so does one that is still the newest head of another configuration.
   *
   * Null: nothing recorded, because the configuration is no longer automatic or no longer follows
   * this branch, or because nothing is new.
   */
  observe(input: { configurationId: string; branch: string; revision: string }, available: (build: Build) => boolean): Observation | null {
    if (!REVISION.test(input.revision)) throw new TypeError("a branch head is a full revision hash");
    return this.#write(now => {
      const c = this.#configuration(input.configurationId);
      if (!c || c.removedAt !== null || !c.automatic || c.branch !== input.branch) return null;
      const last = this.#head(c.id), same = last?.revision === input.revision;
      if (same && !this.#withdrawn(last!.buildId)) return null;

      const found = this.#same(c, input.revision, true);
      const reused = found && (isActive(found.state) || available(found)) ? found : null;
      const build = reused ?? this.#queue(now, c, input.revision, { trigger: "automatic", retryOf: null, skippable: true });
      if (same) this.#sql("UPDATE build_heads SET build_id = ?1 WHERE configuration_id = ?2 AND id = (SELECT max(id) FROM build_heads WHERE configuration_id = ?2)").run(Number(build.id), Number(c.id));
      else this.#sql("INSERT INTO build_heads (configuration_id, branch, revision, observed_at, build_id) VALUES (?, ?, ?, ?, ?)").run(Number(c.id), input.branch, input.revision, now, Number(build.id));

      // The branch may be back at a revision whose package is still there, also one of an earlier recipe.
      const kept = this.#sql(`SELECT b.id FROM builds b JOIN build_configurations c ON c.id = ?2 WHERE b.revision = ?3 AND b.state = 'succeeded' AND b.package_removed_at IS NULL AND ${COUNTS_FOR}
        ORDER BY b.id = ?1 DESC, b.finished_at DESC, b.id DESC`).all(Number(build.id), Number(c.id), input.revision).map(r => this.#get(String(r.id))!).find(available);
      if (kept) this.#succeeded(Number(c.id), kept);
      return { build, created: reused === null, skipped: this.#skipSuperseded(c.id, now) };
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

  /** One repository's builds, newest first; with `before`, those older than that build. */
  ofRepository(repository: BuildRepository, page: { before?: string; limit: number }): Build[] {
    return this.#read(() => this.#sql(`${SELECT} WHERE b.server = ?1 AND b.repository_id = ?2 AND (?3 IS NULL OR b.id < ?3) ORDER BY b.id DESC LIMIT ?4`)
      .all(repository.server, repository.repositoryId, page.before === undefined ? null : rowId(page.before) ?? 0, page.limit).map(decodeBuild));
  }

  /**
   * For each configuration in use of a repository, the build that says how it is: its newest one
   * that ran or still will. One that was cancelled or skipped counts only when there is no other.
   * With `revision`, among the builds of that revision, and first among those with the recipe the
   * configuration has now: the others say how the revision was built for what it used to be.
   */
  newest(repository: BuildRepository, revision?: string): Map<string, Build> {
    return this.#read(() => new Map((this.#sql(`SELECT configuration, build FROM (
        SELECT c.id AS configuration, b.id AS build, row_number() OVER (PARTITION BY c.id ORDER BY b.state IN ('cancelled', 'skipped'), ${revision === undefined ? "" : "b.recipe <> c.recipe, "}b.id DESC) AS place
        FROM build_configurations c JOIN builds b ON b.server = c.server AND b.repository_id = c.repository_id
        WHERE c.server = ?1 AND c.repository_id = ?2 AND c.removed_at IS NULL AND ${revision === undefined ? COUNTS_FOR : `b.revision = ?3 AND ${SAME_FOR}`}) WHERE place = 1`)
      .all(repository.server, repository.repositoryId, ...(revision === undefined ? [] : [revision])) as Array<{ configuration: number; build: number }>)
      .map(r => [String(r.configuration), this.#get(String(r.build))!])));
  }

  /** The revisions a configuration was built successfully from, the newest build first, each with its newest build's id. `except` leaves one build out. */
  successes(configurationId: string, except?: string): Map<string, string> {
    return this.#read(() => new Map((this.#sql(`SELECT b.revision, max(b.id) AS build FROM build_configurations c JOIN builds b ON b.server = c.server AND b.repository_id = c.repository_id
        WHERE c.id = ?1 AND b.state = 'succeeded' AND b.id <> ?2 AND ${SAME_FOR} GROUP BY b.revision ORDER BY build DESC`)
      .all(rowId(configurationId) ?? 0, except === undefined ? 0 : rowId(except) ?? 0) as Array<{ revision: string; build: number }>).map(r => [r.revision, String(r.build)])));
  }

  /** How many builds there are in each state that has any. */
  counts(): Partial<Record<BuildState, number>> {
    return this.#read(() => Object.fromEntries(this.#sql("SELECT state, count(*) AS n FROM builds GROUP BY state").all().map(r => [r.state, r.n])));
  }

  /** Cancels a queued build, or asks a running one to stop. An ended build stays as it is. Null: no such build. */
  cancel(id: string): Build | null {
    return this.#write(now => {
      this.#sql("UPDATE builds SET withdrawn = 0 WHERE id = ? AND withdrawn = 1 AND finished_at IS NULL").run(rowId(id) ?? 0); // from now on it is stopped on purpose
      return this.#cancel(id, now);
    });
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
      const build = this.#get(id)!;
      const concerned = this.#sql(`SELECT c.id FROM build_configurations c JOIN builds b ON b.id = ? WHERE c.removed_at IS NULL AND ${COUNTS_FOR}`).all(Number(id)) as Array<{ id: number }>;
      for (const c of concerned) this.#succeeded(c.id, build);
      return build;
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
   * once more, unless only discovery asked for it and the branch has moved on since.
   */
  sweep(graceMs: number): EndedBuild[] {
    return this.#write(now => {
      const due = this.#sql("SELECT id, started_at + timeout_ms + ?1 <= ?2 AS late FROM builds WHERE state = 'running' AND (lease_expires_at <= ?2 OR started_at + timeout_ms + ?1 <= ?2)")
        .all(graceMs, now) as Array<{ id: number; late: number }>;
      return due.map(({ id, late }) => {
        const build = this.#end(String(id), now, { code: late ? "timeout" : "builder_lost", summary: null, engineBuild: null });
        const c = this.#configuration(build.configurationId)!;
        const again = build.code === "builder_lost" && build.trigger !== "requeue" && c.removedAt === null && (!build.skippable || this.#wanted(id));
        if (!again) return { build, requeued: null };
        const requeued = this.#insert(now, c, { ...build, trigger: "requeue", retryOf: build.id });
        this.#sql("UPDATE build_heads SET build_id = ? WHERE build_id = ?").run(Number(requeued.id), id);
        return { build, requeued };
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

  /**
   * For each configuration in use, the builds that can be its last successful one, best first: the
   * one recorded as that, then (should its file be missing) the others by head and by their end.
   * For an automatic configuration, only builds of its heads are among the others.
   */
  lastSuccessful(): Map<string, Build[]> {
    return this.#read(() => {
      const found = new Map<string, Build[]>();
      const rows = this.#sql(`SELECT c.id AS configuration, b.id AS build, (SELECT max(h.id) FROM build_heads h WHERE h.configuration_id = c.id AND h.revision = b.revision) AS head
        FROM builds b CROSS JOIN build_configurations c ON c.server = b.server AND c.repository_id = b.repository_id
        WHERE b.state = 'succeeded' AND b.package_removed_at IS NULL AND c.removed_at IS NULL
          AND (b.id = c.last_successful_id OR ((c.automatic = 0 OR head IS NOT NULL) AND ${COUNTS_FOR}))
        ORDER BY c.id, b.id = c.last_successful_id DESC, coalesce(head, 0) DESC, b.finished_at DESC, b.id DESC`).all() as Array<{ configuration: number; build: number }>;
      for (const { configuration, build } of rows) {
        const id = String(configuration);
        found.set(id, [...found.get(id) ?? [], this.#get(String(build))!]);
      }
      return found;
    });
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

  #permission({ server, repositoryId }: BuildRepository): BuildPermission | null {
    const row = this.#sql("SELECT * FROM build_permissions WHERE server = ? AND repository_id = ?").get(server, repositoryId);
    return row ? decodePermission(row) : null;
  }

  #ownerSetup(repository: BuildRepository): OwnerSetup | null {
    const permission = this.#permission(repository);
    return permission && ownerSetup(permission, this.#sql("SELECT * FROM build_configurations WHERE server = ? AND repository_id = ? AND removed_at IS NULL ORDER BY id")
      .all(repository.server, repository.repositoryId).map(decodeConfiguration));
  }

  #get(id: string): Build | null {
    const row = this.#sql(`${SELECT} WHERE b.id = ?`).get(rowId(id) ?? 0);
    return row ? decodeBuild(row) : null;
  }

  /** The build of this revision with the configuration's recipe that is queued or running; with `reuse` also one that succeeded and has its package. */
  #same(c: BuildConfiguration, revision: string, reuse: boolean): Build | null {
    const row = this.#sql(`SELECT id FROM builds WHERE server = ?1 AND repository_id = ?2 AND revision = ?3 AND recipe_key = ?4
      AND (state IN ('queued', 'running') OR (?5 AND state = 'succeeded' AND package_removed_at IS NULL)) ORDER BY id DESC LIMIT 1`)
      .get(c.server, c.repositoryId, revision, recipeKey(c.recipe), reuse ? 1 : 0) as { id: number } | undefined;
    return row ? this.#get(String(row.id)) : null;
  }

  /** Queues `revision` with the configuration's settings as they are now. */
  #queue(now: number, c: BuildConfiguration, revision: string, why: Pick<Build, "trigger" | "retryOf" | "skippable">): Build {
    return this.#insert(now, c, { revision, recipe: c.recipe, recipeKey: recipeKey(c.recipe), timeoutMs: c.timeoutMs, ...why });
  }

  #insert(now: number, c: BuildConfiguration, run: Pick<Build, "revision" | "recipe" | "recipeKey" | "timeoutMs" | "trigger" | "retryOf" | "skippable">): Build {
    const { lastInsertRowid } = this.#sql(`INSERT INTO builds (configuration_id, server, repository_id, revision, recipe, recipe_key, timeout_ms, trigger, retry_of, skippable, state, cancel_requested, queued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)`)
      .run(Number(c.id), c.server, c.repositoryId, run.revision, JSON.stringify(run.recipe), run.recipeKey, run.timeoutMs, run.trigger, run.retryOf === null ? null : Number(run.retryOf), run.skippable ? 1 : 0, now);
    return this.#get(String(lastInsertRowid))!;
  }

  #head(configurationId: string): BuildHead | null {
    const row = this.#sql("SELECT * FROM build_heads WHERE configuration_id = ? ORDER BY id DESC LIMIT 1").get(rowId(configurationId) ?? 0);
    return row ? deepFreeze({ branch: row.branch as string, revision: row.revision as string, observedAt: row.observed_at as number, buildId: String(row.build_id) }) : null;
  }

  /** Whether the build answers for the newest head of any configuration in use. */
  #wanted(id: number): boolean {
    return this.#sql(`SELECT 1 FROM build_heads h JOIN build_configurations c ON c.id = h.configuration_id
      WHERE h.build_id = ? AND c.removed_at IS NULL AND h.id = (SELECT max(id) FROM build_heads WHERE configuration_id = c.id)`).get(id) !== undefined;
  }

  /** Whether the build ended only because the configuration it belonged to was removed. */
  #withdrawn(id: string): boolean {
    return this.#sql("SELECT 1 FROM builds WHERE id = ? AND state = 'cancelled' AND withdrawn = 1").get(Number(id)) !== undefined;
  }

  /**
   * Skips the builds that waited for a head of this configuration, that only discovery asked for,
   * and that no configuration's newest head needs any more.
   */
  #skipSuperseded(configurationId: string, now: number): Build[] {
    const waiting = this.#sql("SELECT id FROM builds b WHERE state = 'queued' AND skippable = 1 AND EXISTS (SELECT 1 FROM build_heads h WHERE h.build_id = b.id AND h.configuration_id = ?) ORDER BY id")
      .all(Number(configurationId)) as Array<{ id: number }>;
    return waiting.filter(b => !this.#wanted(b.id)).map(({ id }) => {
      // Discovery queued it for a head of its own configuration, which has a newer one by now.
      const newer = this.#head(this.#get(String(id))!.configurationId)!.revision;
      this.#sql("UPDATE builds SET state = 'skipped', summary = ?, finished_at = ? WHERE id = ?").run(`Superseded by revision ${newer}.`, now, id);
      return this.#get(String(id))!;
    });
  }

  /**
   * Makes a success the configuration's last successful build if it should be: not one of an
   * earlier head than the present one's, and for an automatic configuration not one of a revision
   * that was never seen as a head. Two successes of one head: the later one.
   */
  #succeeded(configurationId: number, build: Build): void {
    const c = this.#sql("SELECT c.automatic, c.last_successful_head AS head, b.revision FROM build_configurations c LEFT JOIN builds b ON b.id = c.last_successful_id WHERE c.id = ?")
      .get(configurationId) as { automatic: number; head: number; revision: string | null };
    const { own, newest } = this.#sql("SELECT max(CASE WHEN revision = ?2 THEN id END) AS own, coalesce(max(id), 0) AS newest FROM build_heads WHERE configuration_id = ?1")
      .get(configurationId, build.revision) as { own: number | null; newest: number };
    if (own === null ? c.automatic === 1 : own < c.head || (own === c.head && c.revision !== build.revision)) return;
    this.#sql("UPDATE build_configurations SET last_successful_id = ?, last_successful_head = ? WHERE id = ?").run(Number(build.id), own ?? newest, configurationId);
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
    automatic: row.automatic === 1, createdAt: row.created_at as number, updatedAt: row.updated_at as number, removedAt: row.removed_at as number | null,
  });
}

function decodePermission(row: Record<string, unknown>): BuildPermission {
  const platforms = JSON.parse(row.platforms as string) as string[];
  return deepFreeze({
    server: row.server as string, repositoryId: row.repository_id as string, repositoryName: row.repository_name as string, branch: row.branch as string,
    engine: row.engine as Engine, platforms: PLATFORMS.filter(p => platforms.includes(p)), timeoutMs: row.timeout_ms as number, automatic: row.automatic === 1, allowedAt: row.allowed_at as number,
  });
}

function decodeBuild(row: Record<string, unknown>): Build {
  const state = row.state as BuildState;
  return deepFreeze({
    id: String(row.id), configurationId: String(row.configuration_id), configurationName: row.configuration_name as string, repositoryName: row.repository_name as string,
    server: row.server as string, repositoryId: row.repository_id as string, revision: row.revision as string,
    recipe: parseRecipe(JSON.parse(row.recipe as string)), recipeKey: row.recipe_key as string, timeoutMs: row.timeout_ms as number,
    trigger: row.trigger as Trigger, skippable: row.skippable === 1, retryOf: row.retry_of === null ? null : String(row.retry_of),
    state, cancelRequested: row.cancel_requested === 1, builder: row.builder_name as string | null, phase: row.phase as string | null,
    code: row.code as BuildFailure | null, summary: row.summary as string | null, engineBuild: row.engine_build as string | null, warnings: row.warnings as number | null,
    package: row.package_name === null ? null : {
      name: row.package_name as string, bytes: row.package_bytes as number, sha256: row.package_sha256 as string, removedAt: row.package_removed_at as number | null,
    },
    queuedAt: row.queued_at as number, startedAt: row.started_at as number | null, finishedAt: row.finished_at as number | null,
    leaseExpiresAt: state === "running" ? row.lease_expires_at as number : null,
  });
}
