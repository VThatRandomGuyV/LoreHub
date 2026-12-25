/**
 * What an engine adapter gets and gives (docs/builds.md, "Engines"). The commands LoreHub runs
 * for an engine are written in its adapter: a configuration only chooses among them.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import type { BuildFailure, Platform, Recipe } from "@lorehub/builds";

/** Why a build failed, for the person who pushed. `detail` is the engine's or adapter's own words. */
export class BuildError extends Error {
  readonly code: BuildFailure;
  readonly detail: string;
  constructor(code: BuildFailure, detail = "") {
    super(detail || code);
    this.name = "BuildError";
    this.code = code;
    this.detail = detail;
  }
}

/** Sees each line of a program's output that the log has, already plain text; `from` keeps stdout and stderr apart. */
export type OnLine = (line: string, from: "stdout" | "stderr") => void;

export interface EngineRun {
  /** The checked-out revision. */
  source: string;
  /** The engine project's directory in it. */
  project: string;
  /** An empty directory for the game: exactly what is in it becomes the package. */
  output: string;
  /** The home directory the engine gets, new for every build. */
  home: string;
  recipe: Recipe;
  phase(name: string): void;
  log(line: string): void;
  /**
   * Runs a program with its output in the build's log, and returns its exit code. It runs in the
   * project's directory and with the build's own home, but for what `own` says.
   */
  run(program: string, args: string[], onLine?: OnLine, own?: { cwd?: string; env?: Record<string, string> }): Promise<number>;
}

/** One installed version of an engine. */
export interface Installation {
  /** The version string the engine itself prints. */
  engineBuild: string;
}

export interface EngineAdapter<I extends Installation> {
  /**
   * LoreHub has no isolated setup for this engine yet: only a builder in development mode
   * (`sandbox: none`) may offer it, and the isolated engine process never does.
   */
  developmentOnly?: true;
  /** Checks one entry of the engines file. A string says why this version can't be used. */
  install(version: string, entry: unknown, path: (relative: string) => string): Promise<I | string>;
  /** Where it is installed, each path with the name a build's log and summary show instead of it. */
  paths(installation: I): ReadonlyArray<readonly [path: string, name: string]>;
  /**
   * For an engine whose own output says more about the operator than the repository's readers should
   * know: tells of each line, in order, whether to leave it out. Neither the build's log nor the
   * adapter's own `onLine` gets such a line, so no summary can repeat it. New for each output stream.
   */
  hides?(): (line: string) => boolean;
  /** Builds the game into `run.output`. `warnings` counts engine errors that did not stop it. */
  build(run: EngineRun, installation: I): Promise<{ warnings: number }>;
}

/** A project's own name for its game as a file name. */
export const gameName = (name: string | undefined): string =>
  (name ?? "").replace(/[<>:"/\\|?*\0-\x1f\x7f]+/g, "").slice(0, 100).replace(/^[. ]+|[. ]+$/g, "") || "game";

/** Where the revision has projects of the engine, by a file each one has, for whoever set the wrong directory. */
export function otherProjects(source: string, file: string): string {
  const found: string[] = [];
  let level = [""];
  for (let depth = 0; depth < 4 && level.length > 0 && level.length < 1000; depth++) {
    level = level.flatMap(dir => {
      if (existsSync(join(source, dir, file))) found.push(dir || "the repository root");
      return readdirSync(join(source, dir), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => (dir ? `${dir}/${e.name}` : e.name));
    });
  }
  return found.length ? ` This revision has one in: ${found.slice(0, 5).join(", ")}.` : "";
}

/** The first `length` bytes of a file; zeros where it is shorter. */
export function headOf(path: string, length: number): Buffer {
  const head = Buffer.alloc(length);
  const file = openSync(path, "r");
  try {
    readSync(file, head, 0, head.length, 0);
  } finally {
    closeSync(file);
  }
  return head;
}

/** The targets whose game is a program of its own. */
export type ProgramPlatform = Exclude<Platform, "web">;

/** Whether a file starts as an x86-64 program for the platform. */
export function isProgram(path: string, platform: ProgramPlatform): boolean {
  const head = headOf(path, 4096);
  if (platform === "linux-x86_64") return head.toString("latin1", 0, 4) === "\x7fELF" && head[4] === 2 && head.readUInt16LE(18) === 0x3e;
  const pe = head.readUInt32LE(0x3c);
  return head.toString("latin1", 0, 2) === "MZ" && pe <= head.length - 6 && head.toString("latin1", pe, pe + 4) === "PE\0\0" && head.readUInt16LE(pe + 4) === 0x8664;
}
