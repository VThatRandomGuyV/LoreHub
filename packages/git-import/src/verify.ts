/**
 * Checks an import against Git through a fresh instance, as any reader of the repository sees it:
 *
 * - the state: the mapping is a gapless prefix of the pinned chain (an import still under way is
 *   reported as incomplete, not as a problem);
 * - each checked revision: its parent is the previous record's revision; its metadata is exactly
 *   what the importer writes for the Git commit (message, times, names, parents, import id and
 *   index, recorded omissions); the mapping record's provenance matches Git; its tree matches the
 *   commit's files with the omissions recorded when it was imported (paths, sizes, executable bit,
 *   content hashes);
 * - the branch tip is the last mapped revision;
 * - with `content`, every distinct file's bytes, downloaded from Lore once each, against its Git
 *   blob id or LFS SHA-256 (from the pointer: the local LFS store is not needed).
 *
 * It takes the state's lock (it writes `verify/`), so it never runs beside an import.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GitObjects, openRepository } from "./git.ts";
import { gitBlobId, readCommit, TreeReader, type Commit } from "./history.ts";
import { chainProblems, freshInstance, ImportRefused, mappingProblems, mergedFor, metadata, metadataProblems, remoteTip } from "./importer.ts";
import { compareTree, walkTree, ZERO_HASH } from "./lore-tree.ts";
import { overlapProblems } from "./paths.ts";
import { ContentResolver, planCommit, type Content } from "./plan.ts";
import { ImportState, type MappingRecord, type PersonRecord } from "./state.ts";

export interface VerifyOptions {
  stateDir: string;
  repoPath: string;
  /** Download and check every distinct file content. */
  content?: boolean;
  /** Check only the newest `last` mapped revisions (the mapping's continuity is always checked). */
  last?: number;
  log?: (line: string) => void;
}

export interface VerifyResult {
  mapped: number;
  total: number;
  /** Every commit of the pinned chain is mapped. */
  complete: boolean;
  checked: number;
  contentsChecked: number;
  problems: string[];
  /** Not problems: an incomplete import, an unterminated record an import run will remove. */
  notes: string[];
}

const samePerson = (r: PersonRecord, s: Commit["author"]) =>
  r.name === s.name && r.email === s.email && r.seconds === s.seconds && r.offset === s.offset && (s.parsed ? r.raw === undefined : r.raw === s.raw);

/** Where a mapping record's own provenance differs from the Git commit it names. */
function recordProblems(r: MappingRecord, c: Commit): string[] {
  const p: string[] = [];
  if (r.gitTree !== c.tree) p.push(`the mapping records tree ${r.gitTree}, Git has ${c.tree}`);
  if (r.gitParents.join(" ") !== c.parents.join(" ")) p.push("the mapping records other Git parents");
  if (!samePerson(r.author, c.author)) p.push("the mapping records another author or author date");
  if (!samePerson(r.committer, c.committer)) p.push("the mapping records another committer or committer date");
  if (r.subject !== (c.message.split("\n", 1)[0] ?? "")) p.push("the mapping records another subject");
  return p;
}

export async function verifyImport(o: VerifyOptions): Promise<VerifyResult> {
  const log = o.log ?? (() => {});
  const repo = await openRepository(o.repoPath);
  const state = new ImportState(o.stateDir);
  const overlap = overlapProblems(state.dir, repo);
  if (overlap.length) throw new ImportRefused(overlap);
  const unlock = state.acquire(false);
  let objects: GitObjects | null = null;
  let session: Awaited<ReturnType<typeof freshInstance>> | null = null;
  let store: number | null = null;
  let madeVerifyDir = false;
  try {
    const manifest = state.manifest();
    const chain = state.chain();
    const mapping = state.mapping();
    const contents = state.contents();
    const problems: string[] = [];
    const notes: string[] = [];
    for (const [file, bytes] of Object.entries(state.tornTails())) notes.push(`${file} ends in an unterminated record (${bytes} bytes) from an interrupted run; the next import run removes it and recovers`);
    const complete = mapping.length === chain.length;
    if (!complete) notes.push(`incomplete: ${mapping.length} of ${chain.length} commits imported`);
    const result = (checked: number, contentsChecked: number): VerifyResult => ({ mapped: mapping.length, total: chain.length, complete, checked, contentsChecked, problems, notes });
    const continuity = mappingProblems(manifest, chain, mapping);
    if (continuity.length) {
      problems.push(...continuity);
      return result(0, 0);
    }

    const chainCheck = await chainProblems(repo, manifest, chain);
    if (chainCheck.length) {
      problems.push(...chainCheck);
      return result(0, 0);
    }

    objects = new GitObjects(repo.path, repo.gitDir);
    madeVerifyDir = true;
    session = await freshInstance(state, `${manifest.target.serverUrl}/${manifest.target.repository}`, "verify");
    store = await session.storageOpen(manifest.target.serverUrl);
    const info = await session.repository();
    if (info.id !== manifest.target.repositoryId) {
      problems.push(`the target is now another repository (${info.id})`);
      return result(0, 0);
    }
    const tip = await remoteTip(session, store, info.id, manifest.target.branchName);
    if (tip !== (mapping.at(-1)?.lore ?? null)) problems.push(`the server's ${manifest.target.branchName} is at ${tip ?? "no revision"}, the mapping's last revision is ${mapping.at(-1)?.lore ?? "none"}`);
    const trees = new TreeReader(objects, repo.objectFormat);
    const resolver = new ContentResolver(repo, objects);
    const policy = { unsupported: manifest.policy.omitUnsupported, missingLfs: manifest.policy.omitMissingLfs };
    const toCheck = new Map<string, { content: Content; hash: string; context: string }>();
    let checked = 0;
    const from = o.last ? Math.max(0, mapping.length - o.last) : 0;
    for (let i = from; i < mapping.length; i++) {
      const r = mapping[i]!;
      const where = `#${r.index} ${r.git.slice(0, 12)} → ${r.lore.slice(0, 12)}`;
      const add = (list: string[]) => { for (const p of list) problems.push(`${where}: ${p}`); };
      const rev = await session.revisionWithMetadata(r.lore);
      const parent = i === 0 ? ZERO_HASH : mapping[i - 1]!.lore;
      if (rev.parents[0] !== parent) add([`Lore parent ${rev.parents[0]}, expected the previous record's ${parent}`]);
      if (rev.parents[1] && rev.parents[1] !== ZERO_HASH) add([`has a second Lore parent ${rev.parents[1]}`]);
      const commit = await readCommit(objects, r.git);
      add(recordProblems(r, commit));
      const planned = await planCommit(commit, trees, resolver, policy, r.omitted);
      add(planned.problems);
      add(metadataProblems(rev.metadata, metadata(commit, manifest, r.index, planned, await mergedFor(manifest, repo, objects, trees, commit))));
      const tree = await session.treeLoad(store, info.id, r.lore);
      try {
        const maps = await walkTree(session, tree);
        add(compareTree(maps, planned, contents));
        if (o.content) {
          for (const [path, f] of planned.files) {
            const node = maps.files.get(path);
            if (node && f.content.size > 0 && !toCheck.has(f.content.key)) toCheck.set(f.content.key, { content: f.content, hash: node.hash, context: node.context });
          }
        }
      } finally {
        await session.treeClose(tree);
      }
      checked++;
      log(`checked ${where}`);
    }
    let contentsChecked = 0;
    if (o.content) {
      const dir = join(state.verifyPath, "content");
      mkdirSync(dir, { recursive: true });
      for (const { content, hash, context } of toCheck.values()) {
        const out = join(dir, hash);
        await session.writeContent(`${hash}-${context}`, out);
        const bytes = readFileSync(out);
        rmSync(out, { force: true });
        const ok = bytes.length === content.size && (content.kind === "blob"
          ? gitBlobId(bytes, repo.objectFormat) === content.oid
          : createHash("sha256").update(bytes).digest("hex") === content.oid);
        if (!ok) problems.push(`content ${content.key}: the bytes Lore returns do not match`);
        contentsChecked++;
      }
      log(`checked the bytes of ${contentsChecked} distinct content(s)`);
    }
    return result(checked, contentsChecked);
  } finally {
    if (session && store !== null) await session.storageClose(store).catch(() => {});
    await objects?.close().catch(() => {});
    if (madeVerifyDir) {
      try { state.removeOwnedDir(state.verifyPath); } catch { /* left for the next run to replace */ }
    }
    unlock();
  }
}
