/**
 * Game builds for the browser (docs/builds.md, "Builds in the browser"): what the revision and the
 * builds page show, logs and packages, and what a repository's owner may do.
 *
 * The caller (server.ts) has authorized the person for the repository's id. Everything here is
 * limited to that id: a build of another repository is one that doesn't exist. What it returns
 * names no builder, directory or token, whichever version of the builder made the record: logs and
 * summaries are stored as they came, for the operator, and cleaned here.
 *
 * Reading asks the job store and the builds directory only, so that a page can ask again while a
 * build runs. Only `changes` and what an owner starts or sets up ask Lore.
 */
import type { Readable } from "node:stream";
import type { BuildChange, BuildChanges, BuildSetup, BuildTarget, BuildTargetChange, GameBuild, HistoryPage, RepositoryBuilds, RevisionBuilds } from "@lorehub/api-types";
import { RecipeError, parseRecipe, recipeKey, withoutLocalPaths } from "@lorehub/builds";
import type { Build, BuildConfiguration } from "@lorehub/jobs-sqlite";
import { BrowseError, MAX_HISTORY_LIMIT, type RepositoryGuard } from "@lorehub/lore-client";
import { HttpError } from "../http-error.ts";
import type { RepositoryBrowser } from "../server.ts";
import type { BuildDiscovery } from "./discovery.ts";
import { MAX_FOLLOWED, followFirstParents } from "./first-parents.ts";
import { KEPT_LOGS, packageName, type Builds } from "./service.ts";

/** Builds on one page of a repository's builds. */
export const BUILDS_PER_PAGE = 20;
/** Revisions listed between a build and the last successful one before it; the rest are counted. */
export const LISTED_CHANGES = 50;

/** The repository a request was authorized for: its server's configured id and key, and its own id. */
export interface BuildRepositoryRef { serverId: string; server: string; repositoryId: string }

export interface BuildPagesOptions {
  builds: Builds;
  browser: Pick<RepositoryBrowser, "repositories" | "resolveBranch" | "history">;
  discovery: Pick<BuildDiscovery, "check">;
  /** `builds.downloads`: whether finished packages can be downloaded in the browser. */
  downloads: boolean;
}

/** An owner's settings for a target, as sent. `version` is the one of the setup they were made from. */
export interface TargetSettings { version: string; engineVersion: unknown; projectDir: unknown; preset: unknown }

/** Also the answer for a build of another repository. */
export const noBuild = () => new HttpError("build_not_found", "this repository has no such build");
const noTarget = () => new HttpError("build_not_found", "this is no longer one of the repository's build targets");
const notAllowed = (message: string) => new HttpError("setup_not_allowed", message);
const gone = () => new BrowseError("repository_not_found", "repository not found");

function targetOf({ id, name, branch, recipe, automatic }: BuildConfiguration): BuildTarget {
  return { id, name, branch, engine: recipe.engine, engineVersion: recipe.engineVersion, platform: recipe.platform, automatic };
}

export class BuildPages {
  readonly #o: BuildPagesOptions;

  constructor(options: BuildPagesOptions) {
    this.#o = options;
  }

  // ---------------------------------------------------------------- reading

  /** How `revision` was built for each target. */
  revision(of: BuildRepositoryRef, revision: string, canManage: boolean): RevisionBuilds {
    const newest = this.#o.builds.store.newest(of, revision);
    return {
      repositoryId: of.repositoryId, revision, downloads: this.#o.downloads, canManage,
      targets: this.#targets(of).map(c => ({ target: targetOf(c), build: this.#shown(newest.get(c.id), c) })),
    };
  }

  /** Each target's last successful and newest build, and a page of all builds, removed targets' included. */
  repository(of: BuildRepositoryRef, before: string | undefined, canManage: boolean): RepositoryBuilds {
    const { store, limits } = this.#o.builds;
    const last = this.#o.builds.lastSuccessful(), newest = store.newest(of);
    const page = store.ofRepository(of, { before, limit: BUILDS_PER_PAGE + 1 });
    return {
      repositoryId: of.repositoryId, downloads: this.#o.downloads, canManage,
      setup: canManage ? this.#setup(of) : null,
      kept: { packagesPerTarget: limits.keepPackages, packageBytes: limits.maxStoredBytes, logs: KEPT_LOGS },
      targets: this.#targets(of).map(c => ({ target: targetOf(c), lastSuccessful: this.#shown(last.get(c.id), c), newest: this.#shown(newest.get(c.id), c) })),
      builds: page.slice(0, BUILDS_PER_PAGE).map(b => this.#show(b)),
      next: page.length > BUILDS_PER_PAGE ? page[BUILDS_PER_PAGE - 1]!.id : null,
    };
  }

  /**
   * What lies between a build and the last successful one before it: the nearest revision that was
   * built successfully for the same target, on the build's own line of history. `guard` is called
   * with the id of every repository Lore reads.
   */
  async changes(of: BuildRepositoryRef, name: string, id: string, guard: RepositoryGuard): Promise<BuildChanges> {
    const { store } = this.#o.builds;
    const build = this.#build(of, id), successes = store.successes(build.configurationId, build.id);
    const answer = (state: BuildChanges["state"], previous: string | undefined, revisions: BuildChanges["revisions"] = []): BuildChanges => {
      const before = previous === undefined ? null : store.get(previous);
      return {
        repositoryId: of.repositoryId, build: id, revision: build.revision, state, previous: this.#shown(before ?? undefined),
        settingsChanged: before !== null && before.recipeKey !== build.recipeKey, revisions: revisions.slice(0, LISTED_CHANGES), count: revisions.length,
      };
    };
    const [newest] = successes.values();
    if (newest === undefined) return answer("none", undefined);
    const line = await followFirstParents(this.#history(of, name, guard), build.revision, r => successes.has(r));
    if (line.end === "found") return answer("found", successes.get(line.found!), line.revisions);
    return answer(line.end === "start" ? "not_in_history" : "unknown", newest);
  }

  /** A build's log without local paths: plain text (docs/builds.md, "Logs"). */
  async log(of: BuildRepositoryRef, id: string): Promise<string> {
    const build = this.#build(of, id), log = await this.#o.builds.files.log(id);
    if (log === null) throw new HttpError("not_found", build.startedAt === null ? "this build has not started, so it has no log" : "this build's log is no longer kept");
    return withoutLocalPaths(log.toString("utf8"));
  }

  /** A finished package, open and ready to send. */
  async package(of: BuildRepositoryRef, id: string): Promise<{ name: string; bytes: number; stream: Readable }> {
    const build = this.#build(of, id), p = build.package;
    if (!this.#o.downloads) throw new HttpError("downloads_off", "downloading builds is turned off on this LoreHub");
    if (p === null) throw new HttpError("package_unavailable", "this build has no package");
    if (p.removedAt !== null) throw new HttpError("package_unavailable", "this package was removed to make room for newer ones");
    const stream = await this.#o.builds.files.openPackage(id, p.bytes);
    if (stream === null) throw new HttpError("package_unavailable", "this package's file is missing on the server");
    return { name: packageName(build), bytes: p.bytes, stream }; // the recorded name of an older one may lack its platform
  }

  // ---------------------------------------------------------------- the owner

  /**
   * Builds `revision` for a target, or the present head of the target's trusted branch. The branch
   * is looked up now, and the revision must be on its line of history: an owner can't have
   * something built that the operator's trust doesn't cover. If that can't be shown, nothing is
   * queued. `stillOwner` throws unless the person owns the repository; it is asked again after
   * Lore has answered, and from there to the queue nothing else can happen in between.
   */
  async start(of: BuildRepositoryRef, targetId: string, revision: string | undefined, stillOwner: () => void): Promise<BuildChange> {
    const wanted = await this.#trusted(of, this.#target(of, targetId), revision, stillOwner);
    const { build, created } = this.#o.builds.run(targetId, wanted);
    return { build: this.#show(build), created };
  }

  /** Builds an ended build's revision again, with its target as it is now. The same rules as `start`. */
  async retry(of: BuildRepositoryRef, id: string, stillOwner: () => void): Promise<BuildChange> {
    const ended = () => {
      const build = this.#build(of, id);
      if (build.finishedAt === null) throw new HttpError("build_active", "this build has not ended yet");
      return build;
    };
    const { configurationId, revision } = ended();
    await this.#trusted(of, this.#target(of, configurationId), revision, stillOwner);
    const { build, created } = this.#o.builds.retry(ended().id);
    return { build: this.#show(build), created };
  }

  /** Cancels a waiting build, or asks a running one to stop. An ended one stays as it is. */
  cancel(of: BuildRepositoryRef, id: string): BuildChange {
    return { build: this.#show(this.#o.builds.cancel(this.#build(of, id).id)), created: false };
  }

  /**
   * Adds a target for a platform (`{ platform }`), or gives one new settings (`{ id }`), within what
   * the operator allowed for this repository's id (docs/builds.md, "Letting owners set up builds").
   * An owner never sends the branch, the time limit or the switch for automatic builds. Lore is
   * asked whether the repository is still there; ownership is asked again after that. The store
   * then checks the permission, and that nothing has changed since the owner looked, in the same
   * transaction that writes.
   */
  async configure(of: BuildRepositoryRef, target: { platform: unknown } | { id: string }, settings: TargetSettings, stillOwner: () => void): Promise<BuildTargetChange> {
    const { store } = this.#o.builds;
    const listed = (await this.#o.browser.repositories(of.serverId)).find(r => r.id === of.repositoryId);
    if (!listed) throw gone();
    stillOwner();
    const setup = store.ownerSetup(of);
    if (!setup) throw notAllowed("the administrator has not allowed this repository's owners to set up builds");
    const { engine, platforms } = setup.permission, id = "id" in target ? target.id : null;
    const platform = "id" in target ? this.#target(of, target.id).recipe.platform : target.platform;
    let recipe;
    try {
      const { engineVersion, projectDir, preset } = settings;
      recipe = parseRecipe({ engine, engineVersion, projectDir, platform, options: preset === undefined ? {} : { preset } });
    } catch (e) {
      if (e instanceof RecipeError) throw new HttpError("bad_request", e.message);
      throw e;
    }
    if (!platforms.includes(recipe.platform)) throw notAllowed(`the administrator has not allowed this repository's owners to set up builds for ${recipe.platform}`);
    if (!this.#o.builds.engineVersions(of, engine).includes(recipe.engineVersion)) {
      throw new HttpError("engine_unavailable", `no connected builder that may build this repository has ${engine} ${recipe.engineVersion}`);
    }
    const done = store.configureAsOwner({ server: of.server, repositoryId: of.repositoryId, repositoryName: listed.name, version: settings.version, id, recipe });
    if (done === "changed") throw new HttpError("setup_changed", "this repository's build targets, or what its owners may set up, have changed since you opened these settings");
    if (done === "not_allowed") {
      throw notAllowed(id === null ? "this repository has a target in the way of a new one for this platform; an administrator can change it" : "only an administrator can change this target");
    }
    if (done.created && done.configuration.automatic) await this.#o.discovery.check(); // builds the branch's head now, not at the next check
    return { repositoryId: of.repositoryId, target: targetOf(done.configuration), created: done.created };
  }

  /** The revision, once it is shown to be on the target's trusted branch; the branch's head when none is given. */
  async #trusted(of: BuildRepositoryRef, target: BuildConfiguration, revision: string | undefined, stillOwner: () => void): Promise<string> {
    const only: RepositoryGuard = id => { if (id !== of.repositoryId) throw gone(); };
    const listed = (await this.#o.browser.repositories(of.serverId)).find(r => r.id === of.repositoryId);
    if (!listed) throw gone();
    const head = await this.#o.browser.resolveBranch(of.serverId, listed.name, target.branch, only);
    only(head.repositoryId);
    if (revision !== undefined && revision !== head.revision) {
      const { end } = await followFirstParents(this.#history(of, listed.name, only), head.revision, r => r === revision);
      if (end === "start") throw new HttpError("revision_not_trusted", `this revision is not in the history of ${target.branch}, the branch this target builds`);
      if (end === "unknown") throw new HttpError("revision_not_trusted", `this revision was not found among the newest ${MAX_FOLLOWED} of ${target.branch}, the branch this target builds`);
    }
    stillOwner();
    if (this.#target(of, target.id).branch !== target.branch) throw new HttpError("revision_not_trusted", "the branch this target builds has just been changed; try again");
    return revision ?? head.revision;
  }

  // ---------------------------------------------------------------- shared

  #setup(of: BuildRepositoryRef): BuildSetup | null {
    const setup = this.#o.builds.store.ownerSetup(of);
    if (!setup) return null;
    const { permission: p, version, addable, editable } = setup;
    return {
      version, branch: p.branch, engine: p.engine, engineVersions: this.#o.builds.engineVersions(of, p.engine), automatic: p.automatic, timeoutMinutes: p.timeoutMs / 60_000,
      addable: [...addable], editable: editable.map(({ id, recipe }) => ({ target: id, projectDir: recipe.projectDir, preset: recipe.options.preset ?? null })),
    };
  }

  #history(of: BuildRepositoryRef, name: string, guard: RepositoryGuard): (from: string) => Promise<HistoryPage> {
    return async from => {
      const page = await this.#o.browser.history(of.serverId, name, from, { limit: MAX_HISTORY_LIMIT }, guard);
      guard(page.repositoryId);
      return page;
    };
  }

  #targets(of: BuildRepositoryRef): BuildConfiguration[] {
    return this.#o.builds.store.configurations().filter(c => c.server === of.server && c.repositoryId === of.repositoryId);
  }

  #target(of: BuildRepositoryRef, id: string): BuildConfiguration {
    const c = this.#targets(of).find(t => t.id === id);
    if (!c) throw noTarget();
    return c;
  }

  #build(of: BuildRepositoryRef, id: string): Build {
    const build = this.#o.builds.store.get(id);
    if (!build || build.server !== of.server || build.repositoryId !== of.repositoryId) throw noBuild();
    return build;
  }

  #shown(build: Build | undefined, target?: BuildConfiguration): GameBuild | null {
    return build ? this.#show(build, target) : null;
  }

  /** `target`: the one the build is shown for, when that isn't the one it was queued for. */
  #show(build: Build, target = this.#o.builds.store.configuration(build.configurationId)!): GameBuild {
    const { builds } = this.#o, { message, waiting, durationMs } = builds.view(build), p = build.package;
    return {
      id: build.id, targetId: build.configurationId, targetName: build.configurationName,
      engine: build.recipe.engine, engineVersion: build.recipe.engineVersion, platform: build.recipe.platform,
      earlierSettings: target.removedAt === null && recipeKey(target.recipe) !== build.recipeKey,
      revision: build.revision, trigger: build.trigger, retryOf: build.retryOf,
      state: build.state, cancelRequested: build.cancelRequested, waiting, phase: build.phase, message, summary: build.summary === null ? null : withoutLocalPaths(build.summary), warnings: build.warnings,
      queuedAt: build.queuedAt, startedAt: build.startedAt, finishedAt: build.finishedAt, durationMs,
      package: p && { bytes: p.bytes, sha256: p.sha256, state: p.removedAt !== null ? "expired" : builds.available(build) ? "available" : "missing" },
      hasLog: builds.files.size("logs", build.id) !== null,
    };
  }
}
