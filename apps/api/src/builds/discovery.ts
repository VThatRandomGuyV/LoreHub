/**
 * Automatic game builds (docs/builds.md): about once a minute, asks the Lore server where the
 * trusted branch of every configuration with the switch on is now, and hands that to the build
 * store, which decides in one transaction whether it is new and what to queue or skip.
 *
 * It is separate from report discovery (processing/discovery.ts): it has its own list, its own
 * schedule and its own record of what it saw, so builds go on when report discovery is off, does
 * not follow the repository, or fails. It uses the same Lore lookups: a repository listing for
 * the present name of the configured repository id, then the authoritative single-branch lookup,
 * whose answer must be about that id. A repository made again under the name has another id and
 * is never asked about. If anything is missing or fails, nothing is recorded and nothing queued;
 * the next pass asks again.
 *
 * Passes run one after the other, never together: heads are recorded in the order they were read.
 * A poll sees where a branch is, not how it got there. Revisions pushed between two passes and
 * already replaced by a newer one are never seen, so they have no build and no record.
 */
import { BrowseError, type RepositoryRef } from "@lorehub/lore-client";
import type { BuildConfiguration } from "@lorehub/jobs-sqlite";
import type { RepositoryBrowser } from "../server.ts";
import type { Builds, Log } from "./service.ts";

export const DISCOVERY_INTERVAL_MS = 60_000;

/** The last check of a configuration's branch. `code`: why it could not be done, or null. */
export interface BranchCheck { at: number; code: string | null }

export interface BuildDiscoveryOptions {
  builds: Builds;
  browser: Pick<RepositoryBrowser, "repositories" | "resolveBranch">;
  /** The configured server id of a server key. */
  serverIdOf(serverKey: string): string | null;
  log: Log;
}

export class BuildDiscovery {
  readonly #o: BuildDiscoveryOptions;
  /** By configuration id, since the API started. */
  readonly #checks = new Map<string, BranchCheck>();
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> = Promise.resolve();
  #next: Promise<void> | null = null;
  #stopped = false;

  constructor(options: BuildDiscoveryOptions) {
    this.#o = options;
  }

  /** Checks now, then every minute. */
  start(): void {
    void this.check();
    this.#timer = setInterval(() => void this.check(), DISCOVERY_INTERVAL_MS);
    this.#timer.unref();
  }

  /** Starts no more checks and waits for a running one (its Lore calls have the browser's deadlines). */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    await (this.#next ?? this.#running);
  }

  /** One pass that starts after this call: at once, or once the running one is done. Never throws. */
  check(): Promise<void> {
    return this.#next ??= this.#running.then(() => {
      this.#next = null;
      return this.#running = this.#pass();
    });
  }

  lastCheck(configurationId: string): BranchCheck | null {
    return this.#checks.get(configurationId) ?? null;
  }

  status() {
    return {
      intervalMs: DISCOVERY_INTERVAL_MS,
      configurations: this.#automatic().map(c => ({
        id: c.id, name: c.name, server: this.#o.serverIdOf(c.server) ?? c.server, repository: c.repositoryName, branch: c.branch, lastCheck: this.lastCheck(c.id),
      })),
    };
  }

  #automatic(): BuildConfiguration[] {
    return this.#o.builds.store.configurations().filter(c => c.automatic);
  }

  async #pass(): Promise<void> {
    // Configurations of one repository usually differ only in their target: each question is asked once per pass.
    const listings = new Map<string, Promise<RepositoryRef[]>>(), heads = new Map<string, Promise<string>>();
    const once = <T>(asked: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> => {
      let answer = asked.get(key);
      if (!answer) asked.set(key, answer = ask());
      return answer;
    };
    try {
      for (const c of this.#automatic()) {
        if (this.#stopped) return;
        let code: string | null = null;
        try {
          const server = this.#o.serverIdOf(c.server);
          if (server === null) throw new BrowseError("unknown_server", "the configuration's Lore server is no longer in the API's configuration");
          const listed = (await once(listings, server, () => this.#o.browser.repositories(server))).find(r => r.id === c.repositoryId);
          if (!listed) throw new BrowseError("repository_not_found", "the Lore server no longer has the repository this configuration was made for");
          const revision = await once(heads, JSON.stringify([server, c.repositoryId, c.branch]), async () => {
            // A BrowseError passes through lore-client unchanged when a guard throws it.
            const only = (id: string) => { if (id !== c.repositoryId) throw new BrowseError("repository_not_found", "another repository took the name of the one this configuration was made for"); };
            const head = await this.#o.browser.resolveBranch(server, listed.name, c.branch, only);
            only(head.repositoryId);
            return head.revision;
          });
          this.#o.builds.observe(c, revision);
        } catch (e) {
          code = e instanceof BrowseError ? e.code : "internal_error";
          // Said when it starts, not every minute; the status keeps showing it.
          if (this.#checks.get(c.id)?.code !== code) {
            this.#o.log(code === "internal_error" ? "error" : "warn", { configuration: c.id, repository: c.repositoryName, branch: c.branch, code, error: (e as Error).message }, "automatic builds: the trusted branch could not be checked; trying again every minute");
          }
        }
        this.#checks.set(c.id, { at: this.#o.builds.store.clock.now(), code });
      }
    } catch (e) { // the job store could not be read: the schedule goes on
      this.#o.log("error", { error: (e as Error).message }, "automatic builds: a check failed; trying again in a minute");
    }
  }
}
