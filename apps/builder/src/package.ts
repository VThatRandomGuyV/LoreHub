/** The package: a ZIP of exactly what the engine put in its output directory. */
import { createWriteStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import { BuildError, isProgram } from "./adapter.ts";

/** Writes `target` from every file under `directory`. A Linux program is executable in it, also when it was made on Windows. */
export async function writePackage(directory: string, target: string, maxBytes: number): Promise<{ files: number; unpacked: number; bytes: number }> {
  const files: Array<{ path: string; mode: number }> = [];
  let unpacked = 0, bytes = 0;
  const queue = [""];
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    const entries = await readdir(join(directory, dir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) queue.push(path);
      else if (!entry.isFile()) throw new BuildError("output_missing", `The engine's output has something that is not a file: ${path}`);
      else {
        const { size, mode } = await stat(join(directory, path));
        files.push({ path, mode: 0o100000 | (mode & 0o111 || isProgram(join(directory, path), "linux-x86_64") ? 0o755 : 0o644) });
        unpacked += size;
      }
    }
  }
  if (files.length === 0) throw new BuildError("output_missing", "The engine's output directory is empty.");
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(new BuildError("output_too_large", `The package is larger than ${Math.floor(maxBytes / 1024 / 1024)} MiB.`));
      else done(null, chunk);
    },
  });
  const zip = new ZipFile();
  // yazl reports a file it can't read on the ZipFile, not on its stream.
  zip.on("error", (e: Error) => limit.destroy(e));
  for (const { path, mode } of files) zip.addFile(join(directory, path), path, { mode });
  zip.end();
  await pipeline(zip.outputStream, limit, createWriteStream(target, { flags: "wx", mode: 0o600 }));
  return { files: files.length, unpacked, bytes };
}
