/**
 * Report keys and where they live in the store
 * (docs/design/semantic-diff-integration.md, sections 4.1 and 5.7).
 *
 *   <root>/.locks/<server>-<repositoryId>-<revision>-<processorVersion>.lock
 *   <root>/.work/<generation>/
 *   <root>/<server>/<repositoryId>/<revision>/<processorVersion>.json
 *
 * Only pattern-checked ids ever become path segments.
 */

/**
 * The generator's code-behaviour version (SD-8). Bump it, by hand, whenever a code change
 * could change a stored report for the same input and limit profile: handler behaviour,
 * classification, report shape or outcome codes. Limits are not part of it (they are
 * recorded in the envelope).
 */
export const PROCESSOR_VERSION = "1";

export const STORED_REPORT_SCHEMA = "lorehub.stored-report/v1";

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

export function checkKey(key: ReportKey): void {
  if (!isReportKey(key)) throw new TypeError("not a valid report key");
}

/** Directory segments below the root that hold the key's report. */
export const keyDirSegments = (key: ReportKey): string[] => [key.server, key.repositoryId, key.revision];
export const reportFileName = (key: ReportKey) => `${key.processorVersion}.json`;
export const lockFileName = (key: ReportKey) => `${key.server}-${key.repositoryId}-${key.revision}-${key.processorVersion}.lock`;
export const LOCKS_DIR = ".locks";
export const WORK_DIR = ".work";
