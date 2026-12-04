/**
 * Diagnostic rules for stored reports (docs/design/semantic-diff-integration.md, section 5.5).
 *
 * Repository-authored content (paths, asset/graph/node/pin/variable/key names, event text,
 * handler summaries and warnings derived from asset data, lore-client's templated report
 * warnings) may be stored. Operational diagnostics (Lore and filesystem error messages,
 * exception text, server URLs, local paths, process details) never are: the worker prints
 * them to the operator's console, and the stored report keeps only fixed messages chosen by
 * outcome code.
 *
 * The stored report is built from an allow-list of fields, so new free-text fields in the
 * worker's report are dropped rather than stored. The forbidden-string search is a last line
 * of defence: a hit means nothing is published (fail closed), never a substitution.
 */
import type { CommitReport, FileReport, HandlerOutput } from "@lorehub/core";
import { HANDLER_ERROR_SUMMARIES, PROCESSING_MESSAGES } from "@lorehub/report-store";

const pick = <T extends Record<string, unknown>>(value: T, fields: string[]) =>
  Object.fromEntries(fields.filter(f => value[f] !== undefined).map(f => [f, value[f]]));

function storedOutput(processing: FileReport["processing"]): HandlerOutput | undefined {
  const output = processing.output;
  if (!output) return undefined;
  const result = output.result && typeof output.result === "object" && !Array.isArray(output.result)
    ? Object.fromEntries(Object.entries(output.result as Record<string, unknown>).filter(([k]) => k !== "error"))
    : output.result;
  if (processing.code === "handler_error") {
    // Free text from decoding bytes is not needed to show the outcome; a fixed summary replaces it.
    const summary = HANDLER_ERROR_SUMMARIES[processing.handler ?? ""] ?? PROCESSING_MESSAGES.handler_error;
    return { status: output.status, summary: [summary], warnings: [], result };
  }
  return { status: output.status, summary: output.summary, warnings: output.warnings, result };
}

/**
 * The report as stored: `source` without the server, `repository` without the URL, every
 * `reason` replaced by the fixed message for its code, handler error text dropped.
 */
export function storedCommitReport(report: CommitReport): CommitReport {
  return {
    schema: report.schema,
    source: pick(report.source, ["system", "client", "access"]) as CommitReport["source"],
    repository: pick(report.repository, ["id", "name", "defaultBranch"]),
    revision: pick(report.revision, ["id", "number", "parents", "base"]) as CommitReport["revision"],
    status: report.status,
    files: report.files.map(f => {
      const p = f.processing;
      const output = storedOutput(p);
      return {
        path: f.path,
        ...(f.previousPath !== undefined && { previousPath: f.previousPath }),
        kind: f.kind,
        contentChanged: f.contentChanged,
        ...(f.before && { before: pick(f.before, ["path", "contentId"]) as FileReport["before"] }),
        ...(f.after && { after: pick(f.after, ["path", "contentId"]) as FileReport["after"] }),
        processing: {
          status: p.status,
          ...(p.code !== undefined && { code: p.code, reason: PROCESSING_MESSAGES[p.code] }),
          ...(p.handler !== undefined && { handler: p.handler }),
          ...(output && { output }),
        },
      };
    }),
    warnings: report.warnings,
  };
}

/** Strings that must never appear in a stored report: server URLs and local directories. */
export function forbiddenStrings(input: { url: string; serverUrl: string; directories: string[] }): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length >= 4) out.add(s);
  };
  add(input.url);
  add(input.serverUrl);
  add(input.serverUrl.replace(/^lore:\/\//, "")); // host:port
  for (const dir of input.directories) {
    const trimmed = dir.replace(/[\\/]+$/, "");
    add(trimmed);
    add(trimmed.replace(/\\/g, "/"));
  }
  return [...out];
}

/**
 * The first forbidden string found in any key or string value of `value`, or null.
 * Compared case-insensitively, with `\` and `/` treated alike.
 */
export function findForbidden(value: unknown, forbidden: string[]): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/\\/g, "/");
  const needles = forbidden.map(f => [f, norm(f)] as const);
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    const strings: string[] = [];
    if (typeof v === "string") strings.push(v);
    else if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) {
        strings.push(k);
        stack.push(child);
      }
    }
    for (const s of strings) {
      const n = norm(s);
      for (const [original, needle] of needles) if (n.includes(needle)) return original;
    }
  }
  return null;
}
