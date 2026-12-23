/**
 * The builds directory (docs/builds.md, "Files"): logs and packages, beside the report store and
 * never inside it. The API is its only user.
 *
 *   logs/<build id>.log            grows while the build runs
 *   incoming/<build id>.part       a package being received; never offered for download
 *   packages/<build id>.zip        a finished package, moved here whole
 */
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, rmSync, statSync } from "node:fs";
import { open, rename, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { privateDirectory } from "../processing/processing.ts";

const KINDS = { logs: ".log", incoming: ".part", packages: ".zip" } as const;
export type FileKind = keyof typeof KINDS;

/** Free space the API never uses up with packages: the job store and the reports are often on the same disk. */
export const DISK_RESERVE_BYTES = 1024 * 1024 * 1024;

const noSpace = (e: unknown) => ["ENOSPC", "EDQUOT"].includes((e as NodeJS.ErrnoException).code ?? "");

export type Appended = { ok: true; size: number } | { ok: false; why: "offset"; size: number } | { ok: false; why: "disk_full" };

export class BuildFiles {
  readonly root: string;
  /** One operation at a time per file: a part sent again after a timeout waits for the first one. */
  readonly #tails = new Map<string, Promise<unknown>>();

  constructor(root: string) {
    this.root = root;
    privateDirectory(root, "builds directory");
    for (const kind of Object.keys(KINDS) as FileKind[]) privateDirectory(join(root, kind), `builds directory's ${kind}`);
  }

  path(kind: FileKind, id: string): string {
    if (!/^[1-9][0-9]{0,15}$/.test(id)) throw new Error("not a build id");
    return join(this.root, kind, `${id}${KINDS[kind]}`);
  }

  /** The size in bytes, or null when there is no such file. */
  size(kind: FileKind, id: string): number | null {
    return statSync(this.path(kind, id), { throwIfNoEntry: false })?.size ?? null;
  }

  /** The ids that have a file of this kind. Names this class doesn't make are left out, and left alone. */
  ids(kind: FileKind): string[] {
    const suffix = KINDS[kind];
    return readdirSync(join(this.root, kind)).filter(n => n.endsWith(suffix) && /^[1-9][0-9]{0,15}$/.test(n.slice(0, -suffix.length))).map(n => n.slice(0, -suffix.length));
  }

  remove(kind: FileKind, id: string): void {
    rmSync(this.path(kind, id), { force: true });
  }

  /** Adds `bytes` at `offset`, which must be the file's end. */
  append(kind: "logs" | "incoming", id: string, offset: number, bytes: Buffer): Promise<Appended> {
    const path = this.path(kind, id);
    return this.exclusive(id, async () => {
      const file = await open(path, "a", 0o600);
      try {
        const { size } = await file.stat();
        if (size !== offset) return { ok: false, why: "offset", size };
        if (kind === "incoming") {
          const disk = await statfs(this.root);
          if (disk.bavail * disk.bsize - bytes.length < DISK_RESERVE_BYTES) return { ok: false, why: "disk_full" };
        }
        try {
          await file.writeFile(bytes);
        } catch (e) {
          if (noSpace(e)) return { ok: false, why: "disk_full" };
          throw e;
        }
        return { ok: true, size: size + bytes.length };
      } finally {
        await file.close();
      }
    });
  }

  /** The received package's size and SHA-256, read from the disk; null when nothing was received. */
  async received(id: string): Promise<{ bytes: number; sha256: string } | null> {
    const path = this.path("incoming", id);
    const found = await stat(path).catch(() => null);
    if (!found) return null;
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk as Buffer);
      bytes += (chunk as Buffer).length;
    }
    return { bytes, sha256: hash.digest("hex") };
  }

  /** Moves the received package into place. It is on the disk, whole, before it gets its final name. */
  async publish(id: string): Promise<void> {
    const file = await open(this.path("incoming", id), "r+");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(this.path("incoming", id), this.path("packages", id));
    if (process.platform === "win32") return; // Windows has no directory sync
    const directory = await open(join(this.root, "packages"), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  /** Runs `body` after every earlier operation on this build's files. */
  async exclusive<T>(id: string, body: () => Promise<T>): Promise<T> {
    const before = this.#tails.get(id) ?? Promise.resolve();
    const run = before.then(body, body);
    const tail = run.catch(() => {});
    this.#tails.set(id, tail);
    try {
      return await run;
    } finally {
      if (this.#tails.get(id) === tail) this.#tails.delete(id);
    }
  }

  /** Resolves once every operation under way has ended. */
  async idle(): Promise<void> {
    while (this.#tails.size) await Promise.all(this.#tails.values());
  }
}
