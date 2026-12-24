/**
 * The only module that calls the Lore SDK (@lore-vcs/sdk, the official
 * JavaScript binding of the Lore C API). Each call collects the operation's
 * events and checks its COMPLETE event: a non-zero status becomes a
 * LoreCallError carrying Lore's error code and message.
 *
 * Lore operations act on a local repository instance (`repositoryPath`), a
 * working tree or bare clone; the instance talks to the server.
 *
 * Native calls cannot be cancelled. A session may carry a guard, checked before
 * each call starts: browsing uses it to stop an operation that timed out from
 * starting new work. Calls that release resources (tree and storage closes)
 * skip the guard, so cleanup always runs.
 */
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreEventTag, LoreMetadataType, LoreSharedStoreMode } from "@lore-vcs/sdk/types/enums";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { LoreGlobalArgs } from "@lore-vcs/sdk/types/args";
import { redactSecret } from "./credentials.ts";

export class LoreCallError extends Error {
  readonly operation: string;
  readonly code: number;
  /**
   * Lore's own message, without the operation; may contain local paths, so keep it out of
   * client-facing text. This process's access token, if it appears, is redacted (F073).
   */
  readonly detail: string;
  constructor(operation: string, code: number, rawDetail: string) {
    const detail = redactLoreToken(rawDetail);
    super(`lore ${operation} failed (code ${code})${detail ? `: ${detail}` : ""}`);
    this.operation = operation;
    this.code = code;
    this.detail = detail;
  }
}

/** Lore error codes LoreHub acts on (seen live with Lore 0.14.0 and 0.15.0; see docs/lore-sdk-browsing.md, docs/lore-0.15.md). */
export const LoreErrorCodes = {
  /** Invalid arguments. Also what revisionTreeResolvePath returns for a path that does not exist. */
  INVALID_ARGUMENTS: 3,
  /** Not authenticated: no token, or one the server does not accept (seen with Lore 0.15.0). */
  UNAUTHENTICATED: 16,
  /** Not authorized: the token lacks the action (seen with Lore 0.15.0). */
  NOT_AUTHORIZED: 17,
  /** The server could not be reached (connection refused, unknown host). */
  DISCONNECTED: 28,
  /** Not found: an unknown revision hash, or an unknown repository name when cloning. */
  NOT_FOUND: 79,
  /** File not found (fileWrite by path). */
  FILE_NOT_FOUND: 82,
  /** Branch not found. */
  BRANCH_NOT_FOUND: 87,
  /** No revision at the place an expression names, e.g. `<hash>~<count>` past the first revision (seen with Lore 0.16.0). */
  REVISION_NOT_FOUND: 88,
  /** Repository not found. */
  REPOSITORY_NOT_FOUND: 89,
} as const;

type Fluent = { collectAsync(): Promise<LoreEvent[]> };

/**
 * One native Lore call, for diagnostics (T002: find which call stalls rather than raise
 * timeouts). `started` is sent when the call is issued, `finished` when its events are
 * collected or it fails; `id` pairs them. `code` is 0 on success, else the LoreCallError code.
 * Calls stopped by their guard never start and send nothing.
 */
export type LoreCallEvent =
  | { phase: "started"; id: number; operation: string }
  | { phase: "finished"; id: number; operation: string; durationMs: number; code: number };

let observer: ((event: LoreCallEvent) => void) | null = null;
let nextCallId = 1;

/**
 * Observe every native Lore call in this process (one observer at a time; diagnostics
 * only). Returns the previous observer so a caller can restore it. The observer must be
 * cheap; anything it throws is ignored.
 */
export function observeLoreCalls(fn: ((event: LoreCallEvent) => void) | null): ((event: LoreCallEvent) => void) | null {
  const previous = observer;
  observer = fn;
  return previous;
}

function notify(event: LoreCallEvent): void {
  try {
    observer?.(event);
  } catch {
    // Diagnostics must never change a call's outcome.
  }
}

/**
 * Runs one native call: checks the guard, collects the events, turns a failure into a
 * LoreCallError, and reports the call to the observer. Exported for tests only; other
 * modules use LoreSession and listRepositories.
 */
export async function call(operation: string, run: () => Fluent, guard?: () => void): Promise<LoreEvent[]> {
  guard?.();
  const id = nextCallId++;
  const start = performance.now();
  let code = -1;
  notify({ phase: "started", id, operation });
  try {
    let events: LoreEvent[];
    try {
      events = await run().collectAsync();
    } catch (e) {
      // The SDK rejects with LoreError, which carries Lore's error code and detail.
      if (e instanceof LoreError) throw new LoreCallError(operation, e.errorDetail?.errorCode || e.returnCode, String(e.errorDetail?.message || e.message));
      throw new LoreCallError(operation, -1, e instanceof Error ? e.message : String(e));
    }
    const done = events.find(e => e.tag === LoreEventTag.COMPLETE);
    if (!done || done.tag !== LoreEventTag.COMPLETE) throw new LoreCallError(operation, -1, "no completion event");
    if (done.data.status !== 0) throw new LoreCallError(operation, done.data.status, String(done.data.error?.message ?? ""));
    code = 0;
    return events;
  } catch (e) {
    if (e instanceof LoreCallError) code = e.code;
    throw e;
  } finally {
    notify({ phase: "finished", id, operation, durationMs: performance.now() - start, code });
  }
}

/** Events of one tag, narrowed to that tag's type. */
function ofTag<T extends LoreEventTag>(events: LoreEvent[], tag: T): Extract<LoreEvent, { tag: T }>[] {
  return events.filter((e): e is Extract<LoreEvent, { tag: T }> => e.tag === tag);
}

export interface Address { hash: string; context: string }
export interface RepositoryData { id: string; name: string; remoteUrl: string; defaultBranchName: string; description: string }
export interface RevisionData { revision: string; revisionNumber: number; parents: [string, string] }
/** One entry of a revision's delta against its parent (`revisionInfo` with `delta`). Carries no content address. */
export interface DeltaEntry { path: string; action: number; isFile: boolean; modified: boolean; size: number; fromPath: string }

export interface DiffEntry {
  path: string;
  action: number;
  oldIsFile: boolean;
  newIsFile: boolean;
  oldAddress: Address;
  newAddress: Address;
  fromPath: string;
}

/** One repository on a server (`repositoryList`). Lore returns nothing else per repository. */
export interface RepositoryListing { id: string; name: string }

/** Where a `branchList` entry comes from: 0 the instance's own pointer, 1 the server. Only REMOTE is current for a bare clone that is never synced. */
export const BranchLocation = { LOCAL: 0, REMOTE: 1 } as const;

export interface BranchData { location: number; id: string; name: string; latest: string; created: number; archived: boolean }

/** Revision metadata values LoreHub reads: strings, numbers and booleans. Other metadata types are left out. */
export type MetadataValue = string | number | boolean;

export interface RevisionWithMetadata extends RevisionData { metadata: Record<string, MetadataValue> }

/**
 * One revision that changed a file (`fileHistory`): the file's path as of that revision, what
 * happened to it (LoreFileAction) and, for a move or copy, the path it came from ("" otherwise).
 */
export interface FileRevisionData extends RevisionWithMetadata { path: string; fromPath: string; action: number }

/** A node of a loaded revision tree. kind: 0 directory, 1 file, 2 link (lore_node_type_t). */
export interface TreeNode { nodeId: number; name: string; kind: number; size: number; address: Address }
/** A tree node with its mode bits (Lore reads bit 0 as the executable bit). */
export interface ModeTreeNode extends TreeNode { mode: number }

/** Repository details from `repositoryInfo` beyond RepositoryData. */
export interface RepositoryDetailData extends RepositoryData { created: number }

function metadataValue(value: { tagName: string; data: unknown }): MetadataValue | undefined {
  switch (value.tagName) {
    case "string": return String(value.data);
    case "numeric": return Number(value.data); // timestamps in ms fit a double exactly
    case "boolean": return Boolean(value.data);
    default: return undefined;
  }
}

/**
 * Revision entries, each with the METADATA events that directly follow it. Used for
 * `revisionHistory` (REVISION_HISTORY_ENTRY) and `revisionInfo` with metadata (REVISION_INFO),
 * whose metadata events come right after the revision event, before any delta entries.
 */
export function revisionsWithMetadata(events: LoreEvent[], tag: LoreEventTag.REVISION_HISTORY_ENTRY | LoreEventTag.REVISION_INFO): RevisionWithMetadata[] {
  return withMetadata(events, tag, () => ({}));
}

/** `fileHistory` entries (FILE_HISTORY), each with its revision's metadata, which follows it as above. */
export function fileRevisions(events: LoreEvent[]): FileRevisionData[] {
  return withMetadata(events, LoreEventTag.FILE_HISTORY, data => {
    const d = data as { path: string; fromPath: string; action: number };
    return { path: d.path, fromPath: d.fromPath, action: d.action };
  });
}

function withMetadata<T extends object>(events: LoreEvent[], tag: LoreEventTag, more: (data: unknown) => T): Array<RevisionWithMetadata & T> {
  const out: Array<RevisionWithMetadata & T> = [];
  let current: RevisionWithMetadata | null = null;
  for (const e of events) {
    if (e.tag === tag) {
      const d = e.data as { revision: string; revisionNumber: number; parent: [string, string] };
      const entry = { revision: d.revision, revisionNumber: d.revisionNumber, parents: [d.parent[0], d.parent[1]] as [string, string], metadata: {}, ...more(e.data) };
      current = entry;
      out.push(entry);
    } else if (e.tag === LoreEventTag.METADATA && current) {
      const v = metadataValue(e.data.value as { tagName: string; data: unknown });
      if (v !== undefined) current.metadata[e.data.key] = v;
    } else if (e.tag !== LoreEventTag.LOG) {
      current = null; // metadata belongs only to the revision event right before it
    }
  }
  return out;
}

/** The access token every SDK call in this process sends (credentials.ts), or none. */
let accessToken: string | null = null;

/**
 * Sets the Lore access token for every later SDK call of this process (`accessToken` global:
 * no exchange with an auth service). Null: calls send none. The caller has checked that its
 * servers are `lores://` or loopback (credentials.ts `checkTokenServers`).
 */
export function useLoreAccessToken(token: string | null): void {
  accessToken = token;
}

/**
 * `text` without this process's access token (F073): for anything that may carry Lore's or the
 * SDK's diagnostics into a log. LoreCallError messages are already redacted.
 */
export function redactLoreToken(text: string): string {
  return redactSecret(text, accessToken);
}

const auth = (globals: LoreGlobalArgs): LoreGlobalArgs => (accessToken === null ? globals : { ...globals, accessToken });

/** `lore_repository_list`: the repositories on a server. Needs no local instance; `workingDirectory` is any existing directory. */
export async function listRepositories(url: string, workingDirectory: string, guard?: () => void): Promise<RepositoryListing[]> {
  const events = await call("repository list", () => lore.repositoryList(auth({ workingDirectory }), { url }), guard);
  return ofTag(events, LoreEventTag.REPOSITORY_LIST_ENTRY).map(({ data: d }) => ({ id: String(d.id), name: d.name }));
}

/** What `createRepository` asks Lore for: LoreHub chooses the id, so a retry with the same id and name is idempotent in Lore. */
export interface RepositorySpec { id: string; name: string; description: string }

/**
 * `lore_repository_create` (self-service S2, docs/repository-provisioning.md): creates repository
 * `spec.name` with id `spec.id` on server `url` (canonical, `lore://host:port`), with `token`
 * for this call only. The process-wide browsing token (useLoreAccessToken) is never sent here,
 * and `token` is never set for any other call. The SDK also makes a local instance in
 * `directory` (an empty directory, its own store), which the caller removes. A failure's
 * detail is redacted of `token` as well as of the process token. The answer's id and name are
 * Lore's own; the caller confirms the outcome by listing, never by this answer alone.
 */
export async function createRepository(url: string, directory: string, spec: RepositorySpec, token: string): Promise<RepositoryListing> {
  try {
    const events = await call("repository create", () => lore.repositoryCreate({ repositoryPath: directory, workingDirectory: directory, accessToken: token }, {
      repositoryUrl: `${url}/${spec.name}`, id: spec.id, description: spec.description, useSharedStore: LoreSharedStoreMode.DISABLED,
    }));
    const [e] = ofTag(events, LoreEventTag.REPOSITORY_CREATE);
    if (!e) throw new LoreCallError("repository create", -1, "no repository create event");
    return { id: String(e.data.id), name: e.data.name };
  } catch (e) {
    if (e instanceof LoreCallError) throw new LoreCallError(e.operation, e.code, redactSecret(e.detail, token));
    throw e;
  }
}

export interface CloneOptions {
  /**
   * Keep the clone's data in its own directory rather than a machine-wide shared store,
   * whatever the machine's setting. Used for the browser's server-owned clones.
   */
  ownStore?: boolean;
}

/** A session on one local repository instance. */
export class LoreSession {
  readonly instancePath: string;
  private readonly baseGlobals: LoreGlobalArgs;
  private readonly guard?: () => void;
  private nextId = 1;

  /**
   * `guard` runs before every call except closes, and throws to stop new work. With `detached`
   * there is no instance: `instancePath` is only an existing working directory, and just the
   * storage and revision tree calls work, on a store opened with memoryStoreOpen.
   */
  constructor(instancePath: string, guard?: () => void, detached = false) {
    this.instancePath = instancePath;
    this.guard = guard;
    // Relative paths in a call resolve against workingDirectory, not this process's directory.
    this.baseGlobals = detached ? { workingDirectory: instancePath } : { repositoryPath: instancePath, workingDirectory: instancePath };
  }

  /** The globals of a call: the instance, plus the process's access token if one is set. */
  private get globals(): LoreGlobalArgs {
    return auth(this.baseGlobals);
  }

  /** The same instance, with a guard checked before every call except closes. */
  guarded(guard: () => void): LoreSession {
    return new LoreSession(this.instancePath, guard);
  }

  private call(operation: string, run: () => Fluent): Promise<LoreEvent[]> {
    return call(operation, run, this.guard);
  }

  /** Clone `url` into `path` (an empty directory); `bare` fetches no file content. */
  static async clone(url: string, path: string, bare: boolean, options: CloneOptions = {}, guard?: () => void): Promise<LoreSession> {
    await call("repository clone", () => lore.repositoryClone(auth({ repositoryPath: path, workingDirectory: path }), {
      repositoryUrl: url, bare, ...(options.ownStore && { useSharedStore: LoreSharedStoreMode.DISABLED }),
    }), guard);
    return new LoreSession(path);
  }

  /** `lore_repository_info`: the instance's repository. */
  async repository(): Promise<RepositoryDetailData> {
    const [e] = ofTag(await this.call("repository info", () => lore.repositoryInfo(this.globals, {})), LoreEventTag.REPOSITORY_DATA);
    if (!e) throw new LoreCallError("repository info", -1, "no repository data event");
    const d = e.data;
    return { id: String(d.id), name: d.name, remoteUrl: d.remoteUrl, defaultBranchName: d.defaultBranchName, description: d.description, created: d.created };
  }

  /** `lore_revision_info`: a revision's hash, number and parents. Empty `revision` is the instance's current revision. */
  async revision(revision: string): Promise<RevisionData> {
    const [e] = ofTag(await this.call("revision info", () => lore.revisionInfo(this.globals, { revision, delta: false, metadata: false })), LoreEventTag.REVISION_INFO);
    if (!e) throw new LoreCallError("revision info", -1, "no revision info event");
    return { revision: e.data.revision, revisionNumber: e.data.revisionNumber, parents: [e.data.parent[0], e.data.parent[1]] };
  }

  /** `lore_revision_info` with `metadata`: hash, number, parents and the revision's metadata (message, timestamp, branch). */
  async revisionWithMetadata(revision: string): Promise<RevisionWithMetadata> {
    const events = await this.call("revision info", () => lore.revisionInfo(this.globals, { revision, delta: false, metadata: true }));
    const [r] = revisionsWithMetadata(events, LoreEventTag.REVISION_INFO);
    if (!r) throw new LoreCallError("revision info", -1, "no revision info event");
    return r;
  }

  /**
   * `lore_revision_history` from `revision` (included), newest first, at most `length` entries,
   * each with its metadata. Follows parents across branch points.
   */
  async history(revision: string, length: number): Promise<RevisionWithMetadata[]> {
    const events = await this.call("revision history", () => lore.revisionHistory(this.globals, { revision, length }));
    return revisionsWithMetadata(events, LoreEventTag.REVISION_HISTORY_ENTRY);
  }

  /**
   * `lore_file_history`: the revisions up to `revision` that changed the file at `path`, newest
   * first, each with its metadata. Lore may return one more than `length`. It follows moves and
   * stops at the file's latest addition, even when an earlier file had the same path. A path with
   * no file at `revision` is looked for in the `depth` revisions before it (10 when not given);
   * FILE_NOT_FOUND (82) when none had it. Merges: docs/lore-sdk-browsing.md, "Per-path history".
   */
  async fileHistory(path: string, revision: string, length: number, depth: number): Promise<FileRevisionData[]> {
    return fileRevisions(await this.call("file history", () => lore.fileHistory(this.globals, { path, revision, length, depth })));
  }

  /**
   * `lore_branch_list` with the global `remote` flag: the server's branches, each entry with
   * location REMOTE (1), the server's current heads. Lore 0.15 lists only the instance's own
   * (stale, for a clone that is never synced) local branches unless `remote` is set; Lore 0.14
   * listed both locations by default and lists only the server's with the flag too.
   */
  async branches(): Promise<BranchData[]> {
    const events = await this.call("branch list", () => lore.branchList({ ...this.globals, remote: true }, { archived: false }));
    return ofTag(events, LoreEventTag.BRANCH_LIST_ENTRY).map(({ data: d }) => ({
      location: d.location, id: String(d.id), name: d.name, latest: d.latest, created: d.created, archived: Boolean(d.archived),
    }));
  }

  /**
   * `lore_storage_open` on this instance: a storage handle. Release it with storageClose.
   *
   * `remoteUrl` (`lore://host:port`) lets trees loaded against the handle fetch what the
   * local store lacks from that server. Without it a handle reads only the local store, and
   * on a fresh bare clone a revision tree's directories can't be listed or resolved
   * (Lore 0.14: "parent node id is unknown or not a directory"; see docs/lore-sdk-browsing.md).
   */
  async storageOpen(remoteUrl?: string): Promise<number> {
    const [e] = ofTag(await this.call("storage open", () => lore.storageOpen(this.globals, {
      repositoryPath: this.instancePath,
      ...(remoteUrl && { hasRemoteConfig: true, remoteConfig: { remoteUrl } }),
    })), LoreEventTag.STORAGE_OPENED);
    if (!e) throw new LoreCallError("storage open", -1, "no storage opened event");
    return e.data.handleId;
  }

  /**
   * `lore_storage_open` of a new in-memory store with `remoteUrl` as its remote: trees and
   * content of any repository on that server, by repository id, without a clone or any file of
   * Lore's on disk (Lore 0.16.0). What it fetches is checked against its content hash. Release
   * it with storageClose.
   */
  async memoryStoreOpen(remoteUrl: string): Promise<number> {
    const [e] = ofTag(await this.call("storage open", () => lore.storageOpen(this.globals, {
      inMemory: true, repositoryPath: "", hasRemoteConfig: true, remoteConfig: { remoteUrl },
    })), LoreEventTag.STORAGE_OPENED);
    if (!e) throw new LoreCallError("storage open", -1, "no storage opened event");
    return e.data.handleId;
  }

  /**
   * `lore_storage_get_file`: writes each item's whole content, by its address in `partition` (the
   * repository id), to its `path` on disk. Fails unless every item was written.
   */
  async getFiles(store: number, partition: string, items: Array<{ address: Address; path: string }>): Promise<void> {
    if (items.length === 0) return;
    const events = await this.call("storage get file", () => lore.storageGetFile(this.globals, {
      handle: { handleId: store },
      items: items.map((it, i) => ({ id: i + 1, partition, address: it.address, path: it.path, offset: 0, length: 0, localCache: false })),
    }));
    const done = new Set<number>();
    for (const { data: d } of ofTag(events, LoreEventTag.STORAGE_GET_ITEM_COMPLETE)) {
      const code = d.error?.errorCode ?? 0;
      if (code !== 0) throw new LoreCallError("storage get file", code, String(d.error?.message ?? ""));
      done.add(d.id);
    }
    if (done.size !== items.length) throw new LoreCallError("storage get file", -1, `${done.size} of ${items.length} files were written`);
  }

  /** `lore_storage_close`. Not guarded: cleanup always runs. */
  async storageClose(handleId: number): Promise<void> {
    await call("storage close", () => lore.storageClose(this.globals, { handle: { handleId } }));
  }

  /**
   * `lore_revision_graph_branch_resolve` with the global `remote` flag, through `store`: one
   * branch of `repositoryId` as the server holds it now (location REMOTE). The name compares
   * regardless of case; the record carries the branch's own spelling.
   *
   * Unlike `branches()`, this is not answered from the server's shared branch-list reads
   * (Lore 0.15 `branch_list_share_window_millis`), so it sees a push made a moment ago, and it
   * writes nothing into the instance (branchInfo with `remote` records the branch in the
   * clone). A missing or archived branch, or an unknown repository id, fails with
   * BRANCH_NOT_FOUND (87). Seen live with Lore 0.14.0 and 0.15.0; see docs/lore-0.15.md.
   */
  async resolveRemoteBranch(store: number, repositoryId: string, name: string): Promise<BranchData> {
    const id = this.nextId++;
    const events = await this.call("branch resolve", () => lore.revisionGraphBranchResolve({ ...this.globals, remote: true }, {
      id, store: { handleId: store }, repository: repositoryId, name,
    }));
    const [e] = ofTag(events, LoreEventTag.REVISION_GRAPH_BRANCH).filter(({ data: d }) => d.location === BranchLocation.REMOTE);
    if (!e) throw new LoreCallError("branch resolve", LoreErrorCodes.BRANCH_NOT_FOUND, "no remote branch record");
    const d = e.data;
    return { location: d.location, id: String(d.branch), name: d.name, latest: d.latest, created: d.created, archived: Boolean(d.archived) };
  }

  /** `lore_revision_tree_load`: a tree handle for `revision` of `repositoryId`. Release it with treeClose. */
  async treeLoad(store: number, repositoryId: string, revision: string): Promise<number> {
    const [e] = ofTag(await this.call("revision tree load", () => lore.revisionTreeLoad(this.globals, { store: { handleId: store }, repository: repositoryId, revisionHash: revision })), LoreEventTag.REVISION_TREE_LOADED);
    if (!e) throw new LoreCallError("revision tree load", -1, "no tree loaded event");
    return e.data.handleId;
  }

  /** `lore_revision_tree_close`, checking the per-call error code as well as the call status. Not guarded. */
  async treeClose(tree: number): Promise<void> {
    const id = this.nextId++;
    const [e] = ofTag(await call("revision tree close", () => lore.revisionTreeClose(this.globals, { id, handle: { handleId: tree } })), LoreEventTag.REVISION_TREE_CLOSE_COMPLETE);
    if (e && e.data.errorCode !== 0) throw new LoreCallError("revision tree close", e.data.errorCode, "");
  }

  /** `lore_revision_tree_resolve_path`: the node at `path` ("" is the root), or null when no node has that path. */
  async treeResolve(tree: number, path: string): Promise<number | null> {
    const id = this.nextId++;
    let events: LoreEvent[];
    try {
      events = await this.call("revision tree resolve path", () => lore.revisionTreeResolvePath(this.globals, { id, handle: { handleId: tree }, path }));
    } catch (e) {
      // Lore 0.14 reports a path that does not exist as invalid arguments ("path does not resolve to a node").
      if (e instanceof LoreCallError && e.code === LoreErrorCodes.INVALID_ARGUMENTS) return null;
      throw e;
    }
    const [done] = ofTag(events, LoreEventTag.REVISION_TREE_RESOLVE_PATH_COMPLETE);
    if (!done) throw new LoreCallError("revision tree resolve path", -1, "no resolve path event");
    if (done.data.errorCode !== 0) throw new LoreCallError("revision tree resolve path", done.data.errorCode, "");
    return done.data.nodeId;
  }

  /** `lore_revision_tree_node_info`: one node's record. */
  async treeNodeInfo(tree: number, nodeId: number): Promise<TreeNode> {
    const id = this.nextId++;
    const [e] = ofTag(await this.call("revision tree node info", () => lore.revisionTreeNodeInfo(this.globals, { id, handle: { handleId: tree }, nodeId })), LoreEventTag.REVISION_TREE_NODE_INFO);
    if (!e) throw new LoreCallError("revision tree node info", -1, "no node info event");
    if (e.data.errorCode !== 0) throw new LoreCallError("revision tree node info", e.data.errorCode, "");
    const d = e.data;
    return { nodeId: d.nodeId, name: d.name, kind: d.kind, size: d.size, address: { hash: d.address.hash, context: d.address.context } };
  }

  /**
   * `lore_revision_tree_list_children` of a directory node. Lore may report a child twice
   * while the tree changes; repeats are dropped by node id. Every child's error code is checked.
   */
  async treeChildren(tree: number, nodeId: number): Promise<TreeNode[]> {
    const id = this.nextId++;
    const events = await this.call("revision tree list children", () => lore.revisionTreeListChildren(this.globals, { id, handle: { handleId: tree }, parentNodeId: nodeId }));
    const seen = new Set<number>();
    const out: TreeNode[] = [];
    for (const { data: d } of ofTag(events, LoreEventTag.REVISION_TREE_CHILD)) {
      if (d.errorCode !== 0) throw new LoreCallError("revision tree list children", d.errorCode, "");
      if (seen.has(d.nodeId)) continue;
      seen.add(d.nodeId);
      out.push({ nodeId: d.nodeId, name: d.name, kind: d.kind, size: d.size, address: { hash: d.address.hash, context: d.address.context } });
    }
    return out;
  }

  /** `lore_revision_info` with `delta`: the revision's entries against its parent. Works on a first revision, which `diff` cannot take. */
  async delta(revision: string): Promise<DeltaEntry[]> {
    const events = await this.call("revision info", () => lore.revisionInfo(this.globals, { revision, delta: true, metadata: false }));
    return ofTag(events, LoreEventTag.REVISION_INFO_DELTA).map(({ data: d }) => ({
      path: d.path, action: d.action, isFile: Boolean(d.flagFile), modified: Boolean(d.flagModify), size: d.size, fromPath: d.fromPath,
    }));
  }

  /** `lore_revision_diff`: every entry that differs from `source` to `target`. */
  async diff(source: string, target: string): Promise<DiffEntry[]> {
    const events = await this.call("revision diff", () => lore.revisionDiff(this.globals, { revisionSource: source, revisionTarget: target, paths: [] }));
    return ofTag(events, LoreEventTag.REVISION_DIFF_FILE).map(({ data: d }) => ({
      path: d.path,
      action: d.action,
      oldIsFile: Boolean(d.oldIsFile),
      newIsFile: Boolean(d.newIsFile),
      oldAddress: { hash: d.oldAddress.hash, context: d.oldAddress.context },
      newAddress: { hash: d.newAddress.hash, context: d.newAddress.context },
      fromPath: d.fromPath,
    }));
  }

  /** `lore_file_write` by content address: writes the content to `output` on disk. */
  async writeContent(address: string, output: string): Promise<void> {
    await this.call("file write", () => lore.fileWrite(this.globals, { address, output }));
  }

  /** `lore_file_write` by repository path and revision: writes the file as it is in `revision` to `output`. */
  async writeFileAt(path: string, revision: string, output: string): Promise<void> {
    await this.call("file write", () => lore.fileWrite(this.globals, { path, revision, output }));
  }

  // ---------------------------------------------------------------- revision-tree writes (G1 import)
  //
  // The memory-based revision-tree API of Lore 0.15.0 (lore_revision_tree_*): builds a revision
  // without a working tree, with caller-set metadata, then publishes the branch. Verified live
  // with Lore 0.15.0; see docs/git-import.md. Used only by the Git importer (packages/git-import).

  /**
   * `lore_revision_tree_list_children`, with each child's mode (Lore reads bit 0 as executable).
   * Repeats are dropped by node id; every child's error code is checked.
   */
  async treeEntries(tree: number, nodeId: number): Promise<ModeTreeNode[]> {
    const id = this.nextId++;
    const events = await this.call("revision tree list children", () => lore.revisionTreeListChildren(this.globals, { id, handle: { handleId: tree }, parentNodeId: nodeId }));
    const seen = new Set<number>();
    const out: ModeTreeNode[] = [];
    for (const { data: d } of ofTag(events, LoreEventTag.REVISION_TREE_CHILD)) {
      if (d.errorCode !== 0) throw new LoreCallError("revision tree list children", d.errorCode, "");
      if (seen.has(d.nodeId)) continue;
      seen.add(d.nodeId);
      out.push({ nodeId: d.nodeId, name: d.name, kind: d.kind, size: d.size, mode: d.mode, address: { hash: d.address.hash, context: d.address.context } });
    }
    return out;
  }

  /** `lore_revision_tree_info`: the loaded revision's parents, author identity and creation time. */
  async treeInfo(tree: number): Promise<{ revision: string; parents: [string, string]; creationTimestamp: number; authorIdentity: string }> {
    const id = this.nextId++;
    const [e] = ofTag(await this.call("revision tree info", () => lore.revisionTreeInfo(this.globals, { id, handle: { handleId: tree } })), LoreEventTag.REVISION_TREE_INFO);
    if (!e) throw new LoreCallError("revision tree info", -1, "no tree info event");
    if (e.data.errorCode !== 0) throw new LoreCallError("revision tree info", e.data.errorCode, "");
    return { revision: e.data.revision, parents: [e.data.parent[0], e.data.parent[1]], creationTimestamp: e.data.creationTimestamp, authorIdentity: e.data.authorIdentity };
  }

  /**
   * `lore_storage_put`: stores each buffer in `partition` (the repository id) under its own
   * `context` (the file id the node will carry), uploading it to the store's remote. Fails unless
   * every item is stored remotely. Returns the addresses in item order.
   */
  async put(store: number, partition: string, items: Array<{ context: string; data: Uint8Array }>): Promise<Address[]> {
    if (items.length === 0) return [];
    const events = await this.call("storage put", () => lore.storagePut(this.globals, {
      handle: { handleId: store },
      items: items.map((it, i) => ({ id: i + 1, partition, context: it.context, data: it.data, remoteWrite: true, localCache: false, remoteQuery: false, fixedSizeChunk: 0 })),
    }));
    return this.#putResults("storage put", events, items.length);
  }

  /** `lore_storage_put_file`: as put, reading each item's bytes from a local file (large Git LFS objects). */
  async putFile(store: number, partition: string, items: Array<{ context: string; path: string }>): Promise<Address[]> {
    if (items.length === 0) return [];
    const events = await this.call("storage put file", () => lore.storagePutFile(this.globals, {
      handle: { handleId: store },
      items: items.map((it, i) => ({ id: i + 1, partition, context: it.context, path: it.path, remoteWrite: true, localCache: false, remoteQuery: false, skipHoles: false, fixedSizeChunk: 0 })),
    }));
    return this.#putResults("storage put file", events, items.length);
  }

  #putResults(operation: string, events: LoreEvent[], count: number): Address[] {
    const out: Address[] = new Array(count);
    for (const { data: d } of ofTag(events, LoreEventTag.STORAGE_PUT_ITEM_COMPLETE)) {
      const code = d.error?.errorCode ?? 0;
      if (code !== 0) throw new LoreCallError(operation, code, String(d.error?.message ?? ""));
      if (!d.storedRemote) throw new LoreCallError(operation, -1, "content was not stored on the server");
      out[d.id - 1] = { hash: d.address.hash, context: d.address.context };
    }
    for (let i = 0; i < count; i++) if (!out[i]) throw new LoreCallError(operation, -1, `no result for item ${i + 1}`);
    return out;
  }

  /**
   * `lore_revision_tree_add`: adds `entries` (each under an existing node) and returns the new
   * node ids in entry order. One bad entry rejects the whole batch.
   */
  async treeAdd(tree: number, entries: Array<{ parent: number; name: string; kind: number; mode: number; size: number; address: Address }>): Promise<number[]> {
    if (entries.length === 0) return [];
    const events = await this.call("revision tree add", () => lore.revisionTreeAdd(this.globals, {
      batchId: this.nextId++, handle: { handleId: tree },
      entries: entries.map((e, i) => ({ entryId: i + 1, parentNodeId: e.parent, parentEntryIndex: 0, name: e.name, kind: e.kind, mode: e.mode, size: e.size, address: e.address })),
    }));
    this.#batchOk("revision tree add", events);
    const out: number[] = new Array(entries.length);
    for (const { data: d } of ofTag(events, LoreEventTag.REVISION_TREE_ADD_COMPLETE)) {
      if (d.errorCode !== 0) throw new LoreCallError("revision tree add", d.errorCode, `entry ${d.entryId}`);
      out[d.entryId - 1] = d.nodeId;
    }
    for (let i = 0; i < entries.length; i++) if (out[i] === undefined) throw new LoreCallError("revision tree add", -1, `no result for entry ${i + 1}`);
    return out;
  }

  /** `lore_revision_tree_modify`: rewrites file nodes' mode, size and content address. */
  async treeModify(tree: number, entries: Array<{ nodeId: number; mode: number; size: number; address: Address }>): Promise<void> {
    if (entries.length === 0) return;
    const events = await this.call("revision tree modify", () => lore.revisionTreeModify(this.globals, {
      batchId: this.nextId++, handle: { handleId: tree },
      entries: entries.map((e, i) => ({ entryId: i + 1, nodeId: e.nodeId, mode: e.mode, size: e.size, address: e.address })),
    }));
    this.#batchOk("revision tree modify", events);
    for (const { data: d } of ofTag(events, LoreEventTag.REVISION_TREE_MODIFY_COMPLETE)) {
      if (d.errorCode !== 0) throw new LoreCallError("revision tree modify", d.errorCode, `entry ${d.entryId}`);
    }
  }

  /** `lore_revision_tree_delete`: removes whole subtrees (the nodes and everything under them). */
  async treeDelete(tree: number, nodeIds: number[]): Promise<void> {
    if (nodeIds.length === 0) return;
    const events = await this.call("revision tree delete", () => lore.revisionTreeDelete(this.globals, {
      batchId: this.nextId++, handle: { handleId: tree }, entries: nodeIds.map((nodeId, i) => ({ entryId: i + 1, nodeId })),
    }));
    this.#batchOk("revision tree delete", events);
    for (const { data: d } of ofTag(events, LoreEventTag.REVISION_TREE_DELETE_COMPLETE)) {
      if (d.errorCode !== 0) throw new LoreCallError("revision tree delete", d.errorCode, `entry ${d.entryId}`);
    }
  }

  /**
   * `lore_revision_tree_move`: gives nodes another name or folder, keeping their file ids and what
   * is below them. The only way to change the case of a name: Lore compares names without their
   * case, so a node deleted and added again under the other spelling comes back under the first one
   * (docs/git-import.md, "Letter case"). One bad entry rejects the whole batch.
   */
  async treeMove(tree: number, entries: Array<{ nodeId: number; parent: number; name: string }>): Promise<void> {
    if (entries.length === 0) return;
    const events = await this.call("revision tree move", () => lore.revisionTreeMove(this.globals, {
      batchId: this.nextId++, handle: { handleId: tree },
      entries: entries.map((e, i) => ({ entryId: i + 1, nodeId: e.nodeId, destinationParentId: e.parent, dstName: e.name })),
    }));
    this.#batchOk("revision tree move", events);
    for (const { data: d } of ofTag(events, LoreEventTag.REVISION_TREE_MOVE_COMPLETE)) {
      if (d.errorCode !== 0) throw new LoreCallError("revision tree move", d.errorCode, `entry ${d.entryId}`);
    }
  }

  /**
   * `lore_revision_tree_metadata_set`: the next commit's metadata. Strings and numbers are stored
   * as such; a `{ context }` value is stored as a context (the `branch` key takes the branch id).
   */
  async treeMetadataSet(tree: number, values: Record<string, string | number | { context: string }>): Promise<void> {
    const entries = Object.entries(values).map(([key, v], i) => ({
      entryId: i + 1, key,
      value: typeof v === "number" ? { tag: LoreMetadataType.NUMERIC, tagName: "numeric", data: v }
        : typeof v === "string" ? { tag: LoreMetadataType.STRING, tagName: "string", data: v }
        : { tag: LoreMetadataType.CONTEXT, tagName: "context", data: v.context },
    }));
    const events = await this.call("revision tree metadata set", () => lore.revisionTreeMetadataSet(this.globals, {
      batchId: this.nextId++, handle: { handleId: tree }, entries: entries as never,
    }));
    this.#batchOk("revision tree metadata set", events);
  }

  /**
   * `lore_revision_tree_commit` with `remote_write`: freezes the tree into a new revision on the
   * loaded revision's branch (or the `branch` metadata's) and uploads it. The server's branch
   * does not move until branchPush. Returns the new revision hash.
   */
  async treeCommit(tree: number): Promise<string> {
    const id = this.nextId++;
    const events = await this.call("revision tree commit", () => lore.revisionTreeCommit(this.globals, {
      id, handle: { handleId: tree }, options: { remoteWrite: true, parentOther: "" },
    }));
    const [e] = ofTag(events, LoreEventTag.REVISION_TREE_COMMIT_COMPLETE);
    if (!e) throw new LoreCallError("revision tree commit", -1, "no commit event");
    if (e.data.errorCode !== 0) throw new LoreCallError("revision tree commit", e.data.errorCode, "");
    return e.data.revisionHash;
  }

  /** `lore_revision_graph_branch_list` of the instance's own (local) branches. */
  async localBranches(store: number, repositoryId: string): Promise<BranchData[]> {
    const id = this.nextId++;
    const events = await this.call("branch list", () => lore.revisionGraphBranchList({ ...this.globals, local: true }, { id, store: { handleId: store }, repository: repositoryId }));
    return ofTag(events, LoreEventTag.REVISION_GRAPH_BRANCH).filter(({ data: d }) => d.location === BranchLocation.LOCAL).map(({ data: d }) => ({
      location: d.location, id: String(d.branch), name: d.name, latest: d.latest, created: d.created, archived: Boolean(d.archived),
    }));
  }

  /**
   * `lore_revision_graph_branch_push` without force or merge: publishes the branch's local
   * history. Fails with code 41 when the server's branch has moved off the revision it builds on.
   * Returns the server's latest revision after the push.
   */
  async branchPush(store: number, repositoryId: string, branchId: string): Promise<string> {
    const id = this.nextId++;
    const events = await this.call("branch push", () => lore.revisionGraphBranchPush(this.globals, {
      id, store: { handleId: store }, repository: repositoryId, branch: branchId, options: { force: false, fastForwardMerge: false },
    }));
    const [e] = ofTag(events, LoreEventTag.REVISION_GRAPH_BRANCH_PUSHED);
    if (!e) throw new LoreCallError("branch push", -1, "no pushed event");
    return e.data.remoteLatest;
  }

  #batchOk(operation: string, events: LoreEvent[]): void {
    const [b] = ofTag(events, LoreEventTag.REVISION_TREE_BATCH_COMPLETE);
    if (!b) throw new LoreCallError(operation, -1, "no batch complete event");
    if (b.data.errorCode !== 0) throw new LoreCallError(operation, b.data.errorCode, "");
  }

  // Used only to seed a test repository.
  async stage(paths: string[]): Promise<void> {
    await call("file stage", () => lore.fileStage(this.globals, { paths, scan: true }));
  }

  async commit(message: string): Promise<string> {
    const events = await call("revision commit", () => lore.revisionCommit(this.globals, { message }));
    const [e] = ofTag(events, LoreEventTag.REVISION_COMMIT_REVISION);
    return e ? String((e.data as { revision?: unknown }).revision ?? "") : "";
  }

  async push(): Promise<void> {
    await call("branch push", () => lore.branchPush(this.globals, {}));
  }
}
