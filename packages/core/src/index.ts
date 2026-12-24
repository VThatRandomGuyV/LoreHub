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

/** Options for `FileVersion.read`. */
export interface ReadOptions {
  /**
   * The largest content, in bytes, the caller accepts. A source that can check the size
   * before holding the content in memory should throw `ContentTooLargeError` instead of
   * returning more. A source that ignores it is still safe: `buildCommitReport` checks the
   * length it gets back (but by then the content is in memory).
   */
  maxBytes?: number;
}

/**
 * One side of a change. `read` fetches the content, so files no handler wants are never
 * downloaded. `size`, when the source has it, gives the content's size from metadata
 * without fetching the content; `buildCommitReport` uses it to leave files over a size
 * limit unread.
 */
export interface FileVersion {
  path: string;
  /** Source-specific content id (e.g. a Lore content address), for traceability. */
  contentId?: string;
  read(options?: ReadOptions): Promise<Uint8Array>;
  size?(): Promise<number>;
}

/** Thrown by `FileVersion.read` when the content is larger than `ReadOptions.maxBytes`. */
export class ContentTooLargeError extends Error {
  readonly size: number;
  readonly limit: number;
  constructor(size: number, limit: number) {
    super(`the content is ${size} bytes, more than the limit of ${limit}`);
    this.name = "ContentTooLargeError";
    this.size = size;
    this.limit = limit;
  }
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

/**
 * Why a comparison is partial, as a typed code (docs/design/replay-findings-bulk-plan.md, section
 * 6; processor version 7). A handler sets the code where it emits the matching partial reason,
 * never by reading the reason's text. Reading reports, only a list whose every code is
 * `unverified_class` means "compared generically"; anything else partial is incomplete.
 *
 * - unverified_class: the class is compared generically and is not yet on the verified list
 * - undecoded_properties: values the decoder could not read were compared as bytes, or a
 *   collection it could not fully read had nothing in it claimed added or removed
 * - failed_objects: objects that failed to decode were compared as bytes or left out
 * - changes_truncated: more changes were found than the handler keeps
 * - field_not_compared: a field, section or set was withheld from the comparison
 * - opaque_data_changed: data LoreHub does not decode changed
 * - unclaimed_bytes: bytes outside every export were compared as a hash
 * - class_changed: the asset's class or kind changed, so its contents were not compared
 * - duplicate_identity: entries sharing an identity were left out on both sides
 * - placeholder_unrecognized: a prefab placeholder's structure is not the one modelled
 * - tile_data_not_decoded: a TileMapLayer's cells could not be decoded
 * - compared_as_whole: a structure LoreHub does not model in detail was compared as a whole value
 * - identity_unresolved: entries whose identity could not be established were left out or not
 *   claimed added or removed
 */
export type LimitationCode =
  | "unverified_class" | "undecoded_properties" | "failed_objects" | "changes_truncated" | "field_not_compared"
  | "opaque_data_changed" | "unclaimed_bytes" | "class_changed" | "duplicate_identity" | "placeholder_unrecognized"
  | "tile_data_not_decoded" | "compared_as_whole" | "identity_unresolved";

/** One code, at most once per file; `count` is how many things it concerns, as the handler counted them (1 to 1,000,000). */
export interface Limitation { code: LimitationCode; count: number }

/**
 * Why a version of a file could not be read, as a typed code (#77). A semantic handler says it in
 * an `unsupported` result as `unreadable`, set where its reader gives up, never by reading the
 * reason's text. A side left out was read; `other` is any reason without a code of its own.
 *
 * - unity_binary: a Unity file saved as binary instead of text
 * - unity_old_prefab: Unity's prefab format from before 2018.3
 * - godot_3: a Godot 3 text scene or resource
 * - unreal_before_5_4: an Unreal package saved by an engine version before 5.4
 */
export type UnreadableCode = "unity_binary" | "unity_old_prefab" | "godot_3" | "unreal_before_5_4" | "other";
export interface Unreadable { before?: UnreadableCode; after?: UnreadableCode }

/**
 * One segment of a record's section, outermost first (docs/design/replay-findings-bulk-plan.md,
 * section 7.1). `id` is the exact identity the handler matched on, in its handler's grammar; it
 * is left out when it would be cut or when the handler's matching found it ambiguous, and such a
 * segment is never grouped. `label` is display text. `cut`: the label was shortened, or the id
 * was left out because it would have been cut.
 */
export interface RecordSegment { id?: string; label: string; cut?: true }

/**
 * A value on one side. `exact`: `text` is the complete value as the source wrote it, or the
 * handler's documented canonical rendering for `type`, so two exact values of one type with equal
 * text are equal. Without `exact` the text is display only. `exact` and `cut` never go together.
 */
export interface RecordValue {
  type: "bool" | "int" | "float" | "string" | "vector" | "color" | "ref" | "list" | "map" | "bytes" | "other";
  text: string;
  exact?: true;
  cut?: true;
}

/**
 * Record i describes change i of a semantic handler's result (its row is summary line i, or event
 * i for uasset-diff); it adds no row. `before` / `after` absent: the value is not saved on that
 * side. `field` is the property path in segments; `fieldCut`: a segment was shortened.
 * `textCut`: the handler cut change i's text. `editorOnly`: only from a cited list (none yet).
 * `parent` (unity-diff, processor version 13): on a whole object added or removed, the id of the
 * object that directly holds it on that side, as that object's own section has it; absent at the
 * top and when the file does not prove it. Never on a component: its section names its GameObject.
 */
export interface ChangeRecord {
  op: string;
  kind: string;
  section: RecordSegment[];
  parent?: string;
  field?: string[];
  fieldCut?: true;
  before?: RecordValue;
  after?: RecordValue;
  textCut?: true;
  editorOnly?: true;
}

export interface HandlerOutput {
  /** ok: diffed; partial: diffed, something left out; unsupported: the handler cannot read this file's content type; error: failed. */
  status: HandlerStatus;
  /** One line per change, for people. */
  summary: string[];
  warnings: string[];
  /** The handler's own structured result (for the uasset differ, its DiffResult). */
  result: unknown;
  /**
   * Optional display data offered beside the result (the uasset differ: candidate Blueprint graph
   * views). Never part of the stored output as given: the report generator sanitizes, validates
   * and budgets it separately, and drops it when it does not fit.
   */
  graphViews?: unknown;
  /**
   * Semantic handlers (processor version 7): why the comparison is partial, as typed codes. Empty
   * or absent for ok. Stored with the output after validation; an invalid list is dropped whole.
   */
  limitations?: Limitation[];
  /**
   * Semantic handlers (processor version 7): one candidate ChangeRecord per element of the
   * result's `changes`, in order. Optional display data, like `graphViews`: the generator
   * sanitizes, validates and budgets it separately and leaves it out when it does not fit.
   */
  records?: unknown;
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

/**
 * Why a file was not diffed. Set on every outcome except `diffed`. Generic: not specific to a
 * version control system or a handler. Additive in commit-report/v1, so reports made before
 * codes existed have none.
 *
 * skipped:     added, removed, unchanged (content unchanged)
 * unsupported: no_handler (no handler accepts the path), handler_unsupported (the handler
 *              returned status unsupported)
 * error:       no_content (the source gave no content for a side), read_failed (reading
 *              failed), file_limit (over `maxHandledFiles`; not read), size_limit (over
 *              `maxFileBytes`; not read into memory), size_unknown (a size limit is set but
 *              the size could not be determined from metadata; not read), download_limit
 *              (the job's `maxDownloadBytes` budget left is smaller than both sides; not
 *              read), handler_threw,
 *              handler_error (the handler returned status error)
 */
export type ProcessingCode =
  | "added" | "removed" | "unchanged"
  | "no_handler" | "handler_unsupported"
  | "no_content" | "read_failed" | "file_limit" | "size_limit" | "size_unknown" | "download_limit" | "handler_threw" | "handler_error";

/** Every processing code, with the status it goes with. */
export const PROCESSING_CODES: Readonly<Record<ProcessingCode, Exclude<ProcessingStatus, "diffed">>> = {
  added: "skipped", removed: "skipped", unchanged: "skipped",
  no_handler: "unsupported", handler_unsupported: "unsupported",
  no_content: "error", read_failed: "error", file_limit: "error", size_limit: "error", size_unknown: "error", download_limit: "error",
  handler_threw: "error", handler_error: "error",
};

/** Processing budgets. Without them `buildCommitReport` reads every file a handler accepts, whatever its size. */
export interface ReportOptions {
  /**
   * Compare at most this many files, in path order. A file past the budget that a handler
   * would compare is `error`/`file_limit`, and neither side is read.
   */
  maxHandledFiles?: number;
  /**
   * The largest side, in bytes, that is read. Checked before reading, through
   * `FileVersion.size()`: a side over it is `error`/`size_limit` and nothing is read. A side
   * without `size`, or whose size can't be determined, is `error`/`size_unknown` and nothing
   * is read. The limit is also passed to `read` (`ReadOptions.maxBytes`), and the length
   * read is checked again.
   */
  maxFileBytes?: number;
  /**
   * The most bytes read for the whole report (PD-10), counted from metadata sizes before each
   * file is read: a file whose two sides together exceed what is left is `error`/`download_limit`
   * and nothing of it is read; files after it are still compared while they fit (path order).
   * As with `maxFileBytes`, a side whose size is unknown is `error`/`size_unknown`. A budget
   * on what is asked for, not a hard network or disk bound.
   */
  maxDownloadBytes?: number;
  /**
   * Called with the number of changed files processed so far and their total: once before the
   * first file (0 of n), then after each file. Synchronous and best effort: it must return
   * promptly, and a throw is ignored (it never changes the report). Additive (stage 5: the
   * runner's progress); without it nothing changes.
   */
  onProgress?: (progress: { filesDone: number; filesTotal: number }) => void;
}

export interface FileReport {
  path: string;
  previousPath?: string;
  kind: FileChangeKind;
  contentChanged: boolean;
  before?: { path: string; contentId?: string };
  after?: { path: string; contentId?: string };
  processing: { status: ProcessingStatus; code?: ProcessingCode; handler?: string; reason?: string; output?: HandlerOutput };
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

type Processing = FileReport["processing"];

function checkOptions(options: ReportOptions): void {
  for (const name of ["maxHandledFiles", "maxFileBytes", "maxDownloadBytes"] as const) {
    const v = options[name];
    if (v !== undefined && !(Number.isSafeInteger(v) && v >= 0)) throw new RangeError(`${name} must be a non-negative integer`);
  }
  if (options.onProgress !== undefined && typeof options.onProgress !== "function") throw new TypeError("onProgress must be a function");
}

/** A side's size from metadata, or why there is no usable size. */
async function sizeOf(version: FileVersion): Promise<number | string> {
  if (typeof version.size !== "function") return "the source gives no size for this file";
  let size: unknown;
  try {
    size = await version.size();
  } catch (e) {
    return `could not get the size: ${message(e)}`;
  }
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : `the source gave an invalid size (${String(size)})`;
}

/**
 * The report's budgets: `take` uses one slot of `maxHandledFiles` (false once none is left);
 * `download` reserves bytes of `maxDownloadBytes` (false, reserving nothing, when they don't fit).
 */
interface FileBudget { take(): boolean; download(bytes: number): boolean }
function fileBudget(max: number | undefined, maxBytes: number | undefined): FileBudget {
  let used = 0, bytesUsed = 0;
  return {
    take() {
      if (max !== undefined && used >= max) return false;
      used++;
      return true;
    },
    download(bytes) {
      if (maxBytes !== undefined && bytesUsed + bytes > maxBytes) return false;
      bytesUsed += bytes;
      return true;
    },
  };
}

/**
 * One file's outcome. Order: skip (added, removed, unchanged), no handler, no content, then
 * the budgets (file count, then size from metadata) before anything is read, then the reads
 * and the handler. Every outcome other than diffed carries a code.
 */
async function processChange(change: FileChange, handlers: FileHandler[], options: ReportOptions, budget: FileBudget): Promise<Processing> {
  if (change.kind === "added") return { status: "skipped", code: "added", reason: "added: no previous version to compare" };
  if (change.kind === "removed") return { status: "skipped", code: "removed", reason: "removed: no current version to compare" };
  if (!change.contentChanged) return { status: "skipped", code: "unchanged", reason: "content unchanged" };
  const handler = handlers.find(h => h.accepts(change.path));
  if (!handler) return { status: "unsupported", code: "no_handler", reason: "no handler for this file type" };
  if (!change.before || !change.after) return { status: "error", code: "no_content", handler: handler.id, reason: "source gave no content for one side" };
  const fail = (code: ProcessingCode, reason: string): Processing => ({ status: "error", code, handler: handler.id, reason });

  if (!budget.take()) return fail("file_limit", `not compared: more than ${options.maxHandledFiles} files to compare`);
  const max = options.maxFileBytes;
  const sides = [["previous", change.before], ["current", change.after]] as const;
  if (max !== undefined || options.maxDownloadBytes !== undefined) {
    let total = 0;
    for (const [side, version] of sides) {
      const size = await sizeOf(version);
      if (typeof size === "string") return fail("size_unknown", `not compared: the ${side} version's size is unknown: ${size}`);
      if (max !== undefined && size > max) return fail("size_limit", `not compared: the ${side} version is ${size} bytes, more than the limit of ${max}`);
      total += size;
    }
    if (!budget.download(total)) return fail("download_limit", `not compared: its ${total} bytes are more than is left of the report's download budget of ${options.maxDownloadBytes}`);
  }

  const content: Uint8Array[] = [];
  for (const [side, version] of sides) {
    try {
      const bytes = max === undefined ? await version.read() : await version.read({ maxBytes: max });
      if (max !== undefined && bytes.length > max) throw new ContentTooLargeError(bytes.length, max);
      content.push(bytes);
    } catch (e) {
      if (e instanceof ContentTooLargeError) return fail("size_limit", `not compared: the ${side} version is ${e.size} bytes, more than the limit of ${e.limit}`);
      return fail("read_failed", `could not read the ${side} version: ${message(e)}`);
    }
  }
  let output: HandlerOutput;
  try {
    output = await handler.diff(content[0], content[1], change.path);
  } catch (e) {
    return fail("handler_threw", `handler failed: ${message(e)}`);
  }
  if (output.status === "error") return { status: "error", code: "handler_error", handler: handler.id, reason: output.summary[0] ?? "handler reported error", output };
  if (output.status === "unsupported") return { status: "unsupported", code: "handler_unsupported", handler: handler.id, reason: output.summary[0] ?? "handler reported unsupported", output };
  return { status: "diffed", handler: handler.id, output };
}

/**
 * Dispatch each changed file to the first handler that accepts it and collect the results.
 * `options` sets processing budgets (see ReportOptions); without them every accepted file is
 * read and compared, as before budgets existed.
 */
export async function buildCommitReport(input: RevisionChanges, handlers: FileHandler[], options: ReportOptions = {}): Promise<CommitReport> {
  checkOptions(options);
  const budget = fileBudget(options.maxHandledFiles, options.maxDownloadBytes);
  const files: FileReport[] = [];
  const changes = [...input.changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const progress = (filesDone: number) => {
    try {
      options.onProgress?.({ filesDone, filesTotal: changes.length });
    } catch {
      // Progress is informational: it never changes the report.
    }
  };
  progress(0);
  for (const change of changes) {
    files.push({
      path: change.path,
      ...(change.previousPath !== undefined && { previousPath: change.previousPath }),
      kind: change.kind,
      contentChanged: change.contentChanged,
      ...(change.before && { before: { path: change.before.path, ...(change.before.contentId && { contentId: change.before.contentId }) } }),
      ...(change.after && { after: { path: change.after.path, ...(change.after.contentId && { contentId: change.after.contentId }) } }),
      processing: await processChange(change, handlers, options, budget),
    });
    progress(files.length);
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
