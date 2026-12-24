/**
 * The complete file tree of one revision, written to an empty directory (docs/builds.md,
 * "Checkout"): what a game build starts from.
 *
 * It asks for a repository by its id and a revision by its full hash, never for a name or a
 * branch, so it can't end up with another repository's files or a newer revision's. There is no
 * clone: trees and content go through an in-memory store, Lore leaves nothing on disk (no
 * `.lore` directory, no credential), and the SDK checks fetched content against its hash.
 *
 * It is all or nothing. Something it can't write exactly as recorded (a link to another
 * repository, a name this system can't hold, two names that differ only in case on a system that
 * doesn't tell them apart) is an error that names the path. It is never left out.
 */
import { chmod, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { LoreCallError, LoreErrorCodes, LoreSession, type Address } from "./sdk.ts";

export interface CheckoutLimits { maxFiles: number; maxBytes: number }

export interface CheckoutRequest {
  /** `lore://host:port` or `lores://host:port`. */
  serverUrl: string;
  repositoryId: string;
  /** The full revision hash. */
  revision: string;
  /** An existing, empty directory. After an error it holds part of the files: remove it. */
  directory: string;
  limits: CheckoutLimits;
}

export interface CheckoutResult { files: number; bytes: number }

export type CheckoutErrorCode = "revision_not_found" | "too_large" | "unsupported_content" | "failed";

export class CheckoutError extends Error {
  readonly code: CheckoutErrorCode;
  constructor(code: CheckoutErrorCode, message: string) {
    super(message);
    this.name = "CheckoutError";
    this.code = code;
  }
}

/** The part of LoreSession a checkout uses; tests pass a fake. */
export type CheckoutSession = Pick<LoreSession, "memoryStoreOpen" | "storageClose" | "treeLoad" | "treeClose" | "treeInfo" | "treeResolve" | "treeEntries" | "getFiles">;

/** Files per download call. Their size does not matter: the SDK writes content to disk as it arrives. */
const BATCH_FILES = 1024;

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i;

/** Why `name` can't be a file name here, or null. Lore keeps any name a client recorded. */
export function badName(name: string, platform: NodeJS.Platform): string | null {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return "it is not a file name";
  if (Buffer.byteLength(name) > 255) return "its name is too long";
  if (platform !== "win32") return null;
  if (/[<>:"\\|?*\x01-\x1f]/.test(name) || /[. ]$/.test(name) || WINDOWS_DEVICE.test(name)) return "Windows does not allow its name";
  return null;
}

interface TreeFile { path: string; size: number; executable: boolean; address: Address }

async function walk(session: CheckoutSession, tree: number, limits: CheckoutLimits, platform: NodeJS.Platform): Promise<{ directories: string[]; files: TreeFile[]; bytes: number }> {
  const root = await session.treeResolve(tree, "");
  if (root === null) throw new CheckoutError("failed", "the revision has no root directory");
  const directories: string[] = [];
  const files: TreeFile[] = [];
  let bytes = 0;
  const queue: Array<[path: string, node: number]> = [["", root]];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const names = new Map<string, string>();
    for (const c of await session.treeEntries(tree, next[1])) {
      const path = next[0] === "" ? c.name : `${next[0]}/${c.name}`;
      const wrong = badName(c.name, platform);
      if (wrong) throw new CheckoutError("unsupported_content", `${JSON.stringify(path)} can't be checked out: ${wrong}`);
      const key = platform === "win32" || platform === "darwin" ? c.name.toLowerCase() : c.name;
      const other = names.get(key);
      if (other !== undefined) throw new CheckoutError("unsupported_content", `${JSON.stringify(path)} can't be checked out: this system doesn't tell it apart from ${JSON.stringify(other)}`);
      names.set(key, c.name);
      if (c.kind === 0) {
        directories.push(path);
        queue.push([path, c.nodeId]);
      } else if (c.kind === 1) {
        files.push({ path, size: c.size, executable: (c.mode & 1) === 1, address: c.address });
        bytes += c.size;
      } else {
        throw new CheckoutError("unsupported_content", `${JSON.stringify(path)} is a link to another repository, which a build can't check out`);
      }
      if (files.length + directories.length > limits.maxFiles) throw new CheckoutError("too_large", `the revision has more than ${limits.maxFiles} files and directories`);
      if (bytes > limits.maxBytes) throw new CheckoutError("too_large", `the revision's files are larger than ${Math.floor(limits.maxBytes / 1024 / 1024)} MiB`);
    }
  }
  return { directories, files, bytes };
}

/**
 * Checks out `request.revision`. `platform` and `session` are for tests. Every handle is closed
 * before it returns or throws.
 */
export async function checkoutRevision(
  request: CheckoutRequest,
  platform: NodeJS.Platform = process.platform,
  session: CheckoutSession = new LoreSession(request.directory, undefined, true),
): Promise<CheckoutResult> {
  const { directory, repositoryId, revision, limits } = request;
  if (!/^[0-9a-f]{32}$/.test(repositoryId) || !/^[0-9a-f]{64}$/.test(revision)) throw new CheckoutError("failed", "a checkout needs a repository id and a full revision hash");
  if ((await readdir(directory)).length > 0) throw new CheckoutError("failed", "the checkout directory is not empty");
  const store = await session.memoryStoreOpen(request.serverUrl).catch(failed("the Lore server could not be opened"));
  try {
    const tree = await session.treeLoad(store, repositoryId, revision).catch((e: unknown) => {
      if (e instanceof LoreCallError && (e.code === LoreErrorCodes.NOT_FOUND || e.code === LoreErrorCodes.REPOSITORY_NOT_FOUND)) throw new CheckoutError("revision_not_found", "the server has no such revision in this repository");
      return failed("the revision could not be read")(e);
    });
    try {
      const loaded = await session.treeInfo(tree).catch(failed("the revision could not be read"));
      if (loaded.revision !== revision) throw new CheckoutError("failed", `the server answered with revision ${loaded.revision}`);
      const { directories, files, bytes } = await walk(session, tree, limits, platform).catch(failed("the revision's file list could not be read"));
      for (const d of directories) await mkdir(join(directory, d));
      for (let i = 0; i < files.length; i += BATCH_FILES) {
        const batch = files.slice(i, i + BATCH_FILES);
        await session.getFiles(store, repositoryId, batch.map(f => ({ address: f.address, path: join(directory, f.path) }))).catch(failed("the revision's files could not be downloaded"));
        for (const f of batch) {
          const written = await stat(join(directory, f.path)).catch(() => null);
          if (written?.size !== f.size) throw new CheckoutError("failed", `${JSON.stringify(f.path)} was written with ${written?.size ?? 0} of ${f.size} bytes`);
          if (f.executable && platform !== "win32") await chmod(join(directory, f.path), 0o755);
        }
      }
      return { files: files.length, bytes };
    } finally {
      await session.treeClose(tree).catch(() => {}); // the store goes next, and this process soon after
    }
  } finally {
    await session.storageClose(store).catch(() => {});
  }
}

/** Turns a Lore error into a `failed` checkout with Lore's reason (never a token: LoreCallError has it redacted). */
const failed = (what: string) => (e: unknown): never => {
  if (e instanceof CheckoutError) throw e;
  throw new CheckoutError("failed", e instanceof LoreCallError ? `${what}: ${e.message}` : `${what}: ${(e as Error)?.message ?? String(e)}`);
};
