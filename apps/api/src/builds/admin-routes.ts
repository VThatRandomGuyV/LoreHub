/**
 * The operator's side of game builds (docs/builds.md): `/admin/v1/builds*` on the admin listener,
 * behind its loopback checks and admin token.
 *
 * A configuration is the opt-in. It is made for a repository the server lists now and kept by
 * that repository's id: every later request finds the repository's present name by the id, so a
 * renamed repository keeps its builds and another one made under the old name gets none.
 *
 * `run` without a revision takes the head of the configuration's trusted branch at that moment.
 * What is queued is always a full revision hash the server knows.
 *
 * `permissions` lets a repository's owners set up targets in the browser within fixed bounds
 * (docs/builds.md, "Letting owners set up builds"). Withdrawing one asks nobody but the job store,
 * so it works when Lore doesn't answer or the repository is gone.
 *
 * `configurations/:id/automatic` is the switch for automatic builds (discovery.ts). Turning it on
 * checks the branch before it answers.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BUILD_STATES, PLATFORMS, RecipeError, parseRecipe, type BuildState } from "@lorehub/builds";
import { BUILD_CONFIGURATION_NAME, type BuildConfiguration, type BuildPermission, type BuildRepository } from "@lorehub/jobs-sqlite";
import { BrowseError } from "@lorehub/lore-client";
import { createReadStream } from "node:fs";
import type { RepositoryBrowser } from "../server.ts";
import type { BuildDiscovery } from "./discovery.ts";
import { BuildRefused, type Builds } from "./service.ts";

export const DEFAULT_TIMEOUT_MINUTES = 60;
export const MAX_TIMEOUT_MINUTES = 12 * 60;
const ID = /^[1-9][0-9]{0,15}$/;
const REVISION = /^[0-9a-f]{64}$/;

export interface BuildAdminOptions {
  builds: Builds;
  discovery: BuildDiscovery;
  browser: Pick<RepositoryBrowser, "repositories" | "repository" | "resolveBranch" | "revision">;
  serverKeyOf(id: string): string | undefined;
  serverIdOf(key: string): string | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string) => new BuildRefused(400, "bad_request", message);

function fields(req: FastifyRequest, allowed: readonly string[]): Record<string, unknown> {
  if (!isObject(req.body)) throw bad("this endpoint takes a JSON object");
  for (const k of Object.keys(req.body)) if (!allowed.includes(k)) throw bad(`unknown field "${k}"`);
  return req.body;
}

function idOf(req: FastifyRequest): string {
  const { id } = req.params as { id?: string };
  if (typeof id !== "string" || !ID.test(id)) throw bad("not an id");
  return id;
}

/** Answers every builds request while builds are off, so that the operator learns how to turn them on. */
export function registerBuildsOff(app: FastifyInstance): void {
  const off = async () => { throw new BuildRefused(409, "builds_off", "game builds are off: add a builds section to the API's configuration (docs/builds.md)"); };
  for (const url of ["/admin/v1/builds", "/admin/v1/builds/*"]) app.route({ method: ["GET", "POST"], url, handler: off });
}

export function registerBuildAdmin(app: FastifyInstance, options: BuildAdminOptions): void {
  const { builds, browser, discovery } = options;

  /** The configuration's repository as the server lists it now, by id. */
  const repositoryOf = async (c: BuildConfiguration) => {
    const server = options.serverIdOf(c.server);
    if (server === null) throw new BuildRefused(409, "unknown_server", "the configuration's Lore server is no longer in the API's configuration");
    const found = (await browser.repositories(server)).find(r => r.id === c.repositoryId);
    if (!found) throw new BuildRefused(404, "repository_not_found", `the Lore server no longer has the repository this configuration was made for (${c.repositoryName}, ${c.repositoryId})`);
    return { server, name: found.name };
  };
  /** Refuses a repository that took the name between two calls. */
  const only = (repositoryId: string) => (id: string) => {
    if (id !== repositoryId) throw new BuildRefused(409, "identity_changed", "the repository changed meanwhile; try again");
  };
  /** A configuration, whether owners may change it, the branch head discovery saw last, its last check, and the build whose package is always kept. */
  const shown = (c: BuildConfiguration, last = builds.lastSuccessful()) => ({
    ...c, server: options.serverIdOf(c.server) ?? c.server, ownersCanChange: builds.store.ownerSetup(c)?.editable.some(e => e.id === c.id) ?? false,
    head: builds.store.head(c.id), lastCheck: c.automatic ? discovery.lastCheck(c.id) : null, lastSuccessfulBuildId: last.get(c.id)?.id ?? null,
  });
  const shownPermission = (p: BuildPermission) => ({ ...p, server: options.serverIdOf(p.server) ?? p.server });
  const configurationsOf = ({ server, repositoryId }: BuildRepository) => builds.store.configurations().filter(c => c.server === server && c.repositoryId === repositoryId).map(c => shown(c));

  const minutesOf = (v: unknown): number => {
    if (v === undefined) return DEFAULT_TIMEOUT_MINUTES;
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_TIMEOUT_MINUTES) throw bad(`timeoutMinutes must be an integer from 1 to ${MAX_TIMEOUT_MINUTES}`);
    return v as number;
  };
  /** The repository a request names, as the server lists it now, and the branch to trust: the named one, or its default branch. */
  const trusted = async (b: Record<string, unknown>) => {
    if (typeof b.server !== "string" || typeof b.repository !== "string" || b.repository === "") throw bad("name the server and the repository");
    if (b.branch !== undefined && (typeof b.branch !== "string" || b.branch === "" || b.branch.length > 255)) throw bad("branch must be a branch name");
    const server = options.serverKeyOf(b.server);
    if (!server) throw new BuildRefused(404, "unknown_server", "unknown server");
    const listed = (await browser.repositories(b.server)).filter(r => r.name === b.repository);
    if (listed.length !== 1) throw new BuildRefused(404, "repository_not_found", "repository not found");
    const repositoryId = listed[0]!.id;
    const wanted = b.branch as string | undefined ?? (await browser.repository(b.server, b.repository, only(repositoryId))).defaultBranch;
    // The branch must exist now, and is kept as Lore spells it; it may still be empty.
    const branch = await browser.resolveBranch(b.server, b.repository, wanted, only(repositoryId))
      .then(r => r.branch, (e: unknown) => { if (e instanceof BrowseError && e.code === "branch_empty") return wanted; throw e; });
    return { server, repositoryId, repositoryName: b.repository, branch };
  };

  // ---------------------------------------------------------------- configurations

  app.get("/admin/v1/builds/configurations", async () => {
    const last = builds.lastSuccessful();
    return { configurations: builds.store.configurations().map(c => shown(c, last)), permissions: builds.store.permissions().map(shownPermission) };
  });

  app.post("/admin/v1/builds/configurations", async (req, reply) => {
    const b = fields(req, ["server", "repository", "name", "branch", "engine", "engineVersion", "projectDir", "platform", "options", "timeoutMinutes"]);
    let recipe;
    try {
      recipe = parseRecipe({ engine: b.engine, engineVersion: b.engineVersion, projectDir: b.projectDir, platform: b.platform === undefined ? PLATFORMS[0] : b.platform, options: b.options });
    } catch (e) {
      if (e instanceof RecipeError) throw bad(e.message);
      throw e;
    }
    const name = b.name === undefined ? recipe.platform : b.name;
    if (typeof name !== "string" || !BUILD_CONFIGURATION_NAME.test(name)) throw bad("name must be 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit");
    const minutes = minutesOf(b.timeoutMinutes), repository = await trusted(b);
    const { configuration, created } = builds.configure({ ...repository, name, recipe, timeoutMs: minutes * 60_000 });
    req.log.info({ configuration: configuration.id, repositoryId: repository.repositoryId, branch: repository.branch, recipe, created }, "saved a build configuration");
    return reply.code(created ? 201 : 200).send({ created, configuration: shown(configuration) });
  });

  app.post("/admin/v1/builds/permissions", async req => {
    const b = fields(req, ["server", "repository", "branch", "platforms", "timeoutMinutes", "automatic"]);
    const platforms = b.platforms === undefined ? PLATFORMS : b.platforms;
    if (!Array.isArray(platforms) || platforms.length === 0 || new Set(platforms).size !== platforms.length || !platforms.every(p => PLATFORMS.includes(p))) throw bad(`platforms must be some of: ${PLATFORMS.join(", ")}`);
    if (b.automatic !== undefined && typeof b.automatic !== "boolean") throw bad("automatic must be true or false");
    const minutes = minutesOf(b.timeoutMinutes), repository = await trusted(b);
    const permission = builds.store.allowOwners({ ...repository, engine: "godot", platforms, timeoutMs: minutes * 60_000, automatic: b.automatic ?? false });
    req.log.info({ permission }, "allowed a repository's owners to set up builds");
    return { permission: shownPermission(permission), configurations: configurationsOf(permission) };
  });

  app.post("/admin/v1/builds/permissions/remove", async req => {
    const { server, repository } = fields(req, ["server", "repository"]);
    if (typeof server !== "string" || typeof repository !== "string") throw bad("name the server and the repository, or its id");
    const key = options.serverKeyOf(server) ?? server; // also a server that is no longer configured, by its key
    const found = builds.store.permissions().filter(p => p.server === key && (p.repositoryId === repository || p.repositoryName === repository));
    if (found.length === 0) throw new BuildRefused(404, "permission_not_found", "no such permission; the build configurations list shows them all, with the name the repository had then");
    if (found.length > 1) throw new BuildRefused(409, "ambiguous_repository", `more than one permission was given for this name; name the repository by its id: ${found.map(p => p.repositoryId).join(", ")}`);
    builds.store.disallowOwners(found[0]!);
    req.log.info({ permission: found[0] }, "a repository's owners may no longer set up builds");
    return { removed: shownPermission(found[0]!), configurations: configurationsOf(found[0]!) };
  });

  app.post("/admin/v1/builds/configurations/:id/automatic", async req => {
    const id = idOf(req), { enabled } = fields(req, ["enabled"]);
    if (typeof enabled !== "boolean") throw bad("enabled must be true or false");
    if (enabled) await repositoryOf(builds.configuration(id)); // refused now rather than failing every minute
    const c = builds.setAutomatic(id, enabled);
    req.log.info({ configuration: id, repositoryId: c.repositoryId, branch: c.branch, enabled }, "set a build configuration's automatic builds");
    if (enabled) await discovery.check();
    return { configuration: shown(c) };
  });

  app.post("/admin/v1/builds/configurations/:id/remove", async req => {
    const { configuration, cancelled, skipped } = builds.removeConfiguration(idOf(req));
    req.log.info({ configuration: configuration.id, cancelled: cancelled.map(b => b.id), skipped: skipped.map(b => b.id) }, "removed a build configuration");
    return { configuration: shown(configuration), cancelled: cancelled.map(b => builds.view(b)), skipped: skipped.map(b => builds.view(b)) };
  });

  // ---------------------------------------------------------------- builds

  app.post("/admin/v1/builds", async (req, reply) => {
    const b = fields(req, ["configurationId", "revision"]);
    if (typeof b.configurationId !== "string" || !ID.test(b.configurationId)) throw bad("name the build configuration by its id");
    if (b.revision !== undefined && (typeof b.revision !== "string" || !REVISION.test(b.revision))) throw bad("revision must be a full revision hash (64 hex)");
    const c = builds.configuration(b.configurationId);
    const { server, name } = await repositoryOf(c);
    // The head of a branch that discovery follows is recorded as such first, and this request then takes over its build.
    if (c.automatic && b.revision === undefined) await discovery.check();
    const revision = b.revision === undefined
      ? (await browser.resolveBranch(server, name, c.branch, only(c.repositoryId))).revision
      : (await browser.revision(server, name, b.revision, only(c.repositoryId))).revision;
    const { build, created } = builds.run(c.id, revision);
    req.log.info({ build: build.id, configuration: c.id, revision, created }, created ? "queued a build" : "this build exists already");
    return reply.code(created ? 201 : 200).send({ created, build: builds.view(build) });
  });

  app.get("/admin/v1/builds", async req => {
    const q = req.query as Record<string, unknown>;
    if (q.state !== undefined && !(BUILD_STATES as readonly unknown[]).includes(q.state)) throw bad(`state must be one of ${BUILD_STATES.join(", ")}`);
    if (q.configuration !== undefined && (typeof q.configuration !== "string" || !ID.test(q.configuration))) throw bad("configuration must be a build configuration's id");
    const limit = q.limit === undefined ? 20 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw bad("limit must be an integer from 1 to 1000");
    return { builds: builds.store.list({ state: q.state as BuildState | undefined, configurationId: q.configuration as string | undefined, limit }).map(b => builds.view(b)) };
  });

  app.get("/admin/v1/builds/:id", async req => {
    const build = builds.build(idOf(req));
    return { build: builds.view(build), packagePath: builds.available(build) ? builds.files.path("packages", build.id) : null };
  });

  app.get("/admin/v1/builds/:id/log", async (req, reply) => {
    const build = builds.build(idOf(req));
    if (builds.files.size("logs", build.id) === null) throw new BuildRefused(404, "log_not_found", build.startedAt === null ? "this build has not started, so it has no log" : "this build's log is no longer kept");
    return reply.type("text/plain; charset=utf-8").send(createReadStream(builds.files.path("logs", build.id)));
  });

  app.post("/admin/v1/builds/:id/cancel", async req => ({ build: builds.view(builds.cancel(idOf(req))) }));

  app.post("/admin/v1/builds/:id/retry", async (req, reply) => {
    const { build, created } = builds.retry(idOf(req));
    return reply.code(created ? 201 : 200).send({ created, build: builds.view(build) });
  });
}
