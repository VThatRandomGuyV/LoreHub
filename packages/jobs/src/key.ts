/**
 * Job identity (docs/design/report-processing-pipeline.md, section 5).
 *
 *   (serverKey, repositoryId, revision, baseline, processorVersion)
 *
 * The report store's key is the same without the baseline (while only first-parent baselines
 * exist, the base is a function of the revision). The field names follow the report store's
 * `ReportKey`, imported as a type only: this package loads nothing at run time. The patterns
 * repeat the report store's; a test checks that they are equal.
 */
import type { ReportKey } from "@lorehub/report-store";

export const KEY_PATTERNS = {
  server: /^[0-9a-f]{16}$/,
  repositoryId: /^[0-9a-f]{32}$/,
  revision: /^[0-9a-f]{64}$/,
  processorVersion: /^[1-9][0-9]{0,5}$/,
  /** `first-parent:<64 hex>` or `root` (D006: only first-parent baselines exist). */
  baseline: /^(?:root|first-parent:[0-9a-f]{64})$/,
  /** A generation id: 32 hex, chosen by the API at claim time (section 5). */
  generation: /^[0-9a-f]{32}$/,
} as const;

export interface JobKey extends ReportKey {
  /** `first-parent:<64 hex>` or `root`, resolved at enqueue time. */
  baseline: string;
}

const KEY_FIELDS = ["server", "repositoryId", "revision", "baseline", "processorVersion"] as const;

export function isJobKey(value: unknown): value is JobKey {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return KEY_FIELDS.every(f => typeof v[f] === "string" && KEY_PATTERNS[f].test(v[f] as string));
}

export class InvalidJobKeyError extends TypeError {
  constructor(message = "not a valid job key") {
    super(message);
    this.name = "InvalidJobKeyError";
  }
}

export function checkJobKey(key: unknown): asserts key is JobKey {
  if (!isJobKey(key)) throw new InvalidJobKeyError();
}

/** Only the five key fields, in a fixed order (drops anything else a caller passed). */
export function normalizeJobKey(key: JobKey): JobKey {
  checkJobKey(key);
  return { server: key.server, repositoryId: key.repositoryId, revision: key.revision, baseline: key.baseline, processorVersion: key.processorVersion };
}

/** The unique identity of a job as one string (the store's unique index). */
export function jobKeyString(key: JobKey): string {
  checkJobKey(key);
  return KEY_FIELDS.map(f => key[f]).join("/");
}

/** The report store's key for this job (the baseline is not part of it, section 5). */
export function reportKeyOf(key: JobKey): ReportKey {
  checkJobKey(key);
  return { server: key.server, repositoryId: key.repositoryId, revision: key.revision, processorVersion: key.processorVersion };
}

const REPORT_KEY_FIELDS = ["server", "repositoryId", "revision", "processorVersion"] as const;

/** Throws InvalidJobKeyError unless `key` is a report key (the job key without its baseline). */
export function checkReportKey(key: unknown): asserts key is ReportKey {
  if (!key || typeof key !== "object") throw new InvalidJobKeyError("not a valid report key");
  const v = key as Record<string, unknown>;
  if (!REPORT_KEY_FIELDS.every(f => typeof v[f] === "string" && KEY_PATTERNS[f].test(v[f] as string))) throw new InvalidJobKeyError("not a valid report key");
}

export function sameReportKey(a: ReportKey, b: ReportKey): boolean {
  return a.server === b.server && a.repositoryId === b.repositoryId && a.revision === b.revision && a.processorVersion === b.processorVersion;
}

export function isGenerationId(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERNS.generation.test(value);
}
