/**
 * The engine process (docs/builds.md, "Engine process"): runs one build for the builder, then
 * ends. It is the only part of LoreHub that runs a project's own code. It is meant to run in a
 * container of its own (compose.builds.yaml): no network, no credential, nothing but the engines
 * (read-only) and the exchange directory. The restarted container is a new one for the next build.
 *
 *   engine-main.ts --engines <engines.json> --exchange <directory> (--socket | --stdio)
 *
 * With `--socket` it listens in the exchange directory and accepts one connection; with `--stdio`
 * (the builder's `sandbox: none`) stdin and stdout are the connection. The builder ends it when it
 * is done with the build, and then the engine and this process end.
 */
import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { parseRecipe } from "@lorehub/builds";
import { installedVersions, loadInstallations, runBuild, type Installations } from "./engine.ts";
import { encode, ENGINE_RUNS, FrameReader, LEFT_BEHIND, SOCKET, type BuildFrame, type EngineFrame } from "./frames.ts";
import { killed, POSIX } from "./processes.ts";

const log = (line: string) => console.error(line);

/** Serves the one build of this process's life. */
function serve(input: Readable, output: Writable, exchange: string, installations: Installations): void {
  const stop = new AbortController();
  let started = false;
  const end = (reason: string) => {
    if (stop.signal.aborted) return;
    log(`engine: ${reason}`);
    stop.abort();
    // The abort has begun to end the engine; a killed process needs a moment to be gone.
    void killed().then(endings => {
      const left = endings.flatMap(e => e.left ?? []);
      for (const why of left) log(`engine: the build's programs were not all ended: ${why}`);
      setTimeout(() => process.exit(endings.some(e => e.running) ? ENGINE_RUNS : left.length ? LEFT_BEHIND : 0), 250);
    });
  };
  const send = (frame: EngineFrame) => new Promise<void>(resolve => {
    if (output.write(encode(frame))) resolve();
    else output.once("drain", resolve);
  });
  const frames = new FrameReader(frame => {
    const f = frame as BuildFrame;
    if (started || f?.type !== "build" || !Number.isSafeInteger(f.maxPackageBytes)) throw new Error("not a build request");
    started = true;
    log(`engine: building with ${f.recipe.engine} ${f.recipe.engineVersion} for ${f.recipe.platform}`);
    void runBuild({ type: "build", recipe: parseRecipe(f.recipe), maxPackageBytes: f.maxPackageBytes }, exchange, installations, send, stop.signal)
      .catch((e: unknown) => log(`engine: ${(e as Error).stack}`));
  });
  input.on("data", (chunk: Buffer) => {
    try {
      frames.push(chunk);
    } catch (e) {
      end(`the builder sent something else than a build: ${(e as Error).message}`);
    }
  });
  const gone = () => end(started ? "the builder has ended the build" : "the builder has gone");
  for (const event of ["end", "close", "error"]) input.on(event, gone);
  output.on("error", gone);
  void send({ type: "ready", engines: installedVersions(installations) });
}

async function main(): Promise<void> {
  const { values: { engines, exchange, socket: listens, stdio } } = parseArgs({ options: { engines: { type: "string" }, exchange: { type: "string" }, socket: { type: "boolean" }, stdio: { type: "boolean" } } });
  if (!engines || !exchange || !listens === !stdio) throw new Error("usage: engine-main.ts --engines <engines.json> --exchange <directory> (--socket | --stdio)");
  // A container's first process gets no signal that it doesn't ask for, not even the one that `docker stop` sends.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
  const installations = await loadInstallations(engines, log, stdio === true);
  if (installations.size === 0) log(`engine: no engine can be used; add one to ${engines} and start again`);
  if (stdio) return serve(process.stdin, process.stdout, exchange, installations);

  const socket = join(exchange, SOCKET);
  if (POSIX && lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) rmSync(socket);
  const server = createServer(connection => {
    server.close(); // one build, one builder
    serve(connection, connection, exchange, installations);
  });
  server.maxConnections = 1;
  server.on("error", e => {
    log(`engine: ${e.message}`);
    process.exit(2);
  });
  server.listen(socket, () => {
    if (POSIX) chmodSync(socket, 0o600);
    log(`engine: waiting for the builder on ${socket}`);
  });
}

main().catch((e: unknown) => {
  log(`engine: ${(e as Error).message}`);
  process.exit(2);
});
