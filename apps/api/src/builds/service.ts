/**
 * Game builds in the API (docs/builds.md): what may be built, the queue, what a builder may do
 * with a build it holds, and which packages are kept. The API never runs a build: a builder, a
 * separate process, claims it through the builder listener.
 *
 * Builds share the job store's file and nothing else with report processing. A failed report
 * does not stop a build, and a build is never part of a report.
 */
import { randomBytes } from "node:crypto";
import {
  BUILD_FAILURES, LEASE_MS, MAX_LOG_BYTES, SKIPPED, isActive, isBuildFailure, planRetention, plainText, summaryText,
  type ClaimAnswer, type ClaimRequest, type Engine, type FailureRequest, type InstalledEngines, type ResultRequest,
} from "@lorehub/builds";
import { hashToken } from "@lorehub/jobs";
import { SqliteBuildStore, type Build, type BuildConfiguration, type BuildRepository, type ConfigurationInput, type RunnerRecord, type SqliteJobStore } from "@lorehub/jobs-sqlite";
import { BuildFiles, type FileKind } from "./files.ts";

export interface BuildLimits {
  /** Builds running at once, on all builders together. */
  concurrent: number;
  maxPackageBytes: number;
  /** All kept packages together. */
  maxStoredBytes: number;
  /** Packages kept per configuration. */
  keepPackages: number;
}

/** How long the API lets a build run past its time limit before it ends it itself: the builder ends it first. */
export const TIMEOUT_GRACE_MS = 2 * 60_000;
const SWEEP_MS = 15_000;
/** A builder that asked for work this recently is connected. */
const SEEN_MS = 30_000;
/** Logs are kept for this many builds; the build records stay. */
export const KEPT_LOGS = 200;
/** The key of `files.exclusive` for what all builds share: the room for their packages. */
const STORAGE = "storage";

/** A refusal with the HTTP status and code both listeners answer with. */
export class BuildRefused extends Error {
  readonly status: number;
  readonly code: string;
  /** Bytes received so far, for a part sent at the wrong offset. */
  readonly size?: number;
  constructor(status: number, code: string, message: string, size?: number) {
    super(message);
    this.name = "BuildRefused";
    this.status = status;
    this.code = code;
    if (size !== undefined) this.size = size;
  }
}

const stale = () => new BuildRefused(409, "stale", "this build is no longer this builder's");
const storageFull = () => new BuildRefused(507, "storage_full", "there is no room for this package within the configured limits");

export type Log = (level: "info" | "warn" | "error", fields: Record<string, unknown>, message: string) => void;

export interface BuildsOptions {
  /** The builds directory (absolute). */
  dir: string;
  limits: BuildLimits;
  jobs: SqliteJobStore;
  log: Log;
}

/** A builder's scope is its record's; what it can run is what it said when it last asked for work. */
interface SeenBuilder { name: string; at: number; engines: InstalledEngines; servers: string[]; repositories: readonly string[] | null }

/** Why a queued build has not started: no connected builder can and may run it, or enough builds run already. */
export type Waiting = "no_builder" | "queued";

export interface BuildView extends Omit<Build, "leaseExpiresAt"> {
  /** What the failure code means, or why the build was skipped. */
  message: string | null;
  waiting: Waiting | null;
  durationMs: number | null;
  logBytes: number;
}

export class Builds {
  readonly store: SqliteBuildStore;
  readonly files: BuildFiles;
  readonly limits: BuildLimits;
  readonly #jobs: SqliteJobStore;
  readonly #log: Log;
  /** By name, which is unique and never used again. */
  readonly #seen = new Map<string, SeenBuilder>();
  #timer: NodeJS.Timeout | null = null;

  /** Opens the directory and settles what an earlier run left. The caller owns the job store. */
  constructor(options: BuildsOptions) {
    this.store = new SqliteBuildStore(options.jobs);
    this.files = new BuildFiles(options.dir);
    this.limits = options.limits;
    this.#jobs = options.jobs;
    this.#log = options.log;
    this.#reconcile(options.jobs.listRunners());
  }

  start(): void {
    this.#timer = setInterval(() => {
      try {
        this.sweep();
      } catch (e) {
        this.#log("error", { error: (e as Error).message }, "the builds sweep failed; it runs again");
      }
    }, SWEEP_MS);
    this.#timer.unref();
  }

  async close(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    await this.files.idle();
  }

  #now(): number {
    return this.store.clock.now();
  }

  /** At start: files and records agree again, and builds that ran meanwhile get a full lease to report. */
  #reconcile(runners: readonly RunnerRecord[]): void {
    const count = this.store.renewLeases(LEASE_MS);
    if (count) this.#log("info", { running: count }, "builds were running when the API stopped; waiting for their builders");
    const running = new Map(this.store.list({ state: "running" }).map(b => [b.id, b]));
    // Their builders ask for nothing until they are done, but they are there.
    for (const { builder, recipe, server } of running.values()) {
      const { name, repositories } = runners.find(r => r.name === builder)!;
      this.#seen.set(name, { name, at: this.#now(), engines: { [recipe.engine]: [recipe.engineVersion] }, servers: [server], repositories });
    }
    for (const id of this.files.ids("incoming")) if (!running.has(id)) this.files.remove("incoming", id);
    // Files of builds this job store never ran: it is a restored backup, and their ids are used again.
    for (const id of this.files.ids("logs")) if (!this.store.get(id)?.startedAt) this.files.remove("logs", id);
    // Also a package that was moved into place just before the API stopped, and never recorded.
    const recorded = new Map(this.store.packages().map(({ build }) => [build.id, build]));
    for (const id of this.files.ids("packages")) if (!recorded.has(id)) this.files.remove("packages", id);
    const missing = [...recorded.values()].filter(b => !this.available(b)).map(b => b.id);
    if (missing.length) this.#log("warn", { builds: missing, dir: this.files.root }, "packages are missing from the builds directory, or changed; they are not offered until they are back (is its disk mounted?)");
    this.#applyRetention();
  }

  /** Whether the build's package can be downloaded now. */
  available(build: Build): boolean {
    return build.package !== null && build.package.removedAt === null && this.files.size("packages", build.id) === build.package.bytes;
  }

  /** The packages that are really there. A missing one keeps its record: its disk may only be away. */
  #kept(): Array<{ build: Build; inUse: boolean }> {
    return this.store.packages().filter(({ build }) => this.available(build));
  }

  /** Ends builds whose builder is gone or that ran far over their limit. */
  sweep(): void {
    for (const { build, requeued } of this.store.sweep(TIMEOUT_GRACE_MS)) {
      void this.#discard(build.id);
      this.#log("warn", { build: build.id, state: build.state, code: build.code, builder: build.builder, requeued: requeued?.id ?? null }, "ended a build whose builder did not finish it");
    }
  }

  // ---------------------------------------------------------------- the operator

  configure(input: ConfigurationInput): { configuration: BuildConfiguration; created: boolean } {
    return this.store.configure(input);
  }

  removeConfiguration(id: string): { configuration: BuildConfiguration; cancelled: Build[]; skipped: Build[] } {
    const removed = this.store.removeConfiguration(id);
    if (!removed) throw new BuildRefused(404, "configuration_not_found", "there is no such build configuration");
    return removed;
  }

  configuration(id: string): BuildConfiguration {
    const c = this.store.configuration(id);
    if (!c || c.removedAt !== null) throw new BuildRefused(404, "configuration_not_found", "there is no such build configuration");
    return c;
  }

  /** Turns automatic builds on or off for a configuration. */
  setAutomatic(id: string, on: boolean): BuildConfiguration {
    const c = this.store.setAutomatic(id, on);
    if (!c) throw new BuildRefused(404, "configuration_not_found", "there is no such build configuration");
    return c;
  }

  /** Discovery read `revision` as the present head of the configuration's branch. */
  observe(c: BuildConfiguration, revision: string): void {
    const seen = this.store.observe({ configurationId: c.id, branch: c.branch, revision }, b => this.available(b));
    if (!seen) return;
    this.#log("info", { configuration: c.id, branch: c.branch, revision, build: seen.build.id, skipped: seen.skipped.map(b => b.id) },
      seen.created ? "queued a build for a new head of a trusted branch" : "a new head of a trusted branch has a build already");
  }

  /** Each configuration's last successful build whose package is really there, by configuration id. */
  lastSuccessful(): Map<string, Build> {
    const found = new Map<string, Build>();
    for (const [id, candidates] of this.store.lastSuccessful()) {
      const last = candidates.find(b => this.available(b));
      if (last) found.set(id, last);
    }
    return found;
  }

  /** Queues `revision`. A build of the same revision and recipe that is queued, running or still has its package is returned instead. */
  run(configurationId: string, revision: string): { build: Build; created: boolean } {
    const c = this.configuration(configurationId);
    const wanted = { configurationId: c.id, revision, trigger: "manual" } as const;
    const found = this.store.enqueue({ ...wanted, reuse: true })!;
    return isActive(found.build.state) || this.available(found.build) ? found : this.store.enqueue(wanted)!;
  }

  /** Builds an ended build's revision again, with its configuration as it is now. */
  retry(id: string): { build: Build; created: boolean } {
    const before = this.build(id);
    if (before.finishedAt === null) throw new BuildRefused(409, "build_active", "this build has not ended yet");
    const c = this.configuration(before.configurationId);
    return this.store.enqueue({ configurationId: c.id, revision: before.revision, trigger: "retry", retryOf: before.id })!;
  }

  cancel(id: string): Build {
    const build = this.store.cancel(id);
    if (!build) throw new BuildRefused(404, "build_not_found", "there is no such build");
    return build;
  }

  build(id: string): Build {
    const build = this.store.get(id);
    if (!build) throw new BuildRefused(404, "build_not_found", "there is no such build");
    return build;
  }

  view(build: Build): BuildView {
    const { leaseExpiresAt: _, ...shown } = build;
    return {
      ...shown,
      message: build.state === "skipped" ? SKIPPED : build.code === null ? null : BUILD_FAILURES[build.code],
      waiting: build.state !== "queued" ? null : this.#connected().some(b => canBuild(b, build)) ? "queued" : "no_builder",
      durationMs: build.startedAt === null ? null : (build.finishedAt ?? this.#now()) - build.startedAt,
      logBytes: this.files.size("logs", build.id) ?? 0,
    };
  }

  /**
   * The builders that are there and may work. A revoked one is out at once, whatever it said last
   * and whatever it still builds: the job store is asked each time, so this holds after a restart too.
   */
  #connected(): SeenBuilder[] {
    const registered = new Set(this.#jobs.listRunners().filter(r => r.revokedAt === null).map(r => r.name));
    // A builder at work doesn't ask for more: its running build shows that it is there.
    const busy = new Set(this.store.list({ state: "running" }).map(b => b.builder));
    return [...this.#seen.values()].filter(b => registered.has(b.name) && (this.#now() - b.at < SEEN_MS || busy.has(b.name)));
  }

  /** The exact versions of an engine that connected builders have which may build this repository, newest first. */
  engineVersions({ server, repositoryId }: BuildRepository, engine: Engine): string[] {
    const found = new Set(this.#connected().filter(b => mayBuild(b, server, repositoryId)).flatMap(b => b.engines[engine] ?? []));
    return [...found].sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  }

  status() {
    const packages = this.#kept();
    return {
      dir: this.files.root,
      limits: this.limits,
      configurations: this.store.configurations().length,
      builds: this.store.counts(),
      packages: { count: packages.length, bytes: packages.reduce((n, p) => n + p.build.package!.bytes, 0) },
      builders: this.#connected().map(({ name, engines }) => ({ name, engines })),
    };
  }

  // ---------------------------------------------------------------- a builder

  claim(builder: RunnerRecord, request: ClaimRequest): ClaimAnswer | null {
    const servers = request.servers.filter(s => builder.servers.includes(s));
    this.#seen.set(builder.name, { name: builder.name, at: this.#now(), engines: request.engines, servers, repositories: builder.repositories });
    const leaseToken = randomBytes(32).toString("base64url");
    const build = this.store.claim({
      builderId: builder.id, servers, repositories: builder.repositories, engines: request.engines,
      tokenHash: hashToken(leaseToken), leaseMs: LEASE_MS, concurrent: this.limits.concurrent,
    });
    if (!build) return null;
    this.#log("info", { build: build.id, configuration: build.configurationName, builder: builder.name }, "a builder started a build");
    this.#pruneLogs();
    return {
      leaseToken,
      build: {
        id: build.id, server: build.server, repositoryId: build.repositoryId, repositoryName: build.repositoryName, revision: build.revision,
        recipe: build.recipe, timeoutMs: build.timeoutMs, maxPackageBytes: this.limits.maxPackageBytes,
      },
    };
  }

  heartbeat(id: string, token: string, phase: string | null): { cancel: boolean } {
    const build = this.store.heartbeat(id, token, phase, LEASE_MS);
    if (!build) throw stale();
    return { cancel: build.cancelRequested };
  }

  async appendLog(id: string, token: string, offset: number, bytes: Buffer): Promise<{ size: number }> {
    if (!this.store.held(id, token)) throw stale();
    if (offset + bytes.length > MAX_LOG_BYTES) throw new BuildRefused(413, "too_large", `a build's log is at most ${MAX_LOG_BYTES} bytes`);
    // Plain text whatever the builder sent, one byte for each byte: the offsets stay the builder's.
    return this.#append("logs", id, offset, Buffer.from(bytes.map(b => (b >= 0x20 || b === 0x0a || b === 0x09) && b !== 0x7f ? b : 0x20)));
  }

  async appendPackage(id: string, token: string, offset: number, bytes: Buffer): Promise<{ size: number }> {
    if (!this.store.held(id, token)) throw stale();
    const size = offset + bytes.length;
    if (size > this.limits.maxPackageBytes) throw new BuildRefused(413, "too_large", `a package is at most ${this.limits.maxPackageBytes} bytes`);
    if (!this.#retention(size).fits) throw storageFull();
    return this.#append("incoming", id, offset, bytes);
  }

  async #append(kind: "logs" | "incoming", id: string, offset: number, bytes: Buffer): Promise<{ size: number }> {
    const done = await this.files.append(kind, id, offset, bytes);
    if (done.ok) return { size: done.size };
    if (done.why === "disk_full") throw storageFull();
    throw new BuildRefused(409, "offset", `the next part starts at ${done.size}`, done.size);
  }

  /**
   * Publishes the received package and ends the build. The store has the last word: a build that
   * was asked to stop, even while its package was moved into place, ends as cancelled. Its package
   * goes then, and no older one does.
   *
   * Only one build at a time has its package admitted, stored and the older ones pruned. Builds
   * that finish together would otherwise each count the same free room as theirs. The checksum is
   * done before that, so that a large package keeps nobody waiting.
   */
  async succeed(id: string, request: ResultRequest): Promise<Build> {
    const end = (name: string): Build => {
      const ended = this.store.succeed(id, request.leaseToken, {
        package: { name, bytes: request.bytes, sha256: request.sha256 }, engineBuild: plainText(request.engineBuild).slice(0, 200) || "unknown", warnings: request.warnings,
      });
      if (!ended) throw stale();
      return ended;
    };
    return this.files.exclusive(id, async () => {
      const build = this.store.held(id, request.leaseToken);
      if (!build || build.cancelRequested) {
        // It was asked to stop: nothing to publish. Or it has ended, and the first answer was lost: the same result gets the same answer.
        const ended = end("-");
        this.#remove("incoming", id);
        if (build) this.#logWithoutPackage(ended);
        return ended;
      }
      const received = await this.files.received(id);
      if (!received || received.bytes !== request.bytes || received.sha256 !== request.sha256) {
        this.#remove("incoming", id);
        throw new BuildRefused(422, "package_mismatch", "the package received is not the one the builder made");
      }
      return this.files.exclusive(STORAGE, async () => {
        if (!this.#retention(received.bytes).fits) throw storageFull();
        let stored = false;
        try {
          await this.files.publish(id);
          const ended = end(packageName(build));
          stored = ended.state === "succeeded";
          if (stored) {
            this.#log("info", { build: id, configuration: build.configurationName, bytes: received.bytes }, "a build succeeded");
            this.#applyRetention();
          } else this.#logWithoutPackage(ended);
          return ended;
        } finally {
          if (!stored) this.#remove("packages", id); // cancelled or taken away meanwhile, or this failed: no record names it
        }
      });
    });
  }

  async fail(id: string, request: FailureRequest): Promise<Build> {
    // `cancelled` is only true if somebody asked for it; the store decides the state.
    const code = isBuildFailure(request.code) ? request.code : "internal_error";
    const ended = this.store.fail(id, request.leaseToken, {
      code, summary: summaryText(request.summary ?? "") || null, engineBuild: plainText(request.engineBuild ?? "").slice(0, 200) || null,
    });
    if (!ended) throw stale();
    await this.#discard(id);
    this.#logWithoutPackage(ended);
    return ended;
  }

  #logWithoutPackage({ id, configurationName, state, code }: Build): void {
    this.#log("info", { build: id, configuration: configurationName, state, code }, "a build ended without a package");
  }

  // ---------------------------------------------------------------- disk use

  /** Removes what was received of a package that will never be one. */
  #discard(id: string): Promise<void> {
    return this.files.exclusive(id, async () => this.#remove("incoming", id));
  }

  /** Removes a file that no record needs. A failure leaves it to the next start. */
  #remove(kind: FileKind, id: string): void {
    try {
      this.files.remove(kind, id);
    } catch (e) {
      this.#log("warn", { build: id, kind, error: (e as Error).message }, "a build's file could not be removed; the next start tries again");
    }
  }

  #retention(incoming: number) {
    const last = new Set([...this.lastSuccessful().values()].map(b => b.id));
    return planRetention(this.#kept().map(({ build, inUse }) => ({
      buildId: build.id, configurationId: build.configurationId, inUse, last: last.has(build.id), bytes: build.package!.bytes, finishedAt: build.finishedAt!,
    })), { keep: this.limits.keepPackages, maxBytes: this.limits.maxStoredBytes }, incoming);
  }

  #applyRetention(): void {
    for (const id of this.#retention(0).remove) {
      this.store.packageRemoved(id); // the record first: a file left by a stop here is removed at the next start
      this.#remove("packages", id);
      this.#log("info", { build: id }, "removed an older build's package");
    }
  }

  #pruneLogs(): void {
    for (const id of this.files.ids("logs").sort((a, b) => Number(b) - Number(a)).slice(KEPT_LOGS)) this.files.remove("logs", id);
  }
}

const mayBuild = (builder: SeenBuilder, server: string, repositoryId: string): boolean =>
  builder.servers.includes(server) && (builder.repositories?.includes(repositoryId) ?? true);

/** Whether a builder could be given this build: the conditions of the store's `claim`. */
function canBuild(builder: SeenBuilder, { server, repositoryId, recipe }: Build): boolean {
  return mayBuild(builder, server, repositoryId) && (builder.engines[recipe.engine]?.includes(recipe.engineVersion) ?? false);
}

/**
 * What a downloaded package is called: repository, configuration, the platform it is for unless
 * that is the configuration's name, and revision, in characters every system accepts.
 */
export function packageName(build: Pick<Build, "repositoryName" | "configurationName" | "revision" | "recipe">): string {
  const repository = build.repositoryName.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 80) || "game";
  const { configurationName: name, recipe: { platform } } = build;
  return `${repository}-${name === platform ? name : `${name}-${platform}`}-${build.revision.slice(0, 8)}.zip`;
}
