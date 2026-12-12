/**
 * Report keys and where they live in the store
 * (docs/design/semantic-diff-integration.md, sections 4.1 and 5.7).
 *
 *   <root>/.locks/<server>-<repositoryId>-<revision>-<processorVersion>.lock
 *   <root>/.work/<generation>/
 *   <root>/<server>/<repositoryId>/<revision>/<processorVersion>.json
 *
 * Only pattern-checked ids ever become path segments: every function that builds a path or a
 * name checks its input first (F027), so a caller that skipped validation gets an
 * InvalidKeyError, not a path outside the store.
 */

/**
 * The generator's code-behaviour version (SD-8). Bump it, by hand, whenever a code change
 * could change a stored report for the same input and limit profile: handler behaviour,
 * classification, report shape or outcome codes. Limits are not part of it (they are
 * recorded in the envelope).
 */
export const PROCESSOR_VERSION = "5";

/**
 * Older processor versions whose stored reports the API may serve while no report of
 * PROCESSOR_VERSION exists for a revision, when `servableAsCurrent` holds for the report: then
 * its semantic content is what PROCESSOR_VERSION produces for the same input.
 *
 * - Version 3 only added optional Blueprint graph views
 *   (docs/design/blueprint-graph-visualization.md, section 5.9); its events are byte-identical
 *   to version 2's. A version-2 report has no views (`no_views_in_report`).
 * - Version 4 registers godot-diff (docs/godot-diff.md). It changes exactly one outcome: a
 *   changed `.tscn` / `.tres` file, `no_handler` before, is now compared. Everything else,
 *   Unreal included, is unchanged.
 * - Version 5 registers unity-diff (docs/unity-diff.md; Y-D10). It changes exactly one
 *   outcome: a changed `.unity` / `.prefab` / `.asset` / `.mat` file, `no_handler` before, is
 *   now compared. Everything else, Unreal and Godot included, is unchanged.
 */
export const COMPATIBLE_PROCESSOR_VERSIONS: readonly string[] = ["4", "3", "2"];

/**
 * Paths a handler added since the compatible versions takes: godot-diff's `.tscn` / `.tres`
 * (since version 4) and unity-diff's `.unity` / `.prefab` / `.asset` / `.mat` (since version
 * 5); tests keep them in step with the handlers. Not imported from the differs: the store does
 * not depend on parsers. A version-4 report never has a Godot `no_handler`, so the Godot half
 * only ever excludes version-3 and version-2 reports.
 */
export const HANDLED_SINCE_COMPATIBLE = /\.(tscn|tres|unity|prefab|asset|mat)$/i;

/**
 * Whether a report of a compatible older version says what PROCESSOR_VERSION would: it has no
 * file that it left `no_handler` and that a newer handler now takes. Otherwise the report is
 * not served in place of the current version's, and the page shows that a report of another
 * version exists (regeneration needed, ES-6); nothing is regenerated automatically.
 */
export function servableAsCurrent(report: { files: { path: string; processing: { code?: string } }[] }): boolean {
  return !report.files.some(f => f.processing.code === "no_handler" && HANDLED_SINCE_COMPATIBLE.test(f.path));
}

export const STORED_REPORT_SCHEMA = "lorehub.stored-report/v1";

/** The largest stored report (section 8): the generator publishes nothing larger, the API reads nothing larger. */
export const MAX_STORED_BYTES = 16 * 1024 * 1024;

export const PATTERNS = {
  server: /^[0-9a-f]{16}$/,
  repositoryId: /^[0-9a-f]{32}$/,
  revision: /^[0-9a-f]{64}$/,
  processorVersion: /^[1-9][0-9]{0,5}$/,
  generation: /^[0-9a-f]{32}$/,
} as const;

export interface ReportKey {
  /** serverKey(canonical server URL): 16 hex. */
  server: string;
  /** Lore repository id: 32 hex. */
  repositoryId: string;
  /** Full revision hash: 64 hex. */
  revision: string;
  processorVersion: string;
}

export function isReportKey(key: unknown): key is ReportKey {
  if (!key || typeof key !== "object") return false;
  const k = key as Record<string, unknown>;
  return (["server", "repositoryId", "revision", "processorVersion"] as const)
    .every(f => typeof k[f] === "string" && PATTERNS[f].test(k[f] as string));
}

/** A key, generation id or directory segment that is not of the fixed form. Nothing was touched. */
export class InvalidKeyError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidKeyError";
  }
}

export function checkKey(key: ReportKey): void {
  if (!isReportKey(key)) throw new InvalidKeyError("not a valid report key");
}

export function isGeneration(generation: unknown): generation is string {
  return typeof generation === "string" && PATTERNS.generation.test(generation);
}

export function checkGeneration(generation: string): void {
  if (!isGeneration(generation)) throw new InvalidKeyError("not a valid generation id");
}

/** Directory segments below the root that hold the key's report. */
export function keyDirSegments(key: ReportKey): string[] {
  checkKey(key);
  return [key.server, key.repositoryId, key.revision];
}
export function reportFileName(key: ReportKey): string {
  checkKey(key);
  return `${key.processorVersion}.json`;
}
export function lockFileName(key: ReportKey): string {
  checkKey(key);
  return `${key.server}-${key.repositoryId}-${key.revision}-${key.processorVersion}.lock`;
}
export const LOCKS_DIR = ".locks";
export const WORK_DIR = ".work";

/**
 * Checks that `segments` is one of the store's directories: nothing (the root), `.locks`,
 * `.work[/<generation>]`, or `<server>[/<repositoryId>[/<revision>]]`.
 */
export function checkSegments(segments: readonly string[]): void {
  const matches = (pattern: RegExp, s: unknown) => typeof s === "string" && pattern.test(s);
  const ok = Array.isArray(segments) && (
    segments.length === 0
    || (segments[0] === LOCKS_DIR && segments.length === 1)
    || (segments[0] === WORK_DIR && (segments.length === 1 || (segments.length === 2 && isGeneration(segments[1]))))
    || (segments.length <= 3 && [...segments].every((s, i) => matches([PATTERNS.server, PATTERNS.repositoryId, PATTERNS.revision][i], s))));
  if (!ok) throw new InvalidKeyError("not a directory of the report store");
}
