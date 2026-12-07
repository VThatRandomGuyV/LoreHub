/**
 * Looks up stored semantic reports (docs/design/semantic-diff-integration.md, sections 4.2,
 * 7 and 8). Read only: it never creates, changes or generates anything, and never loads a
 * parser.
 *
 * Order of a lookup: a fresh repository listing gives the id; the store's directories are
 * checked; the report file is opened and identified without reading it; the cache is tried;
 * only then is the file read, parsed, validated and projected, by at most one lookup at a
 * time.
 *
 * Every lookup answers with the report as it was at some moment after the lookup found the
 * file. The cache and the sharing of one read between lookups both depend on the identity of
 * the open file (device, inode, size, modification and change time), so a lookup that starts
 * after a replacement never gets the older report.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import type { InvalidReason, ReportLookup, ReportProcessing, RepositorySummary } from "@lorehub/api-types";
import { BrowseError, serverKey } from "@lorehub/lore-client";
import {
  MAX_STORED_BYTES, PATTERNS, PROCESSOR_VERSION, ReportStore, StoreError, keyDirSegments, readBounded, validateStoredReport,
  type BoundedReadOptions, type ConditionalRead, type FileIdentity, type InvalidReason as StoreInvalidReason, type ReportKey, type StoredReport,
} from "@lorehub/report-store";
import type { ConfiguredServer } from "./config.ts";
import { projectReport, type ProjectionLimits } from "./report-projection.ts";

export interface ReportLimits extends ProjectionLimits {
  /** The largest stored report that is read. */
  maxStoredBytes: number;
  /** Lookups that may wait while one reads; one more is `busy`. */
  maxQueuedReads: number;
  /** Bytes held by the cache of response bodies, bookkeeping included. 0: no cache. */
  cacheBytes: number;
}

/** Provisional (SD-10). The configuration can lower these, not raise them. */
export const REPORT_LIMITS: Readonly<ReportLimits> = {
  maxStoredBytes: MAX_STORED_BYTES,
  maxResponseBytes: 4 * 1024 * 1024,
  maxEventsPerFile: 1000,
  maxDisplayChars: 2000,
  maxQueuedReads: 4,
  cacheBytes: 32 * 1024 * 1024,
};

/** The smallest configurable value of each limit. */
export const MIN_REPORT_LIMITS: Readonly<ReportLimits> = {
  maxStoredBytes: 1024, maxResponseBytes: 4096, maxEventsPerFile: 0, maxDisplayChars: 1, maxQueuedReads: 0, cacheBytes: 0,
};

// The two lists of reasons are the same; fails to compile if they drift apart.
const _toApi: (r: StoreInvalidReason) => InvalidReason = r => r;
const _toStore: (r: InvalidReason) => StoreInvalidReason = r => r;
void _toApi;
void _toStore;

/** Runs one task at a time; up to `maxWaiting` wait in order, one more is refused. */
class ReadQueue {
  active = 0;
  private readonly waiters: (() => void)[] = [];
  private readonly maxWaiting: number;

  constructor(maxWaiting: number) {
    this.maxWaiting = maxWaiting;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active > 0) {
      if (this.waiters.length >= this.maxWaiting) throw new BrowseError("busy", "too many reports are being read; try again shortly");
      await new Promise<void>(start => { this.waiters.push(start); }); // the slot is handed over, still taken
    } else {
      this.active = 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active = 0;
    }
  }
}

/** What one cache entry costs besides its body and key: a generous guess, so that many small entries are bounded too. */
export const CACHE_ENTRY_OVERHEAD = 512;

/** Least recently used response bodies, at most one per report key, within a byte budget. */
export class ProjectionCache {
  bytes = 0;
  private readonly entries = new Map<string, { identity: string; body: Buffer; cost: number }>();
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  /** The body made from exactly this file. An entry made from another file under the key is dropped. */
  get(key: string, identity: string): Buffer | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    if (entry.identity !== identity) {
      this.bytes -= entry.cost;
      return null;
    }
    this.entries.set(key, entry); // now the most recently used
    return entry.body;
  }

  set(key: string, identity: string, body: Buffer): void {
    this.delete(key);
    const cost = body.length + 2 * (key.length + identity.length) + CACHE_ENTRY_OVERHEAD;
    if (cost > this.maxBytes) return;
    for (const oldest of this.entries.keys()) {
      if (this.bytes + cost <= this.maxBytes) break;
      this.delete(oldest);
    }
    this.entries.set(key, { identity, body, cost });
    this.bytes += cost;
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.cost;
  }
}

/** What was found in the store. `detail` is for the server's log only. */
type Found =
  | { kind: "available"; body: Buffer }
  | { kind: "missing" }
  | { kind: "invalid"; reason: InvalidReason; detail: string };

/** A lookup's response: its state, and the serialized ReportLookup. */
export interface ReportResponse { state: ReportLookup["state"]; body: Buffer }

/** The API's view of stored reports, as the route needs it. */
export interface ReportLookups {
  /**
   * `authorize` (item 4, D031): called with the repository id this lookup resolved, before the
   * job store, the report store or the cache is read; a throw ends the lookup.
   */
  lookup(server: string, repository: string, revision: string, authorize?: (repositoryId: string) => void): Promise<ReportResponse>;
}

export interface ReportServiceOptions {
  /** A fresh listing of the server's repositories (LoreBrowser.repositories), never a cached one. */
  repositories(server: string): Promise<RepositorySummary[]>;
  servers: ConfiguredServer[];
  /** The report store's directory. It need not exist yet. */
  reportsDir: string;
  limits?: Partial<ReportLimits>;
  /** Details of unusable reports, for the server's log only: may contain local paths. */
  log?: (fields: Record<string, unknown>, message: string) => void;
  /**
   * Stage 5: the job status of a report key (the job store only), when the API processes
   * reports. Called once per lookup, after the fresh listing and before the report is read.
   */
  processing?: ((key: ReportKey) => ReportProcessing | null) | null;
  /** Tests only. */
  hooks?: {
    /** Awaited once the read slot is held, before the file is opened to be read. */
    beforeRead?: (key: ReportKey) => Promise<void> | void;
    /** Passed to readBounded. */
    afterLstat?: () => void;
    /** Called between the fstat and the first read of a file that is really read. */
    beforeContent?: (path: string) => void;
    /** Called for each parse. */
    onParse?: (key: ReportKey) => void;
  };
}

/**
 * Bytes of the response budget kept for `processing` when the API processes reports (stage 5,
 * F064): the report is projected into `maxResponseBytes` less this, so the body with
 * `,"processing":{…}` appended still fits `maxResponseBytes`. The member's largest form (every
 * count a 16-digit safe integer, the longest state and code, a progress at its limits) is about
 * 300 bytes; a test checks it against this reserve.
 */
export const PROCESSING_RESERVE_BYTES = 512;

/** The `processing` member as appended to a lookup body; throws if it would exceed the reserve. */
export function processingMember(processing: ReportProcessing): Buffer {
  const member = Buffer.from(`,"processing":${JSON.stringify(processing)}`, "utf8");
  if (member.length > PROCESSING_RESERVE_BYTES) throw new Error("the processing member exceeds its reserved bytes"); // the reserve is wrong
  return member;
}

/**
 * An available lookup's serialized body (cached, projected within the budget less
 * PROCESSING_RESERVE_BYTES) with `processing` added as its last member: a copy of the body, never
 * a new projection, so the cached projection serves every job state.
 */
export function withProcessing(body: Buffer, processing: ReportProcessing): Buffer {
  if (body[body.length - 1] !== 0x7d) throw new Error("a serialized lookup must end with }");
  return Buffer.concat([body.subarray(0, body.length - 1), processingMember(processing), Buffer.from("}")]);
}

const errno = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const identityText = (i: FileIdentity) => `${i.dev}:${i.ino}:${i.size}:${i.mtimeNs}:${i.ctimeNs}`;
const keyText = (k: ReportKey) => `${k.server}/${k.repositoryId}/${k.revision}/${k.processorVersion}`;

export class ReportService implements ReportLookups {
  readonly limits: ReportLimits;
  /** What a report is projected into: the limits, less the processing reserve when processing is on (F064). */
  private readonly projection: ReportLimits;
  private readonly options: ReportServiceOptions;
  private readonly serverKeys: Map<string, string>;
  private readonly queue: ReadQueue;
  private readonly cache: ProjectionCache;
  /** Reads in progress or waiting, by report key and file identity: at most 1 + maxQueuedReads. */
  private readonly flights = new Map<string, Promise<Found>>();
  /** Set once the store could be opened; its root is then fixed. */
  private store: ReportStore | null = null;

  constructor(options: ReportServiceOptions) {
    this.options = options;
    this.limits = { ...REPORT_LIMITS, ...options.limits };
    this.projection = options.processing ? { ...this.limits, maxResponseBytes: this.limits.maxResponseBytes - PROCESSING_RESERVE_BYTES } : this.limits;
    this.serverKeys = new Map(options.servers.map(s => [s.id, serverKey(s.url)]));
    this.queue = new ReadQueue(this.limits.maxQueuedReads);
    this.cache = new ProjectionCache(this.limits.cacheBytes);
    // Opened now so that its root is resolved at startup. A store that is missing or not
    // trusted doesn't stop the server: browsing works without reports, and each lookup says why.
    try {
      const store = this.openStore();
      if (store === null) options.log?.({}, "the report store does not exist yet; reports will be shown as missing");
      else if (store instanceof StoreError) options.log?.({ reason: store.reason, detail: store.message }, "the report store is not trusted; reports will be shown as invalid");
    } catch (e) {
      options.log?.({ detail: errno(e) ?? String(e) }, "the report store could not be opened; reports will be shown as invalid");
    }
  }

  stats() {
    return { active: this.queue.active, waiting: this.queue.waiting, flights: this.flights.size, cacheBytes: this.cache.bytes, cacheEntries: this.cache.size };
  }

  async lookup(server: string, repository: string, revision: string, authorize?: (repositoryId: string) => void): Promise<ReportResponse> {
    const repositoryId = await this.freshId(server, repository);
    authorize?.(repositoryId);
    const key: ReportKey = { server: this.serverKeys.get(server)!, repositoryId, revision, processorVersion: PROCESSOR_VERSION };
    // The job first, then the report (stage 5): a job read as `succeeded` has published before
    // this read, so the report found below is that one or a newer one, never an older one.
    const processing = this.options.processing?.(key) ?? null;
    const found = await this.find(key);
    const json = (lookup: ReportLookup): ReportResponse => ({ state: lookup.state, body: Buffer.from(JSON.stringify(processing ? { ...lookup, processing } : lookup), "utf8") });
    switch (found.kind) {
      case "available": return { state: "available", body: processing ? withProcessing(found.body, processing) : found.body };
      case "missing": return json({ state: "missing", repositoryId, revision, otherProcessorVersions: this.otherVersions(key) });
      case "invalid":
        this.options.log?.({ key: keyText(key), reason: found.reason, detail: found.detail }, "a stored report can't be used");
        return json({ state: "invalid", repositoryId, revision, reason: found.reason });
    }
  }

  /** The repository's id from a listing made for this lookup (F020): the name map's TTL must never serve an old id. */
  private async freshId(server: string, name: string): Promise<string> {
    const named = (await this.options.repositories(server)).filter(r => r.name === name);
    if (named.length === 0) throw new BrowseError("repository_not_found", "repository not found");
    if (named.length > 1) throw new BrowseError("lore_error", "the server lists more than one repository with this name");
    if (!this.serverKeys.has(server)) throw new BrowseError("unknown_server", "unknown server");
    const id = named[0]!.id;
    if (!PATTERNS.repositoryId.test(id)) throw new BrowseError("lore_error", "the server gave an unexpected repository id");
    return id;
  }

  private async find(key: ReportKey): Promise<Found> {
    const keyId = keyText(key);
    let identity = "";
    const located = this.open(key, i => { identity = identityText(i); return true; }); // identified, not read
    if (located.kind !== "skipped") {
      this.cache.delete(keyId);
      return located.kind === "ok" ? { kind: "invalid", reason: "unreadable", detail: "not identified" } : located;
    }
    const cached = this.cache.get(keyId, identity);
    if (cached) return { kind: "available", body: cached };

    const flightId = `${keyId} ${identity}`;
    let flight = this.flights.get(flightId);
    if (!flight) {
      flight = this.queue.run(() => this.read(key, keyId)).finally(() => { this.flights.delete(flightId); });
      this.flights.set(flightId, flight);
    }
    return flight;
  }

  /** Reads, parses, validates and projects the report. Runs alone; gives other requests a turn between the steps. */
  private async read(key: ReportKey, keyId: string): Promise<Found> {
    const { hooks } = this.options;
    await hooks?.beforeRead?.(key);
    // The directories are checked again: this may have waited. A file another read has just cached isn't read again.
    let cached: Buffer | null = null;
    const file = this.open(key, i => {
      cached = this.cache.get(keyId, identityText(i));
      if (cached) return true;
      hooks?.beforeContent?.(this.store!.reportPath(key));
      return false;
    });
    if (cached) return { kind: "available", body: cached };
    if (file.kind === "skipped") throw new Error("unreachable: skipped without a cached body");
    if (file.kind !== "ok") return file;
    await nextTurn();

    hooks?.onParse?.(key);
    let value: unknown;
    try {
      // Fatal, so a path can't change meaning by losing invalid bytes; a byte order mark is not JSON.
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes));
    } catch {
      return { kind: "invalid", reason: "malformed_json", detail: "not UTF-8 JSON" };
    }
    await nextTurn();

    const checked = validateStoredReport(value, key, { malformedOutput: "list" });
    if (!checked.ok) return { kind: "invalid", reason: checked.reason, detail: checked.detail };
    await nextTurn();

    if (checked.malformed.length > 0) this.options.log?.({ key: keyId, files: checked.malformed.length }, "a stored report has malformed handler output");
    const body = projectReport(value as StoredReport, checked.malformed, this.projection);
    if (!body) return { kind: "invalid", reason: "too_large_to_show", detail: "the file entries alone exceed half of the response budget" };
    this.cache.set(keyId, identityText(file.identity), body);
    return { kind: "available", body };
  }

  /** The key's report file behind checked directories and one descriptor. `skip` sees its identity and may stop the read. */
  private open(key: ReportKey, skip: NonNullable<BoundedReadOptions["skip"]>): Exclude<ConditionalRead, { kind: "invalid" }> | Extract<Found, { kind: "invalid" }> {
    try {
      const store = this.store ?? this.openStore();
      if (store instanceof StoreError) throw store;
      if (!store || !store.checkRoot()) return { kind: "missing" };
      store.checkExisting(keyDirSegments(key)); // a missing directory makes the file missing too
      return readBounded(store.reportPath(key), this.limits.maxStoredBytes, { skip, afterLstat: this.options.hooks?.afterLstat });
    } catch (e) {
      if (e instanceof StoreError) return { kind: "invalid", reason: e.reason, detail: e.message };
      const code = errno(e);
      if (code === undefined) throw e; // a bug, not the filesystem
      return { kind: "invalid", reason: "unreadable", detail: code };
    }
  }

  /** The store, null when its directory doesn't exist (yet), or why it isn't trusted. Once opened, it stays. */
  private openStore(): ReportStore | StoreError | null {
    try {
      this.store = ReportStore.open(this.options.reportsDir);
      return this.store;
    } catch (e) {
      if (e instanceof StoreError) return e;
      if (errno(e) === "ENOENT") return null;
      throw e;
    }
  }

  private otherVersions(key: ReportKey): string[] {
    try {
      return this.store?.otherProcessorVersions(key) ?? [];
    } catch (e) {
      this.options.log?.({ key: keyText(key), detail: errno(e) ?? String(e) }, "could not list other report versions");
      return [];
    }
  }
}
