/**
 * The engine process's work: one build in the exchange directory (docs/builds.md, "Engine
 * process"). What is the same for every engine is here: the directories, running a program,
 * reading its output, and the package. An adapter (godot.ts) holds what one engine needs.
 *
 *   <exchange>/source        the revision, put there by the builder
 *   <exchange>/work/output   what the engine produces: exactly this becomes the package
 *   <exchange>/work/home     the engine's home: settings, cache and temporary files, new for every build
 *   <exchange>/package.zip   the package, for the builder to take
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { ENGINES, parseRecipe, plainText, type Engine, type InstalledEngines } from "@lorehub/builds";
import { BuildError, type EngineAdapter, type EngineRun, type Installation, type OnLine } from "./adapter.ts";
import { PACKAGE, SOURCE, type BuildFrame, type EngineFrame } from "./frames.ts";
import { godot } from "./godot.ts";
import { writePackage } from "./package.ts";
import { environment, killTree, pathNames, POSIX } from "./processes.ts";
import { unity } from "./unity.ts";

/** Every engine's adapter. Each one only ever gets installations it made itself. */
const ADAPTERS: { readonly [E in Engine]: EngineAdapter<Installation> } = { godot, unity };

export type Installations = Map<Engine, Map<string, Installation>>;

export const installedVersions = (all: Installations): InstalledEngines => Object.fromEntries([...all].map(([engine, versions]) => [engine, [...versions.keys()]]));

/**
 * Reads the engines file, `{ "godot": { "4.8": { ... } } }`, with paths relative to it. A version
 * that can't be used is reported and left out: the others still build. `development` is the
 * builder's `sandbox: none`: without it, engines that can't be isolated yet are left out too.
 */
export async function loadInstallations(file: string, log: (line: string) => void, development = false): Promise<Installations> {
  const all: Installations = new Map();
  const json = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const path = (relative: string) => resolve(dirname(resolve(file)), relative);
  for (const [engine, versions] of Object.entries(json)) {
    if (!(ENGINES as readonly string[]).includes(engine)) {
      log(`engine: ${file} names an engine this version of LoreHub doesn't know: ${engine}`);
      continue;
    }
    if (ADAPTERS[engine as Engine].developmentOnly && !development) {
      log(`engine: ${engine} is not offered: it can't be isolated yet, so only a builder in development mode (sandbox "none") runs it`);
      continue;
    }
    for (const [version, entry] of Object.entries(versions ?? {})) {
      let found: Installation | string;
      try {
        parseRecipe({ engine, engineVersion: version, platform: "linux-x86_64" }); // the version is written as recipes write it
        found = await ADAPTERS[engine as Engine].install(version, entry, path);
      } catch (e) {
        found = (e as Error).message;
      }
      if (typeof found === "string") {
        log(`engine: ${engine} ${version} can't be used: ${found}`);
        continue;
      }
      if (!all.has(engine as Engine)) all.set(engine as Engine, new Map());
      all.get(engine as Engine)!.set(version, found);
      log(`engine: ${engine} ${version} is ready (${found.engineBuild})`);
    }
  }
  return all;
}

/** Longer lines are cut: a build's log is for reading. */
const MAX_LINE = 4000;

/** Sends a frame; resolves when the connection can take more. */
export type Send = (frame: EngineFrame) => Promise<void>;

export async function runBuild(request: BuildFrame, exchange: string, installations: Installations, send: Send, signal: AbortSignal): Promise<void> {
  const { recipe } = request;
  const source = join(exchange, SOURCE), output = join(exchange, "work", "output"), home = join(exchange, "work", "home");
  const installation = installations.get(recipe.engine)?.get(recipe.engineVersion);
  const named = pathNames([
    [source, "<project>"], [output, "<output>"], [home, "<home>"], [exchange, "<build>"], ...(installation ? ADAPTERS[recipe.engine].paths(installation) : []),
  ]);
  const shown = (line: string) => named(line).slice(0, MAX_LINE);
  const log = (line: string) => void send({ type: "log", text: `${shown(line)}\n` });
  const phase = (name: string) => void send({ type: "phase", phase: name });
  let engineBuild = "";
  try {
    if (!installation) throw new BuildError("engine_not_installed", `${recipe.engine} ${recipe.engineVersion} is not installed on this builder.`);
    engineBuild = installation.engineBuild;
    log(`Engine: ${recipe.engine} ${engineBuild}`);
    const project = recipe.projectDir === "" ? source : join(source, recipe.projectDir);
    if (!existsSync(project)) throw new BuildError("project_not_found", `This revision has no directory "${recipe.projectDir}".`);
    for (const dir of [output, join(home, "tmp"), ...(POSIX ? [] : WINDOWS_FOLDERS.map(f => join(home, f)))]) await mkdir(dir, { recursive: true });
    const adapter = ADAPTERS[recipe.engine], options = { cwd: project, env: environment(homeVariables(home)), signal };
    const runProgram: EngineRun["run"] = (program, args, onLine, own) =>
      run(program, args, { ...options, cwd: own?.cwd ?? options.cwd, env: { ...options.env, ...own?.env }, hides: adapter.hides, onLine, onOutput: lines => send({ type: "log", text: `${lines.map(shown).join("\n")}\n` }) });
    const { warnings } = await adapter.build({ source, project, output, home, recipe, phase, log, run: runProgram }, installation);
    phase("package");
    const { files, unpacked, bytes } = await writePackage(output, join(exchange, PACKAGE), request.maxPackageBytes);
    log(`Packaged ${files} file${files === 1 ? "" : "s"}: ${mib(unpacked)} MiB, ${mib(bytes)} MiB compressed.`);
    await send({ type: "done", ok: true, engineBuild, warnings });
  } catch (e) {
    if (signal.aborted) return;
    const error = e instanceof BuildError ? e : new BuildError((e as NodeJS.ErrnoException).code === "ENOSPC" ? "disk_full" : "internal_error", (e as Error).message);
    await send({ type: "done", ok: false, code: error.code, summary: named(error.detail).trim().slice(0, 8000), engineBuild });
  }
}

const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

/** Folders a Windows program may ask the system for; it gets an error for one that isn't there. */
const WINDOWS_FOLDERS = ["Desktop", "Documents", "Downloads", "Music", "Pictures", "Videos", "AppData/Roaming", "AppData/Local"];

/** A home and a temporary directory of the build's own: engines keep settings, caches and shared temporary files there. */
function homeVariables(home: string): Record<string, string> {
  const tmp = join(home, "tmp");
  return POSIX
    ? { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), TMPDIR: tmp }
    : { USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), TEMP: tmp, TMP: tmp };
}

interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  /** The adapter's: what it hides reaches neither `onLine`, whose lines can end in a summary, nor `onOutput`. */
  hides?: EngineAdapter<Installation>["hides"];
  onLine?: OnLine;
  /** Gets the lines as they come; the program waits while this takes. */
  onOutput(lines: string[]): Promise<void>;
}

/** Runs one program to its end and returns its exit code. A signal that ended it is an error. */
async function run(program: string, args: string[], options: RunOptions): Promise<number> {
  const { signal } = options;
  signal.throwIfAborted();
  const child = spawn(program, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: POSIX, windowsHide: true });
  const stop = () => { if (child.pid !== undefined) void killTree(child.pid); };
  signal.addEventListener("abort", stop, { once: true });
  const exit = new Promise<[number | null, NodeJS.Signals | null]>((done, failed) => {
    child.once("error", e => failed(new BuildError("engine_not_installed", `The engine could not be started: ${e.message}`)));
    child.once("exit", (code, by) => {
      if (POSIX) stop(); // what it left running is not part of the build
      // Something that left its process group may still hold the output open: don't wait for it.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 2000).unref();
      done([code, by]);
    });
  });
  try {
    const [[code, by]] = await Promise.all([exit, read(child.stdout, "stdout", options), read(child.stderr, "stderr", options)]);
    signal.throwIfAborted();
    if (by !== null) throw new BuildError("engine_failed", `The engine was stopped by ${by}${by === "SIGKILL" ? " (often: out of memory)" : ""}.`);
    return code!;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function read(stream: Readable, from: "stdout" | "stderr", options: RunOptions): Promise<void> {
  const decoder = new StringDecoder("utf8"), hidden = options.hides?.() ?? (() => false);
  let rest = "";
  const take = async (text: string, end: boolean) => {
    const lines = (rest + text).split("\n");
    rest = end ? "" : lines.pop()!;
    if (rest.length > MAX_LINE) lines.push(rest), rest = ""; // a line without an end is not kept in memory
    const plain = lines.map(l => plainText(l).trimEnd()).filter(l => l !== "" && !hidden(l));
    for (const line of plain) options.onLine?.(line, from);
    if (plain.length) await options.onOutput(plain);
  };
  try {
    for await (const chunk of stream) await take(decoder.write(chunk as Buffer), false);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw e;
  }
  await take(decoder.end(), true);
}
