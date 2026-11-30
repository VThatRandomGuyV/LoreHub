/**
 * The only module that calls the Lore SDK (@lore-vcs/sdk, the official
 * JavaScript binding of the Lore C API). Each call collects the operation's
 * events and checks its COMPLETE event: a non-zero status becomes a
 * LoreCallError carrying Lore's error code and message.
 *
 * Lore operations act on a local repository instance (`repositoryPath`), a
 * working tree or bare clone; the instance talks to the server.
 */
import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { LoreGlobalArgs } from "@lore-vcs/sdk/types/args";

export class LoreCallError extends Error {
  readonly operation: string;
  readonly code: number;
  constructor(operation: string, code: number, detail: string) {
    super(`lore ${operation} failed (code ${code})${detail ? `: ${detail}` : ""}`);
    this.operation = operation;
    this.code = code;
  }
}

type Fluent = { collectAsync(): Promise<LoreEvent[]> };

async function call(operation: string, run: () => Fluent): Promise<LoreEvent[]> {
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
  return events;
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

/** A session on one local repository instance. */
export class LoreSession {
  readonly instancePath: string;
  private readonly globals: LoreGlobalArgs;

  constructor(instancePath: string) {
    this.instancePath = instancePath;
    // Relative paths in a call resolve against workingDirectory, not this process's directory.
    this.globals = { repositoryPath: instancePath, workingDirectory: instancePath };
  }

  /** Clone `url` into `path` (an empty directory); `bare` fetches no file content. */
  static async clone(url: string, path: string, bare: boolean): Promise<LoreSession> {
    await call("repository clone", () => lore.repositoryClone({ repositoryPath: path, workingDirectory: path }, { repositoryUrl: url, bare }));
    return new LoreSession(path);
  }

  /** `lore_repository_info`: the instance's repository. */
  async repository(): Promise<RepositoryData> {
    const [e] = ofTag(await call("repository info", () => lore.repositoryInfo(this.globals, {})), LoreEventTag.REPOSITORY_DATA);
    if (!e) throw new LoreCallError("repository info", -1, "no repository data event");
    const d = e.data;
    return { id: String(d.id), name: d.name, remoteUrl: d.remoteUrl, defaultBranchName: d.defaultBranchName, description: d.description };
  }

  /** `lore_revision_info`: a revision's hash, number and parents. Empty `revision` is the instance's current revision. */
  async revision(revision: string): Promise<RevisionData> {
    const [e] = ofTag(await call("revision info", () => lore.revisionInfo(this.globals, { revision, delta: false, metadata: false })), LoreEventTag.REVISION_INFO);
    if (!e) throw new LoreCallError("revision info", -1, "no revision info event");
    return { revision: e.data.revision, revisionNumber: e.data.revisionNumber, parents: [e.data.parent[0], e.data.parent[1]] };
  }

  /** `lore_revision_info` with `delta`: the revision's entries against its parent. Works on a first revision, which `diff` cannot take. */
  async delta(revision: string): Promise<DeltaEntry[]> {
    const events = await call("revision info", () => lore.revisionInfo(this.globals, { revision, delta: true, metadata: false }));
    return ofTag(events, LoreEventTag.REVISION_INFO_DELTA).map(({ data: d }) => ({
      path: d.path, action: d.action, isFile: Boolean(d.flagFile), modified: Boolean(d.flagModify), size: d.size, fromPath: d.fromPath,
    }));
  }

  /** `lore_revision_diff`: every entry that differs from `source` to `target`. */
  async diff(source: string, target: string): Promise<DiffEntry[]> {
    const events = await call("revision diff", () => lore.revisionDiff(this.globals, { revisionSource: source, revisionTarget: target, paths: [] }));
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
    await call("file write", () => lore.fileWrite(this.globals, { address, output }));
  }

  /** `lore_file_write` by repository path and revision: writes the file as it is in `revision` to `output`. */
  async writeFileAt(path: string, revision: string, output: string): Promise<void> {
    await call("file write", () => lore.fileWrite(this.globals, { path, revision, output }));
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
