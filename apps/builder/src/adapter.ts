/**
 * What an engine adapter gets and gives (docs/builds.md, "Engines"). The commands LoreHub runs
 * for an engine are written in its adapter: a configuration only chooses among them.
 */
import { closeSync, openSync, readSync } from "node:fs";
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

/** Sees each line of a program's output, already plain text; `from` keeps stdout and stderr apart. */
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
  /** Runs a program in the project's directory, with its output in the build's log, and returns its exit code. */
  run(program: string, args: string[], onLine?: OnLine): Promise<number>;
}

/** One installed version of an engine. */
export interface Installation {
  /** The version string the engine itself prints. */
  engineBuild: string;
}

export interface EngineAdapter<I extends Installation> {
  /** Checks one entry of the engines file. A string says why this version can't be used. */
  install(version: string, entry: unknown, path: (relative: string) => string): Promise<I | string>;
  /** Where it is installed, each path with the name a build's log and summary show instead of it. */
  paths(installation: I): ReadonlyArray<readonly [path: string, name: string]>;
  /** Builds the game into `run.output`. `warnings` counts engine errors that did not stop it. */
  build(run: EngineRun, installation: I): Promise<{ warnings: number }>;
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
