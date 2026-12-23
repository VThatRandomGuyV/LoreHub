/**
 * What one Git commit holds, as the importer needs it: the commit's own fields, and its tree
 * flattened to tracked paths. Pure parsing on top of GitObjects; nothing is written.
 */
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { join } from "node:path";
import { GitError, type GitObjects, type GitRepository } from "./git.ts";
import { loreName } from "./lore-tree.ts";

export interface Signature {
  name: string;
  email: string;
  /** Seconds since the epoch, as Git stores them. */
  seconds: number;
  /** The time zone offset as Git stores it, such as `+0100`. */
  offset: string;
  /** The line as Git stores it, kept when it does not parse. */
  raw: string;
  parsed: boolean;
}

export interface Commit {
  oid: string;
  tree: string;
  parents: string[];
  author: Signature;
  committer: Signature;
  /** The `encoding` header, if any. */
  encoding: string | null;
  /** The message, decoded (UTF-8 unless the commit declares another encoding). */
  message: string;
  /** True when the message bytes could not be decoded exactly; `messageRaw` keeps them. */
  messageLossy: boolean;
  messageRaw: Buffer;
  /** Header names other than tree, parent, author, committer and encoding (gpgsig, mergetag, …). */
  otherHeaders: string[];
}

const SIGNATURE = /^(.*) <([^<>]*)> (-?\d+) ([+-]\d{4})$/;

export function parseSignature(raw: string): Signature {
  const m = SIGNATURE.exec(raw);
  if (!m) return { name: raw, email: "", seconds: 0, offset: "+0000", raw, parsed: false };
  return { name: m[1]!, email: m[2]!, seconds: Number(m[3]), offset: m[4]!, raw, parsed: true };
}

function decode(bytes: Buffer, encoding: string | null): { text: string; lossy: boolean } {
  const label = (encoding ?? "utf-8").trim().toLowerCase();
  try {
    return { text: new TextDecoder(label, { fatal: true }).decode(bytes), lossy: false };
  } catch {
    return { text: new TextDecoder("utf-8").decode(bytes), lossy: true };
  }
}

/** Parses a raw commit object (`git cat-file commit`). */
export function parseCommit(oid: string, data: Buffer): Commit {
  const split = data.indexOf("\n\n");
  const headerText = (split < 0 ? data : data.subarray(0, split)).toString("utf8");
  const messageRaw = split < 0 ? Buffer.alloc(0) : Buffer.from(data.subarray(split + 2));
  let tree = "";
  const parents: string[] = [];
  let author: Signature | null = null;
  let committer: Signature | null = null;
  let encoding: string | null = null;
  const otherHeaders: string[] = [];
  for (const line of headerText.split("\n")) {
    if (line.startsWith(" ")) continue; // continuation of a multi-line header (gpgsig, mergetag)
    const sp = line.indexOf(" ");
    const key = sp < 0 ? line : line.slice(0, sp);
    const value = sp < 0 ? "" : line.slice(sp + 1);
    if (key === "tree") tree = value;
    else if (key === "parent") parents.push(value);
    else if (key === "author") author = parseSignature(value);
    else if (key === "committer") committer = parseSignature(value);
    else if (key === "encoding") encoding = value;
    else if (key) otherHeaders.push(key);
  }
  if (!tree) throw new GitError(`commit ${oid} has no tree`);
  const { text, lossy } = decode(messageRaw, encoding);
  return {
    oid, tree, parents,
    author: author ?? parseSignature(""), committer: committer ?? parseSignature(""),
    encoding, message: text, messageLossy: lossy, messageRaw, otherHeaders,
  };
}

export async function readCommit(objects: GitObjects, oid: string): Promise<Commit> {
  const o = await objects.read(oid);
  if (!o) throw new GitError(`the repository does not hold commit ${oid}`);
  if (o.type !== "commit") throw new GitError(`${oid} is a ${o.type}, not a commit`);
  return parseCommit(oid, o.data);
}

/** A tracked entry of a commit's tree. */
export type GitEntry =
  | { kind: "file"; mode: string; oid: string }
  | { kind: "symlink"; mode: string; oid: string }
  | { kind: "submodule"; mode: string; oid: string };

/** A commit's tracked paths (`/`-separated, relative to the root), and paths that are not valid UTF-8. */
export interface Snapshot {
  entries: Map<string, GitEntry>;
  undecodable: string[];
  /** Some directory holds two entries whose names Lore takes for the same (loreName). */
  sameNames: boolean;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Flattens trees to their tracked paths. Subtrees are cached by id, so a history whose commits
 * share most of their trees reads each tree once.
 */
export class TreeReader {
  #objects: GitObjects;
  #hashBytes: number;
  #cache = new Map<string, Array<[string, GitEntry]>>();
  #undecodable = new Map<string, string[]>();
  /** Tree objects holding, at any depth, two entries of one directory whose names Lore takes for the same. */
  #sameNames = new Set<string>();

  constructor(objects: GitObjects, objectFormat: "sha1" | "sha256") {
    this.#objects = objects;
    this.#hashBytes = objectFormat === "sha256" ? 32 : 20;
  }

  async snapshot(treeOid: string): Promise<Snapshot> {
    const flat = await this.#flatten(treeOid);
    return { entries: new Map(flat), undecodable: this.#undecodable.get(treeOid) ?? [], sameNames: this.#sameNames.has(treeOid) };
  }

  async #flatten(treeOid: string): Promise<Array<[string, GitEntry]>> {
    const cached = this.#cache.get(treeOid);
    if (cached) return cached;
    const o = await this.#objects.read(treeOid);
    if (!o) throw new GitError(`the repository does not hold tree ${treeOid}`);
    if (o.type !== "tree") throw new GitError(`${treeOid} is a ${o.type}, not a tree`);
    const out: Array<[string, GitEntry]> = [];
    const bad: string[] = [];
    const names = new Set<string>();
    const d = o.data;
    let i = 0;
    while (i < d.length) {
      const sp = d.indexOf(0x20, i);
      const nul = d.indexOf(0x00, sp);
      if (sp < 0 || nul < 0 || nul + 1 + this.#hashBytes > d.length) throw new GitError(`tree ${treeOid} is malformed`);
      const mode = d.subarray(i, sp).toString("ascii");
      const nameBytes = d.subarray(sp + 1, nul);
      const oid = d.subarray(nul + 1, nul + 1 + this.#hashBytes).toString("hex");
      i = nul + 1 + this.#hashBytes;
      let name: string;
      try {
        name = STRICT_UTF8.decode(nameBytes);
      } catch {
        bad.push(`(bytes ${nameBytes.toString("hex")})`);
        continue;
      }
      if (names.has(loreName(name))) this.#sameNames.add(treeOid);
      names.add(loreName(name));
      if (mode === "40000") {
        for (const [p, e] of await this.#flatten(oid)) out.push([`${name}/${p}`, e]);
        for (const p of this.#undecodable.get(oid) ?? []) bad.push(`${name}/${p}`);
        if (this.#sameNames.has(oid)) this.#sameNames.add(treeOid);
      } else if (mode === "160000") out.push([name, { kind: "submodule", mode, oid }]);
      else if (mode === "120000") out.push([name, { kind: "symlink", mode, oid }]);
      else if (mode === "100644" || mode === "100755" || mode === "100664") out.push([name, { kind: "file", mode, oid }]);
      else throw new GitError(`tree ${treeOid} has an entry with unknown mode ${mode}`);
    }
    this.#cache.set(treeOid, out);
    if (bad.length) this.#undecodable.set(treeOid, bad);
    return out;
  }
}

/** A Git LFS pointer's object id (sha256, hex) and size. */
export interface LfsPointer {
  oid: string;
  size: number;
  /** `ext-<n>-<name>` lines: the object is stored after other programs transformed it. Not supported. */
  extensions: string[];
}

/** The SHA-256 of zero bytes: the only valid oid of an empty LFS object. */
export const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Pointer files are small (the spec keeps them under 1024 bytes). */
export const MAX_POINTER_BYTES = 1024;

/**
 * Parses a Git LFS pointer file (https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md):
 * `version` first, then `oid sha256:<64 hex>` and `size <n>`, one `key value` per line, each
 * line ending in a newline. Returns null for anything else.
 */
export function parseLfsPointer(data: Buffer): LfsPointer | null {
  if (data.length === 0 || data.length > MAX_POINTER_BYTES) return null;
  const text = data.toString("utf8");
  if (!text.endsWith("\n")) return null;
  const lines = text.slice(0, -1).split("\n");
  if (!/^version https:\/\/(git-lfs\.github\.com\/spec\/v1|hawser\.github\.com\/spec\/v1)$/.test(lines[0] ?? "")) return null;
  let oid: string | null = null;
  let size: number | null = null;
  const extensions: string[] = [];
  for (const line of lines.slice(1)) {
    const m = /^([a-z0-9.-]+) (.*)$/.exec(line);
    if (!m) return null;
    if (m[1] === "oid") {
      const o = /^sha256:([0-9a-f]{64})$/.exec(m[2]!);
      if (!o) return null;
      oid = o[1]!;
    } else if (m[1] === "size") {
      if (!/^\d{1,15}$/.test(m[2]!)) return null;
      size = Number(m[2]);
    } else if (m[1]!.startsWith("ext-")) {
      extensions.push(m[1]!);
    }
  }
  return oid !== null && size !== null ? { oid, size, extensions } : null;
}

/** Where Git LFS keeps an object: `<lfsDir>/objects/ab/cd/abcd…`. */
export function lfsObjectPath(repo: GitRepository, oid: string): string {
  return join(repo.lfsDir, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
}

/** True when the local LFS store holds a file of the pointer's size (the content is hashed at import). */
export function lfsObjectPresent(repo: GitRepository, p: LfsPointer): boolean {
  if (p.size === 0) return p.oid === EMPTY_SHA256;
  try {
    const st = statSync(lfsObjectPath(repo, p.oid));
    return st.isFile() && st.size === p.size;
  } catch {
    return false;
  }
}

/** The SHA-256 of a local file, hex. */
export function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(path).on("error", rej).on("data", b => h.update(b)).on("end", () => res(h.digest("hex")));
  });
}

/** The Git blob id of `data` in the repository's object format. */
export function gitBlobId(data: Buffer, objectFormat: "sha1" | "sha256"): string {
  return createHash(objectFormat === "sha256" ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}
