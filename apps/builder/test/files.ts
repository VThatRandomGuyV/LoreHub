/** Directories and files that the engine adapters' tests make up. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProgramPlatform } from "../src/adapter.ts";

export type T = { after(fn: () => unknown): void };
export function tempDir(t: T): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-engine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
export function write(dir: string, files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}
/** The start of an x86-64 program, as far as the adapters look. */
export function program(platform: ProgramPlatform): Buffer {
  const b = Buffer.alloc(128);
  if (platform === "linux-x86_64") {
    b.write("\x7fELF\x02", "latin1");
    b.writeUInt16LE(0x3e, 18);
  } else {
    b.write("MZ", "latin1");
    b.writeUInt32LE(0x40, 0x3c);
    b.write("PE\0\0", 0x40, "latin1");
    b.writeUInt16LE(0x8664, 0x44);
  }
  return b;
}
