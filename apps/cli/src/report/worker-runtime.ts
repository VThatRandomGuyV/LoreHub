/**
 * The worker side of the protocol (protocol.ts), shared by the real worker and test workers.
 *
 * - Exits as soon as the IPC channel disconnects, so a worker doesn't outlive a parent that
 *   was killed. This is a JavaScript callback: it runs only when the event loop is free.
 *   Lore SDK calls are asynchronous, so a pending native call doesn't block it, but a worker
 *   stuck in synchronous work exits only once that work returns. The parent's own
 *   termination (tree kill) never depends on it.
 * - Takes exactly one job. Writes failure.json with a code and exits 1 on failure. Details go
 *   to stderr (the operator's console) only.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_PARENT_GONE, FAILURE_FILE, isWorkerJob, type WorkerFailureCode, type WorkerJob } from "./protocol.ts";

export class WorkerFailure extends Error {
  readonly code: WorkerFailureCode;
  constructor(code: WorkerFailureCode, message: string) {
    super(message);
    this.name = "WorkerFailure";
    this.code = code;
  }
}

export function runWorker(handle: (job: WorkerJob) => Promise<void>, classify: (e: unknown) => WorkerFailureCode): void {
  if (!process.send) {
    console.error("this is the report generator's worker; it is started by `lorehub-lore report --store`");
    process.exit(2);
  }
  process.on("disconnect", () => process.exit(EXIT_PARENT_GONE));
  process.once("message", async (message: unknown) => {
    if (!isWorkerJob(message)) {
      console.error("worker: malformed job");
      process.exit(2);
    }
    const job = message;
    try {
      await handle(job);
    } catch (e) {
      const code = e instanceof WorkerFailure ? e.code : classify(e);
      console.error(`worker: ${code}: ${e instanceof Error ? e.message : String(e)}`);
      try {
        writeFileSync(join(job.workDir, FAILURE_FILE), JSON.stringify({ code }), { flag: "wx" });
      } catch (writeError) {
        console.error(`worker: could not write ${FAILURE_FILE}: ${(writeError as Error).message}`);
      }
      process.exit(1);
    }
    process.exit(0);
  });
}
