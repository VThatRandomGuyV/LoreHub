/**
 * Checks an import against Git through a fresh instance, as any reader of the repository sees it:
 * each mapped revision's parent, its Git provenance metadata and its tree (paths, sizes, the
 * executable bit, content hashes); with `content`, every distinct file's bytes, downloaded from
 * Lore once each, against its Git blob id or LFS SHA-256.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GitObjects, openRepository } from "./git.ts";
import { gitBlobId, readCommit, TreeReader } from "./history.ts";
import { freshInstance, METADATA, remoteTip } from "./importer.ts";
import { compareTree, walkTree, ZERO_HASH } from "./lore-tree.ts";
import { ContentResolver, planCommit, type Content } from "./plan.ts";
import { ImportState } from "./state.ts";

export interface VerifyOptions {
  stateDir: string;
  repoPath: string;
  /** Download and check every distinct file content. */
  content?: boolean;
  /** Check only the newest `last` mapped revisions. */
  last?: number;
  log?: (line: string) => void;
}

export interface VerifyResult { mapped: number; total: number; checked: number; contentsChecked: number; problems: string[] }

export async function verifyImport(o: VerifyOptions): Promise<VerifyResult> {
  const log = o.log ?? (() => {});
  const state = new ImportState(o.stateDir);
  const manifest = state.manifest();
  const chain = state.chain();
  const mapping = state.mapping();
  const contents = state.contents();
  const repo = await openRepository(o.repoPath);
  const objects = new GitObjects(repo.path, repo.gitDir);
  const dir = join(state.dir, "verify");
  const session = await freshInstance(state, `${manifest.target.serverUrl}/${manifest.target.repository}`, join(dir, "lore"));
  const store = await session.storageOpen(manifest.target.serverUrl);
  const problems: string[] = [];
  const toCheck = new Map<string, { content: Content; hash: string; context: string }>();
  let checked = 0;
  try {
    const info = await session.repository();
    if (info.id !== manifest.target.repositoryId) {
      problems.push(`the target is now another repository (${info.id})`);
      return { mapped: mapping.length, total: chain.length, checked, contentsChecked: 0, problems };
    }
    const tip = await remoteTip(session, store, info.id, manifest.target.branchName);
    if (tip !== (mapping.at(-1)?.lore ?? null)) problems.push(`the server's ${manifest.target.branchName} is at ${tip}, the mapping's last revision is ${mapping.at(-1)?.lore ?? "none"}`);
    const trees = new TreeReader(objects, repo.objectFormat);
    const resolver = new ContentResolver(repo, objects);
    const policy = { unsupported: manifest.policy.omitUnsupported, missingLfs: manifest.policy.omitMissingLfs };
    const from = o.last ? Math.max(0, mapping.length - o.last) : 0;
    for (const r of mapping.slice(from)) {
      const where = `#${r.index} ${r.git.slice(0, 12)} → ${r.lore.slice(0, 12)}`;
      if (chain[r.index - 1] !== r.git) problems.push(`${where}: not the pinned chain's commit ${r.index}`);
      const rev = await session.revisionWithMetadata(r.lore);
      if (rev.parents[0] !== (r.loreParent ?? ZERO_HASH)) problems.push(`${where}: Lore parent ${rev.parents[0]}, expected ${r.loreParent ?? "none"}`);
      if (rev.metadata[METADATA.gitCommit] !== r.git) problems.push(`${where}: records Git commit ${String(rev.metadata[METADATA.gitCommit])}`);
      if (rev.metadata[METADATA.importId] !== manifest.importId) problems.push(`${where}: not made by this import`);
      const commit = await readCommit(objects, r.git);
      if (rev.metadata.message !== commit.message) problems.push(`${where}: message differs from Git's`);
      if (rev.metadata.timestamp !== (commit.author.parsed ? commit.author.seconds : commit.committer.seconds) * 1000) problems.push(`${where}: timestamp differs from the Git author time`);
      if (rev.metadata["created-by"] !== commit.author.name) problems.push(`${where}: created-by differs from the Git author`);
      const planned = await planCommit(commit, trees, resolver, policy);
      const tree = await session.treeLoad(store, info.id, r.lore);
      try {
        const maps = await walkTree(session, tree);
        for (const p of compareTree(maps, planned, contents)) problems.push(`${where}: ${p}`);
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
      mkdirSync(join(dir, "content"), { recursive: true });
      for (const { content, hash, context } of toCheck.values()) {
        const out = join(dir, "content", `${hash}`);
        await session.writeContent(`${hash}-${context}`, out);
        const bytes = readFileSync(out);
        rmSync(out, { force: true });
        const ok = content.kind === "blob"
          ? gitBlobId(bytes, repo.objectFormat) === content.oid
          : createHash("sha256").update(bytes).digest("hex") === content.oid;
        if (!ok) problems.push(`content ${content.key}: the bytes Lore returns do not match`);
        contentsChecked++;
      }
      log(`checked the bytes of ${contentsChecked} distinct content(s)`);
    }
    return { mapped: mapping.length, total: chain.length, checked, contentsChecked, problems };
  } finally {
    await session.storageClose(store).catch(() => {});
    await objects.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
