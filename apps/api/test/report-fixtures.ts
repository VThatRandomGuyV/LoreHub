// Synthetic stored reports for the report API tests. Everything is made up here: no Lore
// server, no Unreal asset and no generated file is needed.
import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { DEV_ACCESS } from "./access-fixtures.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InjectOptions } from "fastify";
import type { CommitReport, FileReport, HandlerOutput, ProcessingCode } from "@lorehub/core";
import { serverKey } from "@lorehub/lore-client";
import { PROCESSOR_VERSION, ReportStore, STORED_REPORT_SCHEMA, publishReport, type ReportKey, type StoredReport } from "@lorehub/report-store";
import type { ReportLookup, RepositorySummary } from "@lorehub/api-types";
import { ReportService, type ReportServiceOptions } from "../src/reports.ts";
import type { Access } from "../src/access.ts";
import { buildServer, type RepositoryBrowser, type ServerOptions } from "../src/server.ts";
import { cleanupStack } from "./cleanup.ts";

export const POSIX = process.platform !== "win32";
export const PORT = 4300;
export const SERVERS = [{ id: "local", label: "Local Lore", url: "lore://lore.example.test:41337" }];
export const ID = "01a22fa2fca773059f7dec58cbf7d177";
export const OTHER_ID = "f".repeat(32);
export const REV = "b".repeat(64);
export const BASE = "c".repeat(64);
export const KEY: ReportKey = { server: serverKey(SERVERS[0]!.url), repositoryId: ID, revision: REV, processorVersion: PROCESSOR_VERSION };
export const gen = (n: number) => n.toString(16).padStart(32, "0");
export const rev = (n: number) => n.toString(16).padStart(64, "d");

export interface FakeEvent { op: string; kind: string; name: string; text: string; graph?: { id: string; name: string }; [extra: string]: unknown }

export const event = (n: number, extra: Partial<FakeEvent> = {}): FakeEvent =>
  ({ op: "added", kind: "node", name: `Node ${n}`, text: `Node added: Node ${n}`, id: `raw-id-${n}`, before: { raw: "raw property value" }, ...extra });

export function output(status: HandlerOutput["status"], changes: unknown[] = [], extra: Record<string, unknown> = {}): HandlerOutput {
  return {
    status, summary: changes.map((_, i) => `line ${i}`), warnings: [],
    result: { status, before: { class: "Blueprint", path: "/Game/Snapshot" }, after: { class: "Blueprint" }, changes, warnings: [], identical: false, ...extra },
  };
}

type Common = { path: string; kind: FileReport["kind"]; contentChanged: boolean; previousPath?: string };
const sides = (c: Common): FileReport => ({
  ...c,
  ...(c.kind !== "added" && { before: { path: c.previousPath ?? c.path, contentId: "content-id-before" } }),
  ...(c.kind !== "removed" && { after: { path: c.path, contentId: "content-id-after" } }),
  processing: { status: "skipped" },
});

export const diffed = (path: string, changes: unknown[], status: "ok" | "partial" = "ok", extra: Record<string, unknown> = {}): FileReport =>
  ({ ...sides({ path, kind: "modified", contentChanged: true }), processing: { status: "diffed", handler: "uasset-diff", output: output(status, changes, extra) } });

export function outcome(path: string, code: ProcessingCode, over: Partial<Common> = {}): FileReport {
  const status = ["added", "removed", "unchanged"].includes(code) ? "skipped" : code === "no_handler" || code === "handler_unsupported" ? "unsupported" : "error";
  const kind = code === "added" || code === "removed" ? code : over.kind ?? "modified";
  return {
    ...sides({ path, contentChanged: code !== "unchanged", ...over, kind }),
    processing: {
      status, code, reason: "a stored free-text reason",
      ...((status === "error" || code === "handler_unsupported") && { handler: "uasset-diff" }),
      ...(code === "handler_unsupported" && { output: output("unsupported") }),
      ...(code === "handler_error" && { output: { ...output("error"), summary: ["Cannot read C:\\secret\\path"], warnings: ["ENOENT /home/secret"] } }),
    },
  };
}

/** One file per outcome, in path order. */
export const everyOutcome = (): FileReport[] => [
  outcome("Content/a.uasset", "added"),
  diffed("Content/b.uasset", [event(1, { graph: { id: "graph-1", name: "EventGraph" } }), event(2, { op: "changed", kind: "variable" })]),
  diffed("Content/c.uasset", [event(3)], "partial"),
  outcome("Content/d.uasset", "removed"),
  outcome("Content/e.uasset", "file_limit"),
  outcome("Content/f.uasset", "size_limit"),
  outcome("Content/g.uasset", "size_unknown"),
  outcome("Content/h.uasset", "handler_error"),
  outcome("Content/i.uasset", "handler_threw"),
  outcome("Content/j.uasset", "handler_unsupported"),
  outcome("Content/k.uasset", "no_content"),
  outcome("Content/l.uasset", "read_failed"),
  outcome("Content/m.uasset", "unchanged", { kind: "moved", previousPath: "Old/m.uasset" }),
  outcome("Docs/n.txt", "no_handler"),
];

export function report(files: FileReport[], extra: Partial<CommitReport> = {}): CommitReport {
  const partial = files.some(f => f.processing.status === "error" || f.processing.output?.status === "partial");
  return {
    schema: "lorehub.commit-report/v1",
    source: { system: "lore", client: "@lore-vcs/sdk 0.14.0", access: "bare clone", server: "lore://stored.example.test:1" },
    repository: { id: ID, name: "game", defaultBranch: "main", url: "lore://stored.example.test:1/game" },
    revision: { id: REV, number: 2, parents: [BASE], base: BASE },
    status: partial ? "partial" : "ok",
    files,
    warnings: [],
    ...extra,
  };
}

export function envelope(files: FileReport[] = everyOutcome(), over: Partial<StoredReport> = {}): StoredReport {
  const key = over.key ?? KEY;
  return {
    schema: STORED_REPORT_SCHEMA, key, generation: gen(1),
    processor: { version: key.processorVersion, handlers: ["uasset-diff"], client: "@lore-vcs/sdk 0.14.0" },
    limits: { maxHandledFiles: 500, maxFileBytes: 67108864, timeoutMs: 600000, heapMiB: 1024 },
    generatedAt: 1796183137576, durationMs: 8123,
    report: report(files, { repository: { id: key.repositoryId }, revision: { id: key.revision, number: 2, parents: [BASE], base: BASE } }),
    ...over,
  };
}

/** A directory link: a junction on Windows (no privileges needed), a symlink elsewhere. */
export const linkDir = (target: string, path: string) => symlinkSync(target, path, POSIX ? "dir" : "junction");

/** A browser of which only `repositories` is used. `listing.id` is what the next listing returns. */
export function listingBrowser() {
  const listing = { id: ID as string, calls: 0, repositories: null as RepositorySummary[] | null, fail: null as Error | null };
  const browser = {
    stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
    repositories: async (server: string) => {
      listing.calls++;
      if (listing.fail) throw listing.fail;
      return listing.repositories ?? [{ server, name: "game", id: listing.id }];
    },
  } as unknown as RepositoryBrowser;
  return { browser, listing };
}

export interface SetupOptions {
  limits?: ReportServiceOptions["limits"];
  hooks?: ReportServiceOptions["hooks"];
  /** Stage 5: the job status of a key, as the API passes it when it processes reports. */
  processing?: ReportServiceOptions["processing"];
  /** Don't create the store. */
  noStore?: boolean;
  browser?: RepositoryBrowser;
  /** Item 4: identity and grants (default: development mode). */
  access?: Access;
  /** The page's job status route (`/revisions/{rev}/processing`); absent: no such route. */
  processingStatus?: ServerOptions["processingStatus"];
}

/** A report store in a temporary directory, the service over it, and the API over that. */
export function setup(t: { after(fn: () => unknown): void }, options: SetupOptions = {}) {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), "lorehub-reports-"));
  defer(() => {
    if (POSIX) chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const reportsDir = join(dir, "store");
  const store = options.noStore ? null : ReportStore.open(reportsDir, { create: true });
  const { browser: fake, listing } = listingBrowser();
  const browser = options.browser ?? fake;
  const logs: string[] = [];
  const service = new ReportService({
    repositories: id => browser.repositories(id), servers: SERVERS, reportsDir, limits: options.limits, hooks: options.hooks, processing: options.processing,
    log: (fields, message) => { logs.push(`${message} ${JSON.stringify(fields)}`); },
  });
  const app = buildServer({ access: options.access ?? DEV_ACCESS, browser, servers: SERVERS, port: PORT, reports: service, processingStatus: options.processingStatus });
  defer(() => app.close());
  const raw = (revision = REV, extra: Partial<InjectOptions> = {}) =>
    app.inject({ method: "GET", url: `/api/repos/local/game/revisions/${revision}/report`, headers: { host: `127.0.0.1:${PORT}` }, ...extra } as InjectOptions);
  const lookup = async (revision = REV): Promise<ReportLookup> => {
    const r = await raw(revision);
    if (r.statusCode !== 200) throw new Error(`HTTP ${r.statusCode}: ${r.body}`);
    return r.json() as ReportLookup;
  };
  const publishBytes = (bytes: Uint8Array | string, key = KEY, generation = gen(1)) =>
    publishReport(store!, key, generation, typeof bytes === "string" ? Buffer.from(bytes) : bytes, { replace: true });
  const publish = (stored: unknown, key = KEY) => publishBytes(JSON.stringify(stored), key);
  return { dir, reportsDir, store: store!, service, app, raw, lookup, publish, publishBytes, listing, logs, defer };
}

export function available(lookup: ReportLookup) {
  if (lookup.state !== "available") throw new Error(`expected available, got ${JSON.stringify(lookup)}`);
  return lookup.report;
}
