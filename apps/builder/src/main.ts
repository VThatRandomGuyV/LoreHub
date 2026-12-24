/**
 * The LoreHub builder (docs/builds.md):
 *
 *   LOREHUB_BUILDER_CONFIG=builder.config.json npm run builder
 *   node --experimental-strip-types apps/builder/src/main.ts --config builder.config.json
 *
 * Its token and the Lore access token are read from files (0600), never from arguments or the
 * environment. Exit codes: BUILDER_EXIT (builder.ts). SIGINT, SIGTERM or SIGHUP (its terminal
 * closed) stops it.
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readLoreAccessTokenFile, redactSecret } from "@lorehub/lore-client/credentials";
import { RunnerClient } from "@lorehub/runner/client";
import { readTokenFile } from "@lorehub/runner/token";
import { WorkRoot, WorkRootRefusedError } from "@lorehub/runner/work-root";
import { Builder, BUILDER_EXIT, type BuilderOptions } from "./builder.ts";
import { isExchange, loadBuilderConfig, type BuilderConfig } from "./config.ts";

export async function main(argv = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env, options: BuilderOptions = {}): Promise<number> {
  const out = options.log ?? ((line: string) => console.error(line));
  let config: BuilderConfig, token: string, loreAccessToken: string | null;
  try {
    const { values } = parseArgs({ args: argv, options: { config: { type: "string" } } });
    const file = values.config ?? env.LOREHUB_BUILDER_CONFIG;
    if (!file) throw new Error("set LOREHUB_BUILDER_CONFIG or pass --config <file> (see apps/builder/builder.config.example.json)");
    config = loadBuilderConfig(file);
    token = readTokenFile(config.tokenFile);
    loreAccessToken = config.loreAccessTokenFile === null ? null : readLoreAccessTokenFile(config.loreAccessTokenFile);
  } catch (e) {
    out(`builder: ${(e as Error).message}`);
    return BUILDER_EXIT.usage;
  }
  const log = (line: string) => out(redactSecret(line, loreAccessToken));

  let work: WorkRoot;
  try {
    work = await WorkRoot.open(config.workRoot);
  } catch (e) {
    log(`builder: refused: ${(e as Error).message}`);
    return e instanceof WorkRootRefusedError ? BUILDER_EXIT.refused : BUILDER_EXIT.failed;
  }
  const release = () => work.release();
  process.once("exit", release);
  const unknown = work.unknown.filter(n => !isExchange(n));
  if (unknown.length) log(`builder: the work root holds entries that are not a builder's; they are left alone: ${unknown.join(", ")}`);
  if (config.sandbox.kind === "none") log("builder: WARNING: sandbox is \"none\": project code runs as this user, with its files and network. Only build projects you would run yourself.");

  const builder = new Builder(config, new RunnerClient(config.api, token), work, { ...options, log, loreAccessToken });
  const onSignal = (signal: string) => builder.stop(signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  try {
    log(`builder: started (API ${config.api}, work root ${config.workRoot}, ${config.servers.length} Lore server${config.servers.length === 1 ? "" : "s"})`);
    const { code, reason } = await builder.run();
    log(`builder: ${code === BUILDER_EXIT.stopped ? "stopped" : "exits"}: ${reason}`);
    return code;
  } catch (e) {
    log(`builder: failed: ${(e as Error).stack ?? String(e)}`);
    return BUILDER_EXIT.failed;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    release();
    process.off("exit", release);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // Every write to a closed terminal fails; unhandled, that ends the process before the lock is released.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  main().then(code => process.exit(code));
}
