// A stand-in for the supervised runner (profile A tests), started by the API's supervisor in place
// of apps/runner/src/main.ts. Its behaviour comes from `fixture.json` beside the runner
// configuration (LOREHUB_RUNNER_CONFIG): the supervisor passes only allow-listed variables, so a
// test can't steer it through the environment.
//
//   { "mode": "real", "worker": "valid" }  the real runner (main), with the stage 1 fake worker
//       "worker": "actual"                  ... with the actual worker (SDK, a real Lore server)
//       "workerEnv": {...}                  ... more variables for the fake worker (LOREHUB_FAKE_MIB)
//       "heartbeatMs": null                 ... the runner's default heartbeat (otherwise 200 ms)
//       "events": true                      ... each runner event as a line `EVENT <json>` on stdout
//       "pids": true                        ... the fake worker appends its pid to pids.log (LOREHUB_FAKE_PIDS)
//       "blockOnStop": true                 ... when stdin ends, this process's thread blocks (120 s):
//                                               an unresponsive runner, whose worker is not killed by it
//   { "mode": "service" }                   the same, unsupervised (its own api and tokenFile: profile B)
//   { "mode": "inspect" }                   writes inspect.json (argv, environment, the handshake), then waits for stdin's end
//   { "mode": "exit", "code": 3 }           reads the handshake, exits with that code
//   { "mode": "deaf" }                      reads the handshake, ignores stdin's end, never exits
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../src/main.ts";

const configPath = process.env.LOREHUB_RUNNER_CONFIG!;
const dir = dirname(configPath);
const fixture = JSON.parse(readFileSync(join(dir, "fixture.json"), "utf8")) as { mode: string; code?: number; worker?: string; workerEnv?: Record<string, string>; heartbeatMs?: number | null; events?: boolean; pids?: boolean; blockOnStop?: boolean };
appendFileSync(join(dir, "starts.log"), `${process.pid}\n`);

function firstLine(): Promise<string> {
  return new Promise(resolve => {
    let text = "";
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const nl = text.indexOf("\n");
      if (nl >= 0) {
        process.stdin.off("data", onData);
        resolve(text.slice(0, nl));
      }
    };
    process.stdin.on("data", onData);
  });
}

switch (fixture.mode) {
  case "real": {
    const worker = fileURLToPath(new URL("../../../cli/test/fixtures/fake-worker.ts", import.meta.url));
    if (fixture.blockOnStop) {
      // Registered before the runner's own listener, so it runs first and the runner never reacts.
      process.stdin.once("end", () => {
        appendFileSync(join(dir, "blocked.log"), `${process.pid}
`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
        process.exit(9);
      });
    }
    process.exitCode = await main(["--supervised"], process.env, {
      ...(fixture.worker !== "actual" && { workerScript: worker, workerEnv: { LOREHUB_FAKE_WORKER: fixture.worker ?? "valid", ...(fixture.pids && { LOREHUB_FAKE_PIDS: join(dir, "pids.log") }), ...fixture.workerEnv } }),
      ...(fixture.heartbeatMs !== null && { heartbeatMs: fixture.heartbeatMs ?? 200 }),
      ...(fixture.events && { onEvent: event => process.stdout.write(`EVENT ${JSON.stringify(event)}
`) }),
    });
    process.stdin.destroy();
    break;
  }
  case "service": {
    const worker = fileURLToPath(new URL("../../../cli/test/fixtures/fake-worker.ts", import.meta.url));
    process.exitCode = await main([], process.env, { workerScript: worker, workerEnv: { LOREHUB_FAKE_WORKER: fixture.worker ?? "valid", ...(fixture.pids && { LOREHUB_FAKE_PIDS: join(dir, "pids.log") }) }, heartbeatMs: 200 });
    break;
  }
  case "inspect": {
    const line = await firstLine();
    writeFileSync(join(dir, "inspect.json"), JSON.stringify({ argv: process.argv, execArgv: process.execArgv, env: process.env, handshake: JSON.parse(line), pid: process.pid }));
    process.stdin.resume();
    process.stdin.once("end", () => process.exit(0));
    break;
  }
  case "exit":
    await firstLine();
    process.exit(fixture.code ?? 1);
    break;
  case "deaf":
    await firstLine();
    process.stdin.resume();
    setInterval(() => {}, 1000);
    break;
}
