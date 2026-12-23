/**
 * lorehub-lore: a JSON commit report for one Lore revision.
 *
 *   lorehub-lore report --url <lore://host:port/repository> [--revision <spec>]
 *   lorehub-lore report --instance <path to a local Lore instance> [--revision <spec>]
 *
 * Prints a CommitReport (@lorehub/core) on stdout. .uasset and .umap files are
 * diffed by @lorehub/uasset-diff; other files are listed without a diff.
 * Exit codes: 0 report status ok or partial, 1 error, 2 usage.
 *
 *   lorehub-lore report --url <lore://host:port/repository> --repository-id <32 hex>
 *     --revision <64 hex> --store <reports directory> [--replace]
 *     [--max-files N] [--max-file-mib N] [--timeout-s N] [--heap-mib N]
 *
 * Generates the report in a separate worker process and publishes it to the report store
 * (docs/design/semantic-diff-integration.md, section 5; report/generate.ts). Exit codes:
 * 0 published, 1 generation failed (nothing published), 2 usage, 3 refused (lock held,
 * report exists without --replace, untrusted store, too little free disk), 4 needs the
 * operator (leftovers, or a published report whose directory sync failed; see the printed
 * message and paths).
 */
import { pathToFileURL } from "node:url";
import { buildCommitReport, errorReport, type CommitReport, type FileHandler } from "@lorehub/core";
import type { LoreTarget } from "@lorehub/lore-client";
import { parseRepositoryUrl } from "@lorehub/lore-client/server-url";
import type { ReportLimits } from "@lorehub/report-store";
import { HANDLERS as REPORT_HANDLERS } from "./report/handlers.ts";

export const HANDLERS: FileHandler[] = REPORT_HANDLERS;

export async function loreReport(target: LoreTarget, handlers = HANDLERS): Promise<CommitReport> {
  // Loaded here so that `report --store` (whose parent must not load the SDK) never imports it.
  const { openRevision } = await import("@lorehub/lore-client");
  let open;
  try {
    // Diagnostics (such as a temporary clone that could not be removed) go to stderr; stdout is the report.
    open = await openRevision(target, { log: line => console.error(line) });
  } catch (e) {
    return errorReport({ system: "lore", ...(target.url && { server: target.url }) }, target.revision ?? "(current)", e);
  }
  try {
    return await buildCommitReport(open, handlers);
  } finally {
    await open.close();
  }
}

const USAGE = `usage:
  lorehub-lore report (--url <lore://host:port/repository> | --instance <path>) [--revision <spec>]
  lorehub-lore report --url <lore://host:port/repository> --repository-id <32 hex> --revision <64 hex>
    --store <reports directory> [--replace] [--max-files N] [--max-file-mib N] [--timeout-s N] [--heap-mib N]`;

export interface StoreCommand {
  mode: "store";
  url: string;
  repositoryId: string;
  revision: string;
  store: string;
  replace: boolean;
  limits: ReportLimits;
}
export type Command = { mode: "print"; target: LoreTarget } | StoreCommand;

const VALUE_FLAGS = ["--url", "--instance", "--revision", "--repository-id", "--store", "--max-files", "--max-file-mib", "--timeout-s", "--heap-mib"];
/** Store-mode numeric limits: flag, allowed range, and how it maps to ReportLimits. */
const LIMIT_FLAGS: Record<string, { min: number; max: number; set: (l: ReportLimits, n: number) => void }> = {
  "--max-files": { min: 1, max: 100_000, set: (l, n) => { l.maxHandledFiles = n; } },
  "--max-file-mib": { min: 1, max: 4096, set: (l, n) => { l.maxFileBytes = n * 1024 * 1024; } },
  "--timeout-s": { min: 1, max: 86_400, set: (l, n) => { l.timeoutMs = n * 1000; } },
  "--heap-mib": { min: 64, max: 65_536, set: (l, n) => { l.heapMiB = n; } },
};
export const DEFAULT_REPORT_LIMITS: ReportLimits = { maxHandledFiles: 500, maxFileBytes: 64 * 1024 * 1024, timeoutMs: 10 * 60_000, heapMiB: 1024 };

/** Parses `report …`. Returns the command, or a usage error message. */
export function parseCommand(argv: string[]): Command | { error: string } {
  if (argv[0] !== "report") return { error: "expected the report command" };
  const values = new Map<string, string>();
  let replace = false;
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--replace") {
      if (replace) return { error: "--replace given twice" };
      replace = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(flag)) return { error: `unknown argument ${flag}` };
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) return { error: `${flag} needs a value` };
    if (values.has(flag)) return { error: `${flag} given twice` };
    values.set(flag, value);
  }
  const url = values.get("--url"), instance = values.get("--instance");
  if (!url === !instance) return { error: "give exactly one of --url and --instance" };

  if (!values.has("--store")) {
    const storeOnly = [...values.keys()].filter(f => f === "--repository-id" || Object.hasOwn(LIMIT_FLAGS, f));
    if (replace) storeOnly.push("--replace");
    if (storeOnly.length) return { error: `${storeOnly.join(", ")} only go with --store` };
    const target: LoreTarget = {};
    if (url) target.url = url;
    if (instance) target.instance = instance;
    if (values.has("--revision")) target.revision = values.get("--revision");
    return { mode: "print", target };
  }

  // --store: everything needed for the key must be given and exact before anything is touched.
  if (instance) return { error: "--store needs --url, not --instance (stored reports must come from a server)" };
  try {
    parseRepositoryUrl(url!);
  } catch (e) {
    return { error: `--url: ${(e as Error).message}` };
  }
  const repositoryId = values.get("--repository-id");
  if (!repositoryId || !/^[0-9a-f]{32}$/.test(repositoryId)) return { error: "--store needs --repository-id: the repository's 32-character lower-case hex id" };
  const revision = values.get("--revision");
  if (!revision || !/^[0-9a-f]{64}$/.test(revision)) return { error: "--store needs --revision as a full 64-character lower-case hex hash (no short hashes or branch specifiers)" };
  const limits: ReportLimits = { ...DEFAULT_REPORT_LIMITS };
  for (const [flag, spec] of Object.entries(LIMIT_FLAGS)) {
    const raw = values.get(flag);
    if (raw === undefined) continue;
    const n = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(n) || n < spec.min || n > spec.max) return { error: `${flag} must be a whole number from ${spec.min} to ${spec.max}` };
    spec.set(limits, n);
  }
  return { mode: "store", url: url!, repositoryId, revision, store: values.get("--store")!, replace, limits };
}

/** The print-mode target, or null for anything else (kept for existing callers). */
export function parseArgs(argv: string[]): LoreTarget | null {
  const command = parseCommand(argv);
  return "mode" in command && command.mode === "print" ? command.target : null;
}

export async function main(argv: string[]): Promise<number> {
  const command = parseCommand(argv);
  if ("error" in command) {
    console.error(`${command.error}\n${USAGE}`);
    return 2;
  }
  if (command.mode === "store") {
    // Every write to a closed terminal fails; unhandled, that ends the process before the report's lock is released.
    for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
    const { generateReport } = await import("./report/generate.ts");
    return generateReport(command);
  }
  const report = await loreReport(command.target);
  console.log(JSON.stringify(report, null, 2));
  return report.status === "error" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
