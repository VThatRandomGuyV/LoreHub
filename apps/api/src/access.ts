/**
 * Human identity and repository authorization on the browser listener (item 4, D031;
 * docs/access-control.md).
 *
 * Two modes, chosen explicitly in the configuration (`auth.mode`):
 *
 * - `cloudflare-access`: every request must carry a Cloudflare Access application token in
 *   `Cf-Access-Jwt-Assertion`. It is verified here with `jose`: RS256 signature by a key of the
 *   team's published key set, issuer equal to the team domain, audience equal to the application's
 *   AUD tag, unexpired (60 s clock tolerance), with a subject. The principal is the verified issuer
 *   and subject; the email claim is display only. No other header, cookie or bearer token is read,
 *   so a raw identity header, an admin token or a runner token is no identity here. A missing or
 *   invalid token is 401; key set unavailable is 503: both refuse.
 * - `development`: no identity at all; everything configured is readable. For development and
 *   synthetic sandboxes on loopback only. It cannot be mistaken for the other mode: the
 *   configuration must say so, and the API warns at start.
 *
 * Authorization (cloudflare-access only) reads the job store's grants on every call, so a revoked
 * grant refuses the next request. A repository is readable when the principal has a grant on its
 * server key and Lore repository id, or when community visibility is on and the repository is
 * marked community. Nothing grants anything by default.
 *
 * Ownership (self-service S1): an owner grant also allows reading. Repository lists say why each
 * repository is readable (owner > read > community). Owners manage read grants of their own
 * repositories through id-addressed routes (server.ts); each change is one job store transaction
 * that checks the owner grant on exactly that id. All of this is LoreHub's own permission: under
 * Lore's Tier 1 it does not restrict the Lore CLI (docs/access-control.md).
 *
 * Creation (self-service S2): a principal may create repositories on a server enabled for
 * provisioning when the administrator has allowed it there (createServers). That shows the server
 * to them (so a person with no grant yet can create their first repository) but lists no
 * repository and allows no read.
 */
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { PrincipalRef, ReadableRepository, RepositoryAccess, SqliteJobStore } from "@lorehub/jobs-sqlite";
import type { AuthConfig } from "./config.ts";

/** The request header Cloudflare Access puts its application token in. */
export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";
/** A longer header is refused unread. Access tokens are about 1 KiB. */
export const MAX_ACCESS_JWT_LENGTH = 8192;
/** Seconds of clock skew allowed for `exp`, `nbf` and `iat`. */
export const CLOCK_TOLERANCE_SECONDS = 60;

/** A verified human identity. */
export interface Principal extends PrincipalRef { email: string | null }

/** Who a request is from: nobody in particular (development mode) or a verified principal. */
export type Viewer = { kind: "development" } | { kind: "principal"; principal: Principal };

export class AccessError extends Error {
  readonly code: "unauthenticated" | "identity_unavailable";
  constructor(code: AccessError["code"], message: string) {
    super(message);
    this.name = "AccessError";
    this.code = code;
  }
}

/** What access needs of the job store: the grants (migrations 4 and 5) and the owner operations (S1). */
export type AccessStore = Pick<SqliteJobStore,
  "seePrincipal" | "readableRepositories" | "canReadRepository" | "collaborators" | "addCollaborator" | "removeCollaborator" | "creatorServers">;

export interface AccessOptions {
  /** Configured server id to server key: grants are kept by server key. */
  serverKeys: ReadonlyMap<string, string>;
  /** The job store (opened after the browser listener is built, before anything listens). */
  store: () => AccessStore;
  /** Self-service S2: the server ids enabled for repository creation (configuration `provisioning.servers`). */
  provisioning?: ReadonlySet<string>;
  /** Test seam: the keys tokens are verified with, instead of the team's published key set. */
  keys?: JWTVerifyGetKey;
  log?: (fields: Record<string, unknown>, message: string) => void;
}

export class Access {
  readonly mode: AuthConfig["mode"];
  readonly #config: AuthConfig;
  readonly #options: AccessOptions;
  readonly #keys: JWTVerifyGetKey | null;

  constructor(config: AuthConfig, options: AccessOptions) {
    this.mode = config.mode;
    this.#config = config;
    this.#options = options;
    this.#keys = config.mode === "development" ? null
      : options.keys ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", config.teamDomain));
  }

  /** The configured community visibility (always false in development mode, where everything is readable). */
  get community(): boolean {
    return this.#config.mode === "cloudflare-access" && this.#config.community;
  }

  /** The issuer of verified tokens (the team domain); null in development mode. */
  get issuer(): string | null {
    return this.#config.mode === "cloudflare-access" ? this.#config.teamDomain : null;
  }

  /** The configured public origin state-changing requests must come from; null: none (they are refused). */
  get publicOrigin(): string | null {
    return this.#config.mode === "cloudflare-access" ? this.#config.publicOrigin ?? null : null;
  }

  /** The server key of configured server `serverId`; undefined when it is not configured. */
  serverKey(serverId: string): string | undefined {
    return this.#options.serverKeys.get(serverId);
  }

  /** The job store, for the owner operations (cloudflare-access mode only). */
  get store(): AccessStore {
    return this.#options.store();
  }

  /**
   * The request's viewer, from its `Cf-Access-Jwt-Assertion` header value(s). Throws AccessError
   * when there is no valid token (or the key set can't be fetched). Records the principal.
   */
  async authenticate(header: string | string[] | undefined): Promise<Viewer> {
    const config = this.#config;
    if (config.mode === "development") return { kind: "development" };
    if (typeof header !== "string" || header.length === 0) throw new AccessError("unauthenticated", "sign in through the configured access provider");
    if (header.length > MAX_ACCESS_JWT_LENGTH) throw new AccessError("unauthenticated", "the identity token is not valid");
    let payload;
    try {
      ({ payload } = await jwtVerify(header, this.#keys!, {
        issuer: config.teamDomain, audience: config.audience, algorithms: ["RS256"],
        clockTolerance: CLOCK_TOLERANCE_SECONDS, requiredClaims: ["exp", "sub"],
      }));
    } catch (e) {
      // Fetching the key set failed (network, timeout, bad answer): the token was not judged.
      const unavailable = e instanceof errors.JWKSTimeout || e instanceof errors.JWKSInvalid || !(e instanceof errors.JOSEError);
      this.#options.log?.({ code: e instanceof errors.JOSEError ? e.code : "key_set_unreachable" }, unavailable ? "could not verify an identity token" : "refused an identity token");
      if (unavailable) throw new AccessError("identity_unavailable", "the identity provider's keys could not be fetched; try again");
      throw new AccessError("unauthenticated", "the identity token is not valid");
    }
    const subject = payload.sub;
    if (typeof subject !== "string" || subject.length < 1 || subject.length > 255) throw new AccessError("unauthenticated", "the identity token names no user");
    const email = typeof payload.email === "string" && payload.email.length >= 1 && payload.email.length <= 320 ? payload.email : null;
    const principal: Principal = { issuer: config.teamDomain, subject, email };
    this.#options.store().seePrincipal(principal);
    return { kind: "principal", principal };
  }

  /**
   * The repository ids of server `serverId` that `viewer` may read; null: all (development). An
   * unknown server has none. Read from the job store now.
   */
  readableIds(viewer: Viewer, serverId: string): Set<string> | null {
    if (viewer.kind === "development") return null;
    const key = this.#options.serverKeys.get(serverId);
    if (key === undefined) return new Set();
    return new Set(this.#readable(viewer).filter(r => r.server === key).map(r => r.repositoryId));
  }

  /** As readableIds, with why each is readable (owner > read > community); null: all (development). */
  readableAccess(viewer: Viewer, serverId: string): Map<string, RepositoryAccess> | null {
    if (viewer.kind === "development") return null;
    const key = this.#options.serverKeys.get(serverId);
    if (key === undefined) return new Map();
    return new Map(this.#readable(viewer).filter(r => r.server === key).map(r => [r.repositoryId, r.access]));
  }

  /** The configured server ids where `viewer` may read at least one repository; null: all (development). */
  visibleServers(viewer: Viewer): Set<string> | null {
    if (viewer.kind === "development") return null;
    const keys = new Set(this.#readable(viewer).map(r => r.server));
    return new Set([...this.#options.serverKeys].filter(([, key]) => keys.has(key)).map(([id]) => id));
  }

  /**
   * Self-service S2 (F093): the configured server ids where `viewer` may create repositories:
   * enabled for provisioning, and the principal is an allowed creator there. Read from the job
   * store now. Separate from reading: it shows a server, never a repository, and allows no read.
   * None in development mode (SS-12).
   */
  createServers(viewer: Viewer): Set<string> {
    const enabled = this.#options.provisioning;
    if (viewer.kind === "development" || !enabled || enabled.size === 0) return new Set();
    const keys = new Set(this.#options.store().creatorServers(viewer.principal));
    return new Set([...enabled].filter(id => { const key = this.#options.serverKeys.get(id); return key !== undefined && keys.has(key); }));
  }

  /** Whether `viewer` may read repository `repositoryId` of server `serverId`, from the job store now. */
  canRead(viewer: Viewer, serverId: string, repositoryId: string): boolean {
    if (viewer.kind === "development") return true;
    const server = this.#options.serverKeys.get(serverId);
    if (server === undefined || !/^[0-9a-f]{32}$/.test(repositoryId)) return false;
    return this.#options.store().canReadRepository(viewer.principal, { server, repositoryId }, this.community);
  }

  #readable(viewer: Extract<Viewer, { kind: "principal" }>): ReadableRepository[] {
    return this.#options.store().readableRepositories(viewer.principal, this.community);
  }
}
