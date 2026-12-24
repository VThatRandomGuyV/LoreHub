/**
 * The stored report envelope and its validation
 * (docs/design/semantic-diff-integration.md, sections 5.5, 5.8 and 7.3).
 *
 * A stored report is untrusted input wherever it is read: the generator validates what its
 * worker wrote before publishing it, and the API validates every report it reads. Two
 * levels of failure: the whole report is invalid (structure or identity can't be trusted),
 * or only one file's handler output is malformed (listed in `malformed`; the API downgrades
 * those files, the generator refuses to publish).
 */
import { PROCESSING_CODES, type CommitReport, type ProcessingCode } from "@lorehub/core";
import { PATTERNS, STORED_REPORT_SCHEMA, type ReportKey } from "./key.ts";

/** The limit profile a report was generated under. Not part of the key (SD-8). */
export interface ReportLimits {
  maxHandledFiles: number;
  maxFileBytes: number;
  timeoutMs: number;
  heapMiB: number;
}

export interface StoredReport {
  schema: typeof STORED_REPORT_SCHEMA;
  key: ReportKey;
  /** 32 hex; new for every publication, including a replacement. */
  generation: string;
  processor: { version: string; handlers: string[]; client: string };
  limits: ReportLimits;
  generatedAt: number;
  durationMs: number;
  /** commit-report/v1 with operational text removed (section 5.5). */
  report: CommitReport;
}

/**
 * The fixed message stored as `reason` for each code. Stored text is repository content or
 * these messages, never operational diagnostics (section 5.5).
 */
export const PROCESSING_MESSAGES: Readonly<Record<ProcessingCode, string>> = {
  added: "Added: no previous version to compare.",
  removed: "Removed: no current version to compare.",
  unchanged: "Content unchanged.",
  no_handler: "No semantic diff for this file type.",
  handler_unsupported: "The handler does not support this content.",
  no_content: "The source gave no content for one side.",
  read_failed: "The content could not be read when the report was made.",
  file_limit: "Not compared: over this report's file limit.",
  size_limit: "Not compared: larger than this report's size limit.",
  size_unknown: "Not compared: the file's size could not be determined before reading it.",
  download_limit: "Not compared: over this report's download budget.",
  handler_threw: "The handler failed on this file.",
  handler_error: "The file could not be read by its handler.",
};

/** Stored summary for a handler's `error` result, per handler; replaces the handler's own text. Read it through `handlerErrorSummary`. */
const HANDLER_ERROR_SUMMARIES: Readonly<Record<string, string>> = {
  "uasset-diff": "The file could not be read as a supported Unreal package",
};

/**
 * The fixed summary for a handler's `error` result. The handler id comes from a stored report
 * and may be any string, so only entries defined above count, never inherited properties such
 * as `constructor` (F031).
 */
export function handlerErrorSummary(handler: string | undefined): string {
  return handler !== undefined && Object.hasOwn(HANDLER_ERROR_SUMMARIES, handler) ? HANDLER_ERROR_SUMMARIES[handler]! : PROCESSING_MESSAGES.handler_error;
}

export type InvalidReason =
  | "too_large" | "not_regular_file" | "store_link" | "store_untrusted" | "changed_while_reading"
  | "malformed_json" | "wrong_schema" | "key_mismatch" | "baseline_mismatch" | "status_not_storable"
  | "inconsistent_entries" | "too_large_to_show" | "unreadable";

export type Validation =
  | { ok: true; /** Paths of files whose handler output is malformed. */ malformed: string[] }
  | { ok: false; reason: InvalidReason; detail: string };

export interface ValidationOptions {
  /**
   * Whether a file's malformed handler output counts against the report's own status.
   *
   * - `"refuse"` (the default, for publishing): a malformed file needs status `partial`, so
   *   status `ok` with a malformed file is `inconsistent_entries`.
   * - `"list"` (for reading): the file is only listed in `malformed`. The reader downgrades
   *   it to `error`/`malformed_output` and the report to `partial`, so the stored status is
   *   not held against a problem the reader itself repairs.
   *
   * Every other rule is the same in both modes.
   */
  malformedOutput?: "refuse" | "list";
}

/** Longest path or previous path, in UTF-8 bytes. */
export const MAX_PATH_BYTES = 4096;
/** Longest graph id in handler output. */
export const MAX_GRAPH_ID = 128;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === "string");
const isOptional = (v: unknown, type: "string" | "boolean") => v === undefined || typeof v === type;
const isCount = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * A repository path as the browser accepts it: relative, `/`-separated, no empty, `.` or
 * `..` segment, no backslash or NUL, at most MAX_PATH_BYTES of UTF-8. (Same rule as
 * lore-client's validatePath, kept here so this package needs no SDK.)
 */
export function isRepositoryPath(path: unknown): path is string {
  if (typeof path !== "string" || path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) return false;
  return path.split("/").every(s => s !== "" && s !== "." && s !== "..");
}

class Invalid extends Error {
  readonly reason: InvalidReason;
  constructor(reason: InvalidReason, detail: string) {
    super(detail);
    this.reason = reason;
  }
}
const fail = (reason: InvalidReason, detail: string): never => { throw new Invalid(reason, detail); };

/** Validates a stored envelope against the key it was looked up (or generated) under. */
export function validateStoredReport(value: unknown, key: ReportKey, options: ValidationOptions = {}): Validation {
  try {
    if (!isObj(value) || value.schema !== STORED_REPORT_SCHEMA) fail("wrong_schema", "not a stored report");
    const v = value as Record<string, unknown>;
    const k = v.key;
    if (!isObj(k) || Object.keys(k).length !== 4 || k.server !== key.server || k.repositoryId !== key.repositoryId
      || k.revision !== key.revision || k.processorVersion !== key.processorVersion) fail("key_mismatch", "the stored key differs");
    if (typeof v.generation !== "string" || !PATTERNS.generation.test(v.generation)) fail("wrong_schema", "bad generation id");
    const p = v.processor;
    if (!isObj(p) || typeof p.version !== "string" || !isStrings(p.handlers) || typeof p.client !== "string") fail("wrong_schema", "bad processor");
    if ((p as Record<string, unknown>).version !== key.processorVersion) fail("key_mismatch", "processor version differs from the key");
    const l = v.limits;
    if (!isObj(l) || !["maxHandledFiles", "maxFileBytes", "timeoutMs", "heapMiB"].every(f => isCount(l[f]))) fail("wrong_schema", "bad limits");
    if (!isCount(v.generatedAt) || !isCount(v.durationMs)) fail("wrong_schema", "bad times");
    return validateCommitReport(v.report, key, options);
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, reason: e.reason, detail: e.message };
    throw e;
  }
}

/** Validates a commit-report/v1 for storage under `key` (section 7.3). */
export function validateCommitReport(report: unknown, key: Pick<ReportKey, "repositoryId" | "revision">, options: ValidationOptions = {}): Validation {
  try {
    if (!isObj(report) || report.schema !== "lorehub.commit-report/v1") fail("wrong_schema", "not a commit-report/v1");
    const r = report as Record<string, unknown>;
    const source = r.source, repository = r.repository, revision = r.revision;
    if (!isObj(repository) || !isObj(revision) || repository.id !== key.repositoryId || revision.id !== key.revision) {
      fail("key_mismatch", "the report's repository or revision differs from the key");
    }
    const rev = revision as Record<string, unknown>, repo = repository as Record<string, unknown>;
    if (!isObj(source) || typeof source.system !== "string" || source.system === ""
      || !isOptional(source.client, "string") || !isOptional(source.access, "string")) fail("wrong_schema", "bad source");
    if (!isOptional(repo.name, "string") || !isOptional(repo.defaultBranch, "string")) fail("wrong_schema", "bad repository metadata");
    if (rev.number !== undefined && !isCount(rev.number)) fail("wrong_schema", "bad revision number");
    const parents = rev.parents;
    if (!Array.isArray(parents) || parents.length > 2 || !parents.every(h => typeof h === "string" && PATTERNS.revision.test(h))
      || new Set(parents).size !== parents.length || rev.base !== (parents[0] ?? null)) {
      fail("baseline_mismatch", "parents or base are not consistent");
    }
    if (r.status !== "ok" && r.status !== "partial") fail("status_not_storable", "status is not ok or partial"); // never the value itself: it may be anything (F030)
    if (!Array.isArray(r.files) || !isStrings(r.warnings)) fail("wrong_schema", "files or warnings missing");
    const malformed = validateFiles(r.files as unknown[], r.status as "ok" | "partial", options.malformedOutput ?? "refuse");
    return { ok: true, malformed };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, reason: e.reason, detail: e.message };
    throw e;
  }
}

const SIDES = {
  added: { before: false, after: true, previous: false },
  removed: { before: true, after: false, previous: false },
  modified: { before: true, after: true, previous: false },
  moved: { before: true, after: true, previous: true },
  copied: { before: true, after: true, previous: true },
} as const;

function validateFiles(files: unknown[], status: "ok" | "partial", malformedOutput: "refuse" | "list"): string[] {
  const bad = (i: number, why: string) => fail("inconsistent_entries", `file ${i}: ${why}`);
  const keys = new Set<string>();
  const removedPaths = new Set<string>();
  const otherPaths = new Set<string>();
  const malformed: string[] = [];
  let needsPartial = false;
  let previous: string | null = null;
  files.forEach((value, i) => {
    if (!isObj(value)) bad(i, "not an object");
    const f = value as Record<string, unknown>;
    if (!isRepositoryPath(f.path)) bad(i, "invalid path");
    const path = f.path as string;
    if (previous !== null && path < previous) bad(i, "files are not sorted by path");
    previous = path;
    const kind = f.kind as keyof typeof SIDES;
    if (typeof kind !== "string" || !Object.hasOwn(SIDES, kind)) bad(i, "unknown kind");
    const sides = SIDES[kind];
    if (sides.previous) {
      if (!isRepositoryPath(f.previousPath) || f.previousPath === path) bad(i, "a move or copy needs a different, valid previous path");
    } else if (f.previousPath !== undefined) bad(i, "previousPath on a file that was not moved or copied");
    if (typeof f.contentChanged !== "boolean") bad(i, "contentChanged is not a boolean");
    if ((kind === "added" || kind === "removed") && f.contentChanged !== true) bad(i, "added or removed without changed content");
    const sidePath = (side: unknown, expected: string) => isObj(side) && side.path === expected && (side.contentId === undefined || typeof side.contentId === "string");
    if (sides.before !== (f.before !== undefined) || sides.after !== (f.after !== undefined)) bad(i, "sides do not match the kind");
    if (sides.before && !sidePath(f.before, (f.previousPath as string | undefined) ?? path)) bad(i, "bad previous side");
    if (sides.after && !sidePath(f.after, path)) bad(i, "bad current side");

    const key = `${kind}\0${path}\0${(f.previousPath as string | undefined) ?? ""}`;
    if (keys.has(key)) bad(i, "duplicate entry");
    keys.add(key);
    const byPath = kind === "removed" ? removedPaths : otherPaths;
    if (byPath.has(path)) bad(i, "duplicate path");
    byPath.add(path);

    const p = f.processing;
    if (!isObj(p)) bad(i, "no processing");
    const proc = p as Record<string, unknown>;
    if (proc.reason !== undefined && typeof proc.reason !== "string") bad(i, "reason is not a string");
    if (proc.handler !== undefined && typeof proc.handler !== "string") bad(i, "handler is not a string");
    const hasHandler = typeof proc.handler === "string";
    const output = proc.output;
    const compared = kind === "modified" || kind === "moved" || kind === "copied";

    if (proc.status === "diffed") {
      if (proc.code !== undefined && proc.code !== null) bad(i, "diffed with a code");
      if (!compared || f.contentChanged !== true || !hasHandler) bad(i, "diffed needs changed content and a handler");
      if (!isObj(output) || (output.status !== "ok" && output.status !== "partial")) bad(i, "diffed needs handler output ok or partial");
      if ((output as Record<string, unknown>).status === "partial") needsPartial = true;
    } else {
      const code = proc.code as ProcessingCode;
      if (typeof code !== "string" || !Object.hasOwn(PROCESSING_CODES, code) || PROCESSING_CODES[code] !== proc.status) bad(i, "missing, unknown or mismatched code");
      if (code === "added" && kind !== "added") bad(i, "code added on another kind");
      if (code === "removed" && kind !== "removed") bad(i, "code removed on another kind");
      if (code === "unchanged" && (!compared || f.contentChanged !== false)) bad(i, "unchanged needs unchanged content");
      if (proc.status !== "skipped" && (!compared || f.contentChanged !== true)) bad(i, `${code} needs changed content`);
      const handlerRan = code === "handler_unsupported" || code === "handler_error";
      const handlerChosen = proc.status === "error" || code === "handler_unsupported";
      if (handlerChosen !== hasHandler) bad(i, `${code} ${handlerChosen ? "needs" : "must not have"} a handler`);
      if (handlerRan !== (output !== undefined)) bad(i, `${code} ${handlerRan ? "needs" : "must not have"} handler output`);
      if (code === "handler_unsupported" && (!isObj(output) || output.status !== "unsupported")) bad(i, "handler_unsupported needs output status unsupported");
      if (code === "handler_error" && (!isObj(output) || output.status !== "error")) bad(i, "handler_error needs output status error");
      if (proc.status === "error") needsPartial = true;
    }
    if (output !== undefined && !isWellFormedOutput(output, proc.handler as string)) malformed.push(path);
  });
  if (status === "ok" && (needsPartial || (malformedOutput === "refuse" && malformed.length > 0))) {
    fail("inconsistent_entries", "status ok with an error, partial or malformed file");
  }
  return malformed;
}

/**
 * The engine handlers whose `result` LoreHub reads (docs/design/engine-support-proposal.md,
 * section 3) and unreal-config-diff (G1.5 PR 4b), all registered with the generator
 * (apps/cli/src/report/handlers.ts).
 * Recognizing an id says nothing about which files or engine versions that handler supports.
 */
export const SEMANTIC_HANDLERS: ReadonlySet<string> = new Set(["uasset-diff", "godot-diff", "unity-diff", "unreal-config-diff"]);

/** Whether stored output of `handler` carries a validated SemanticResult. */
export const isSemanticHandler = (handler: string | undefined): boolean => handler !== undefined && SEMANTIC_HANDLERS.has(handler);

/**
 * The result fields shared by every handler in SEMANTIC_HANDLERS, as validation has checked
 * them. The elements of `changes` are engine-specific and only counted; for uasset-diff they
 * are also checked (and projected) as the differ's events.
 *
 * - `changes`: one element per change. The output's summary starts with one line per
 *   change, in the same order; lines after them are the handler's notes (such as a
 *   partial-comparison line).
 * - `identical`: whether the two sides are byte-identical. For godot-diff and unity-diff,
 *   `identical: true` means `changes` is empty (F107).
 * - `before.class` / `after.class`: the asset label of each side, when known.
 * - `omittedChanges`: changes found beyond the handler's own limit and not kept (a count).
 * - `omittedByKind`: what that count is made of, when the handler says (uasset-diff, version 14).
 */
export interface SemanticResult {
  changes: unknown[];
  identical?: boolean;
  /** Changes the handler found beyond its own per-file limit, not kept: a count, when said. */
  omittedChanges?: number;
  /** `omittedChanges` by op, kind and (whole objects) class; the counts add up to it. */
  omittedByKind?: Array<{ op: string; kind: string; class?: string; count: number }>;
  before?: { class?: string } | null;
  after?: { class?: string } | null;
}

/**
 * Handler output: the generic HandlerOutput shape, plus, for a semantic handler, the result
 * fields a reader uses (section 7.3): the asset class of each side, `identical`, and the
 * changes. uasset-diff's results are checked as they always were (its status must be the
 * output's; every change is an event). For every semantic id, `omittedChanges` is a count. The other ids follow the
 * shared contract strictly, since none of their reports exist yet: a change is an object;
 * only a comparison (ok, partial) has changes, each with its summary line, and says whether
 * the bytes are identical; identical bytes have no changes.
 */
function isWellFormedOutput(output: unknown, handler: string): boolean {
  if (!isObj(output) || !isStrings(output.summary) || !isStrings(output.warnings)) return false;
  if (!isSemanticHandler(handler)) return true;
  const result = output.result;
  if (!isObj(result) || !Array.isArray(result.changes) || !isOptional(result.identical, "boolean")) return false;
  const isSide = (v: unknown) => v === undefined || v === null || (isObj(v) && isOptional(v.class, "string"));
  if (!isSide(result.before) || !isSide(result.after)) return false;
  // Changes the handler found but did not keep (its own per-file limit): a count, when said.
  if (result.omittedChanges !== undefined && !(Number.isSafeInteger(result.omittedChanges) && (result.omittedChanges as number) >= 0)) return false;
  if (result.omittedByKind !== undefined && !isOmittedByKind(result.omittedByKind, result.omittedChanges)) return false;
  if (handler !== "uasset-diff") {
    const compared = output.status === "ok" || output.status === "partial";
    if (!result.changes.every(isObj)) return false;
    if (!compared) return result.changes.length === 0;
    // F107: byte-identical sides have no changes; a result saying both is contradictory.
    return typeof result.identical === "boolean" && !(result.identical && result.changes.length > 0) && result.changes.length <= output.summary.length;
  }
  if (result.status !== output.status) return false;
  return result.changes.every(e => isObj(e)
    && typeof e.op === "string" && typeof e.kind === "string" && typeof e.name === "string" && typeof e.text === "string"
    && (e.graph === undefined || (isObj(e.graph) && typeof e.graph.id === "string" && e.graph.id.length <= MAX_GRAPH_ID && typeof e.graph.name === "string"))
    && (e.kind !== "pin" || isPinChange(e))
    && (e.kind !== "link" || [e.source, e.sourceBefore].every(s => s === undefined || isPinSource(s)))
    && (e.kind !== "widget" || e.previous === undefined || e.previous === null || typeof e.previous === "string")
    && (e.kind !== "compiled" || (isCount(e.same) && isCount(e.of) && (e.same as number) >= 1 && (e.same as number) <= (e.of as number)))
    && [e.compiled, e.differs].every(mark => mark === undefined || mark === true));
}

/** The most kinds of omitted changes a result may list (uasset-diff lists at most 40, and one more for each op and kind), and their longest class name. */
const OMITTED_KINDS = 50, OMITTED_CLASS = 200;

/** What `omittedChanges` counts, by kind: a bounded list whose counts add up to it. */
const isOmittedByKind = (v: unknown, omitted: unknown): boolean => Array.isArray(v) && v.length <= OMITTED_KINDS
  && v.every(k => isObj(k) && typeof k.op === "string" && typeof k.kind === "string" && isCount(k.count) && (k.count as number) > 0
    && (k.class === undefined || (typeof k.class === "string" && k.class.length <= OMITTED_CLASS)))
  && v.reduce((n: number, k) => n + (k as { count: number }).count, 0) === omitted;

/** The most sources uasset-diff names for one input pin (its MAX_PIN_SOURCES). */
const PIN_SOURCES = 4;

/** An output pin a value comes from (uasset-diff's PinSource). */
const isPinSource = (f: unknown): boolean => isObj(f)
  && typeof f.node === "string" && typeof f.nodeName === "string" && typeof f.pin === "string"
  && (f.only === undefined || f.only === true) && (f.reroutes === undefined || isCount(f.reroutes));

/** What is linked to an input pin on one side (uasset-diff's PinSources). */
const isPinSources = (v: unknown): boolean => isObj(v) && isCount(v.links) && typeof v.default === "string"
  && Array.isArray(v.from) && v.from.length <= PIN_SOURCES && v.from.every(isPinSource);

/** The pin event fields of processor version 14: `value` is a default on one side and its links on the other; `unused` is a flag. */
function isPinChange(e: Record<string, unknown>): boolean {
  if (e.unused !== undefined && e.unused !== true) return false;
  if (e.field !== "value") return true;
  return (typeof e.before === "string" && isPinSources(e.after)) || (isPinSources(e.before) && typeof e.after === "string");
}
