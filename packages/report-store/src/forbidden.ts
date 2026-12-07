/**
 * The forbidden-string check for stored reports (docs/design/semantic-diff-integration.md,
 * section 5.5): server URLs and local directories must never appear in a stored report.
 *
 * Shared by the generator's producer (apps/cli), which refuses to publish an envelope that
 * holds one, and the API (stage 4), which checks a runner's result for its own paths and
 * server URLs before publishing it (docs/design/report-processing-pipeline.md, section 10.1).
 * Moved here from apps/cli/src/report/sanitize.ts unchanged, so that the API needs no CLI code.
 */

/** Strings that must never appear in a stored report: server URLs and local directories. */
export function forbiddenStrings(input: { url: string; serverUrl: string; directories: string[] }): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length >= 4) out.add(s);
  };
  add(input.url);
  add(input.serverUrl);
  add(input.serverUrl.replace(/^lores?:\/\//, "")); // host:port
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
