/**
 * Repository identity across responses (docs/web-app.md, Repository identity).
 *
 * URLs name a repository by server id and name, and a name can later belong to
 * another repository (deleted and recreated). Every API response about one
 * repository carries its Lore repository id. The first id seen for a
 * (server, name) pair in this browser tab becomes the expected one; any later
 * response with a different id is refused with IdentityMismatchError rather than
 * mixed into the pages already shown. Reloading the tab, or the "start over"
 * action, forgets the expectation.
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

const key = (server: string, repo: string) => `${server}\u0000${repo}`;

export class RepositoryIdentities {
  #ids = new Map<string, string>();

  /** Records the first id seen for (server, repo); throws IdentityMismatchError if a later one differs. */
  check(server: string, repo: string, id: string): void {
    const k = key(server, repo);
    const known = this.#ids.get(k);
    if (known === undefined) this.#ids.set(k, id);
    else if (known !== id) throw new IdentityMismatchError(server, repo, known, id);
  }

  get(server: string, repo: string): string | undefined {
    return this.#ids.get(key(server, repo));
  }

  /** Forget one repository, so the next response sets its id again. */
  forget(server: string, repo: string): void {
    this.#ids.delete(key(server, repo));
  }

  /** Forget every repository of one server. */
  forgetServer(server: string): void {
    for (const k of [...this.#ids.keys()]) if (k.startsWith(`${server}\u0000`)) this.#ids.delete(k);
  }
}
