/**
 * What the builder and the engine process say to each other, one JSON object per line, over a
 * Unix socket, a Windows named pipe or a child's stdin and stdout (docs/builds.md, "Engine process").
 *
 * The engine process runs beside the project's own code, so the builder checks every frame it
 * gets from it and believes nothing but the shapes below.
 */
import { ENGINES, PHASE, type InstalledEngines, type Recipe } from "@lorehub/builds";

/** Builder to engine process, once: build what is in the exchange directory's `source`. Closing the connection cancels it. */
export interface BuildFrame { type: "build"; recipe: Recipe; maxPackageBytes: number }

/** Engine process to builder. `ready` comes first, `done` last. */
export type EngineFrame =
  | { type: "ready"; engines: InstalledEngines }
  | { type: "phase"; phase: string }
  | { type: "log"; text: string }
  | { type: "done"; ok: true; engineBuild: string; warnings: number }
  | { type: "done"; ok: false; code: string; summary: string; engineBuild: string };

export const MAX_FRAME_BYTES = 1024 * 1024;

/** The names used in the exchange directory: where the engine process listens, the checked-out revision, and the packaged game. */
export const SOCKET = "engine.sock";
export const SOURCE = "source";
export const PACKAGE = "package.zip";

/** The engine process's exit code when the engine has ended, but programs it had started may still run. */
export const LEFT_BEHIND = 3;
/** And when the engine itself could not be ended. */
export const ENGINE_RUNS = 4;

export const encode = (frame: BuildFrame | EngineFrame): string => `${JSON.stringify(frame)}\n`;

/** Splits a byte stream into parsed frames. A line that is too long or not JSON is an error. */
export class FrameReader {
  readonly #onFrame: (frame: unknown) => void;
  #rest: Buffer[] = [];
  #size = 0;

  constructor(onFrame: (frame: unknown) => void) {
    this.#onFrame = onFrame;
  }

  push(chunk: Buffer): void {
    let from = 0;
    for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, from)) {
      const line = Buffer.concat([...this.#rest, chunk.subarray(from, nl)]).toString("utf8");
      this.#rest = [];
      this.#size = 0;
      from = nl + 1;
      this.#onFrame(JSON.parse(line));
    }
    const rest = chunk.subarray(from);
    this.#size += rest.length;
    if (this.#size > MAX_FRAME_BYTES) throw new Error("a frame is too long");
    if (rest.length) this.#rest.push(Buffer.from(rest));
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** A frame from the engine process as the builder accepts it, or null. */
export function engineFrame(v: unknown): EngineFrame | null {
  if (!isObject(v)) return null;
  switch (v.type) {
    case "ready": {
      if (!isObject(v.engines)) return null;
      const engines: InstalledEngines = {};
      for (const engine of ENGINES) {
        const versions = v.engines[engine];
        if (versions === undefined) continue;
        if (!Array.isArray(versions) || versions.length > 64 || !versions.every(x => typeof x === "string" && /^[0-9A-Za-z.]{1,32}$/.test(x))) return null;
        engines[engine] = versions as string[];
      }
      return { type: "ready", engines };
    }
    case "phase":
      return typeof v.phase === "string" && PHASE.test(v.phase) ? { type: "phase", phase: v.phase } : null;
    case "log":
      return text(v.text, MAX_FRAME_BYTES) ? { type: "log", text: v.text } : null;
    case "done":
      if (!text(v.engineBuild, 200)) return null;
      if (v.ok === true) return Number.isSafeInteger(v.warnings) && (v.warnings as number) >= 0 ? { type: "done", ok: true, engineBuild: v.engineBuild, warnings: v.warnings as number } : null;
      return v.ok === false && text(v.code, 64) && text(v.summary, 8000) ? { type: "done", ok: false, code: v.code, summary: v.summary, engineBuild: v.engineBuild } : null;
    default:
      return null;
  }
}
