/**
 * Runs the generator's parent with the fake worker, so a test can kill the parent process
 * itself (criterion 8). Arguments: <store directory>. The worker's behaviour comes from
 * LOREHUB_FAKE_WORKER as usual. Parent messages go to stderr ("worker pid N; …").
 */
import { fileURLToPath } from "node:url";
import { generateReport } from "../../src/report/generate.ts";

const store = process.argv[2];
process.exitCode = await generateReport({
  url: "lore://127.0.0.1:1/fake",
  repositoryId: "a".repeat(32),
  revision: "b".repeat(64),
  store,
  replace: false,
  limits: { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 60_000, heapMiB: 128 },
}, {
  workerScript: fileURLToPath(new URL("./fake-worker.ts", import.meta.url)),
  minFreeBytes: 0,
});
