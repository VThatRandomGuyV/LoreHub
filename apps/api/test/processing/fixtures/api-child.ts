// A LoreHub API in its own process for the crash tests (A34.2) and the mixed-load measurement:
// the real start-up, listeners and publisher thread, with a fake browser for Lore (no server).
//
//   node --experimental-strip-types api-child.ts <config.json>
//
// Environment: LOREHUB_TEST_FAULT arms a fault point (faults.ts); LOREHUB_LOG_LEVEL the log
// level; LOREHUB_TEST_CLOCK_OFFSET_MS moves the job store's clock ahead (a restart "later");
// LOREHUB_TEST_REAL_BROWSER=1 keeps the real LoreBrowser (the measurement against a Lore server).
// Prints `READY <json>` once listening. Reads commands on stdin: `stop` (graceful stop, then exit 0) and `stats` (one `STATS <json>` line: event-loop delay, memory).
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { loadConfig } from "../../../src/config.ts";
import { startApi } from "../../../src/main.ts";
import { FAULT_ENV, parseFault } from "../../../src/processing/faults.ts";
import { fakeBrowser, type FakeLore } from "../harness.ts";
import { BASE, ID } from "../../report-fixtures.ts";

const config = loadConfig(process.argv[2]!);
const lore: FakeLore = { repositoryId: ID, base: BASE, calls: 0 };
const delay = monitorEventLoopDelay({ resolution: 1 });
delay.enable();

try {
  const api = await startApi(config, process.env.LOREHUB_LOG_LEVEL ?? "silent", {
    ...(process.env.LOREHUB_TEST_REAL_BROWSER !== "1" && { browser: opened => fakeBrowser(opened, lore) }),
    processing: {
      fault: parseFault(process.env[FAULT_ENV]),
      ...(process.env.LOREHUB_TEST_CLOCK_OFFSET_MS && { clock: { now: () => Date.now() + Number(process.env.LOREHUB_TEST_CLOCK_OFFSET_MS) } }),
    },
  });
  process.stdout.write(`READY ${JSON.stringify({ url: api.url, runnerUrl: api.runnerUrl, adminUrl: api.adminUrl, adminTokenPath: api.processing?.adminTokenPath, pid: process.pid, startup: api.processing?.startup })}\n`);
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    if (line === "stats") {
      process.stdout.write(`STATS ${JSON.stringify({
        maxDelayMs: delay.max / 1e6, p99DelayMs: delay.percentile(99) / 1e6, meanDelayMs: delay.mean / 1e6,
        ...(m => ({ rss: m.rss, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers }))(process.memoryUsage()), processing: api.processing?.stats(),
      })}\n`);
      delay.reset();
    } else if (line === "stop") {
      api.stop().then(() => process.exit(0), e => { process.stderr.write(`stop failed: ${(e as Error).message}\n`); process.exit(1); });
    }
  });
} catch (e) {
  process.stdout.write(`FAILED ${JSON.stringify({ message: (e as Error).message })}\n`);
  process.exit(1);
}
