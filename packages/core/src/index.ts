/**
 * @lorehub/core: contracts shared by version-control sources and file handlers.
 *
 * A source (e.g. @lorehub/lore-client) lists what a revision changed as
 * `FileChange`s, with each side's content readable on demand. Handlers (e.g.
 * the uasset differ) diff the two versions of files they accept.
 * `buildCommitReport` puts them together into one JSON report. Nothing here
 * knows about a particular version control system or file format.
 */

export type FileChangeKind = "added" | "removed" | "modified" | "moved" | "copied";

/** One side of a change. `read` fetches the content, so files no handler wants are never downloaded. */
export interface FileVersion {
  path: string;
  /** Source-specific content id (e.g. a Lore content address), for traceability. */
  contentId?: string;
  read(): Promise<Uint8Array>;
}

export interface FileChange {
  /** Path after the change (before it, if removed), relative to the repository root. */
  path: string;
  /** For moves and copies: the path the file came from. */
  previousPath?: string;
  kind: FileChangeKind;
  /** Whether the content differs between `before` and `after`, as the source knows it (e.g. by content hash). */
  contentChanged: boolean;
  before?: FileVersion;
  after?: FileVersion;
}

export type HandlerStatus = "ok" | "partial" | "unsupported" | "error";

export interface HandlerOutput {
  /** ok: diffed; partial: diffed, something left out; unsupported: the handler cannot read this file's content type; error: failed. */
  status: HandlerStatus;
  /** One line per change, for people. */
  summary: string[];
  warnings: string[];
  /** The handler's own structured result (for the uasset differ, its DiffResult). */
  result: unknown;
}

export interface FileHandler {
  /** Stable name, recorded in the report. */
  id: string;
  /** Whether this handler takes the file, decided by path alone. */
  accepts(path: string): boolean;
  /** Diff two versions of an accepted file. Should report failures as status "error" rather than throw. */
  diff(before: Uint8Array, after: Uint8Array, path: string): HandlerOutput | Promise<HandlerOutput>;
}

/**
 * diffed: a handler compared the two versions (see `output`).
 * skipped: nothing to compare (added or removed file, or content unchanged).
 * unsupported: no handler accepts the file, or the handler cannot read its content type.
 * error: content could not be read, or the handler failed.
 */
export type ProcessingStatus = "diffed" | "skipped" | "unsupported" | "error";

export interface FileReport {
  path: string;
  previousPath?: string;
  kind: FileChangeKind;
  contentChanged: boolean;
  before?: { path: string; contentId?: string };
  after?: { path: string; contentId?: string };
  processing: { status: ProcessingStatus; handler?: string; reason?: string; output?: HandlerOutput };
}

export interface CommitReport {
  schema: "lorehub.commit-report/v1";
  /** The version control system and how it was reached. */
  source: { system: string; [key: string]: unknown };
  repository: { id?: string; name?: string; url?: string; [key: string]: unknown };
  revision: {
    id: string;
    number?: number;
    parents: string[];
    /** The revision the changes are relative to (the first parent), or null. */
    base: string | null;
    [key: string]: unknown;
  };
  /**
   * ok: every changed file was listed and every file a handler accepted was processed.
   * partial: some file could not be processed, a handler left something out, or the source
   *   could not classify an entry (see the files' `processing` and `warnings`).
   * error: the revision's changes could not be listed at all (see `error`); `files` is empty.
   */
  status: "ok" | "partial" | "error";
  files: FileReport[];
  /** Entries the source listed but did not report as files, and other notes. */
  warnings: string[];
  error?: string;
}

export interface RevisionChanges {
  source: CommitReport["source"];
  repository: CommitReport["repository"];
  revision: CommitReport["revision"];
  changes: FileChange[];
  warnings: string[];
  /** Set when the source could only partly list the changes: the report is then partial. */
  incomplete?: boolean;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function processChange(change: FileChange, handlers: FileHandler[]): Promise<FileReport["processing"]> {
  if (change.kind === "added") return { status: "skipped", reason: "added: no previous version to compare" };
  if (change.kind === "removed") return { status: "skipped", reason: "removed: no current version to compare" };
  if (!change.contentChanged) return { status: "skipped", reason: "content unchanged" };
  const handler = handlers.find(h => h.accepts(change.path));
  if (!handler) return { status: "unsupported", reason: "no handler for this file type" };
  if (!change.before || !change.after) return { status: "error", handler: handler.id, reason: "source gave no content for one side" };
  let before: Uint8Array, after: Uint8Array;
  try {
    before = await change.before.read();
  } catch (e) {
    return { status: "error", handler: handler.id, reason: `could not read the previous version: ${message(e)}` };
  }
  try {
    after = await change.after.read();
  } catch (e) {
    return { status: "error", handler: handler.id, reason: `could not read the current version: ${message(e)}` };
  }
  let output: HandlerOutput;
  try {
    output = await handler.diff(before, after, change.path);
  } catch (e) {
    return { status: "error", handler: handler.id, reason: `handler failed: ${message(e)}` };
  }
  const status: ProcessingStatus = output.status === "error" ? "error" : output.status === "unsupported" ? "unsupported" : "diffed";
  if (status === "diffed") return { status, handler: handler.id, output };
  return { status, handler: handler.id, reason: output.summary[0] ?? `handler reported ${output.status}`, output };
}

/** Dispatch each changed file to the first handler that accepts it and collect the results. */
export async function buildCommitReport(input: RevisionChanges, handlers: FileHandler[]): Promise<CommitReport> {
  const files: FileReport[] = [];
  for (const change of [...input.changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    files.push({
      path: change.path,
      ...(change.previousPath !== undefined && { previousPath: change.previousPath }),
      kind: change.kind,
      contentChanged: change.contentChanged,
      ...(change.before && { before: { path: change.before.path, ...(change.before.contentId && { contentId: change.before.contentId }) } }),
      ...(change.after && { after: { path: change.after.path, ...(change.after.contentId && { contentId: change.after.contentId }) } }),
      processing: await processChange(change, handlers),
    });
  }
  const partial = input.incomplete
    || files.some(f => f.processing.status === "error" || f.processing.output?.status === "partial");
  return {
    schema: "lorehub.commit-report/v1",
    source: input.source,
    repository: input.repository,
    revision: input.revision,
    status: partial ? "partial" : "ok",
    files,
    warnings: input.warnings,
  };
}

/** A report for a revision whose changes could not be listed. */
export function errorReport(source: CommitReport["source"], revision: string, error: unknown): CommitReport {
  return {
    schema: "lorehub.commit-report/v1",
    source,
    repository: {},
    revision: { id: revision, parents: [], base: null },
    status: "error",
    files: [],
    warnings: [],
    error: message(error),
  };
}
