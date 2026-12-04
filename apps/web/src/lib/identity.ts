/**
 * Repository identity across responses (docs/web-app.md, Repository identity).
 *
 * URLs name a repository by server id and name, and a name can later belong to
 * another repository (deleted and recreated). Every API response about one
 * repository carries its Lore repository id.
 *
 * - The first id seen for a (server, name) pair in this browser tab becomes the
 *   expected one. A later response with a different id records a conflict and is
 *   refused with IdentityMismatchError.
 * - While a conflict is recorded, every response about that repository is refused
 *   with the same error, and subscribers (the pages) are notified, so every view of
 *   the repository shows the conflict, including views whose data is cached.
 * - Requests carry a ticket: the server's epoch when they started. Starting over
 *   (forget, forgetServer) clears the expectation and the conflict and advances the
 *   epoch, so a response to a request issued before the reset is refused
 *   (SupersededError) and can never re-establish the previous id.
 */

export const REPOSITORY_ID = /^[0-9a-f]{32}$/;

/** A response came from a different repository than earlier responses for the same server and name. */
export class IdentityMismatchError extends Error {
  readonly code = "identity_mismatch" as const;
  readonly status = null;
  readonly server: string;
  readonly repo: string;
  readonly expected: string;
  readonly actual: string;
  constructor(server: string, repo: string, expected: string, actual: string) {
    super(`repository "${repo}" on server "${server}" now has id ${actual}, not ${expected}`);
    this.name = "IdentityMismatchError";
    this.server = server;
    this.repo = repo;
    this.expected = expected;
    this.actual = actual;
  }
}

/** A response to a request issued before the user started over; its content is discarded. */
export class SupersededError extends Error {
  readonly code = "superseded" as const;
  readonly status = null;
  constructor(server: string) {
    super(`a response from server "${server}" arrived after starting over and was discarded`);
    this.name = "SupersededError";
  }
}

/** The server's epoch when a request started. */
export type Ticket = number;

const SEP = "\u0000";
const key = (server: string, repo: string) => `${server}${SEP}${repo}`;
const ofServer = (k: string, server: string) => k.startsWith(`${server}${SEP}`);

export class RepositoryIdentities {
  #ids = new Map<string, string>();
  #conflicts = new Map<string, IdentityMismatchError>();
  #epochs = new Map<string, number>();
  #listeners = new Set<() => void>();

  /** Taken when a request starts and passed to check(). */
  ticket(server: string): Ticket {
    return this.#epochs.get(server) ?? 0;
  }

  /**
   * Throws SupersededError when the server was reset since `ticket` was taken. For a
   * response as a whole, whatever it contains: a repository list may be empty and then
   * names no repository for check() to look at (F016).
   */
  assertCurrent(server: string, ticket: Ticket): void {
    if (ticket !== this.ticket(server)) throw new SupersededError(server);
  }

  /**
   * Accepts `id` for (server, repo), or throws: SupersededError when the server was
   * reset since `ticket` was taken; the recorded IdentityMismatchError while a conflict
   * stands; a new IdentityMismatchError (recorded, subscribers notified) when `id`
   * differs from the expected one. The first accepted id becomes the expected one.
   * Call it only after the response was fully validated.
   */
  check(server: string, repo: string, id: string, ticket: Ticket): void {
    this.assertCurrent(server, ticket);
    const k = key(server, repo);
    const conflict = this.#conflicts.get(k);
    if (conflict) throw conflict;
    const known = this.#ids.get(k);
    if (known === undefined) {
      this.#ids.set(k, id);
    } else if (known !== id) {
      const error = new IdentityMismatchError(server, repo, known, id);
      this.#conflicts.set(k, error);
      this.#notify();
      throw error;
    }
  }

  /**
   * Records a conflict between two pieces of data already on hand that should describe the
   * same repository, such as a report lookup and the revision's details (F020). check() sees
   * most of these; this one doesn't depend on which id was seen first, or on any being recorded.
   */
  recordConflict(server: string, repo: string, expected: string, actual: string): void {
    const k = key(server, repo);
    if (expected === actual || this.#conflicts.has(k)) return;
    this.#conflicts.set(k, new IdentityMismatchError(server, repo, expected, actual));
    this.#notify();
  }

  get(server: string, repo: string): string | undefined {
    return this.#ids.get(key(server, repo));
  }

  /** The recorded conflict for one repository, if any. Stable until it changes (a useSyncExternalStore snapshot). */
  conflict(server: string, repo: string): IdentityMismatchError | undefined {
    return this.#conflicts.get(key(server, repo));
  }

  /** The first recorded conflict of any repository on a server. */
  serverConflict(server: string): IdentityMismatchError | undefined {
    for (const [k, e] of this.#conflicts) if (ofServer(k, server)) return e;
    return undefined;
  }

  /** Start over with one repository: forget its id and conflict; requests in flight on the server are superseded. */
  forget(server: string, repo: string): void {
    this.#ids.delete(key(server, repo));
    this.#conflicts.delete(key(server, repo));
    this.#advance(server);
  }

  /** Start over with every repository of a server. */
  forgetServer(server: string): void {
    for (const k of [...this.#ids.keys()]) if (ofServer(k, server)) this.#ids.delete(k);
    for (const k of [...this.#conflicts.keys()]) if (ofServer(k, server)) this.#conflicts.delete(k);
    this.#advance(server);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #advance(server: string): void {
    this.#epochs.set(server, this.ticket(server) + 1);
    this.#notify();
  }

  #notify(): void {
    for (const l of [...this.#listeners]) l();
  }
}
