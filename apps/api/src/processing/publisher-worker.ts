/**
 * The publisher thread (section 10.4): parsing, validation, the forbidden-string scan, the key
 * lock, publication and recovery's report reads, off the API's event loop. One request at a
 * time; the main thread (publisher.ts) never sends a second before the first is answered.
 *
 * Protocol: the main thread posts `{ id, op, args }`; the thread answers `{ id, ok: true, value }`
 * or `{ id, ok: false, error }`. The thread never touches the job store.
 */
import { rmSync } from "node:fs";
import { hostname } from "node:os";
import { parentPort, workerData } from "node:worker_threads";
import type { JobKey, RecoveryDecision } from "@lorehub/jobs";
import { ReportStore, defaultLockEnvironment, type ReportKey } from "@lorehub/report-store";
import { armed, hit, type Faults } from "./faults.ts";
import { observePublication, observeReport, performActions, publishResult, scanStore, syncDirectory, validateResult, type PublishInput } from "./publication.ts";

export interface PublisherWorkerData {
  reportsDir: string;
  fault: Faults | null;
}

export type PublisherRequest =
  | { op: "validate"; args: { spoolPath: string; key: JobKey; forbidden: string[] } }
  | { op: "publish"; args: Omit<PublishInput, "env"> }
  | { op: "observe"; args: { key: ReportKey; generation: string } }
  | { op: "observeReports"; args: { keys: ReportKey[] } }
  | { op: "perform"; args: { key: ReportKey; plan: Pick<RecoveryDecision, "actions" | "barrier"> } }
  | { op: "scan"; args: Record<string, never> }
  /** The names of the thread's environment variables (A36.1 test: none). */
  | { op: "environment"; args: Record<string, never> };

const data = workerData as PublisherWorkerData;
const fault = data.fault;
let store: ReportStore | null = null;
const storeOf = () => (store ??= ReportStore.open(data.reportsDir));

/** Recovery's directory sync (after a removal, and the F053 barrier), with its test fault point. */
const recoverySync = (dir: string) => { hit(fault, "recovery-sync"); syncDirectory(dir); };

// The thread shares the API's pid: a lock it takes names the API process (R1 then sees our own pid).
const env = { ...defaultLockEnvironment, pid: process.pid, hostname: hostname() };

async function handle(request: PublisherRequest): Promise<unknown> {
  switch (request.op) {
    case "validate":
      hit(fault, "validate");
      return validateResult(request.args.spoolPath, request.args);
    case "publish":
      return publishResult(storeOf(), { ...request.args, env }, {
        lock: { afterStage: () => hit(fault, "lock-staged"), afterLink: () => hit(fault, "lock-linked") },
        afterLock: () => hit(fault, "P2"),
        afterTemporary: () => hit(fault, "P3"),
        afterRename: () => hit(fault, "renamed"),
        ...(armed(fault, "release", "release-sync") && {
          remove: (path: string) => { hit(fault, "release"); rmSync(path, { force: true }); },
          syncDirectory: (dir: string) => { hit(fault, "release-sync"); syncDirectory(dir); },
        }),
      });
    case "observe":
      hit(fault, "observe");
      return observePublication(storeOf(), request.args.key, request.args.generation);
    case "observeReports":
      hit(fault, "observe");
      return request.args.keys.map(key => observeReport(storeOf(), key));
    case "perform":
      return performActions(storeOf(), request.args.key, request.args.plan, recoverySync);
    case "scan":
      return scanStore(storeOf());
    case "environment":
      return Object.keys(process.env);
  }
}

parentPort!.on("message", (message: { id: number } & PublisherRequest) => {
  handle(message).then(
    value => parentPort!.postMessage({ id: message.id, ok: true, value }),
    (e: unknown) => parentPort!.postMessage({ id: message.id, ok: false, error: { name: (e as Error)?.name ?? "Error", message: (e as Error)?.message ?? String(e) } }),
  );
});
