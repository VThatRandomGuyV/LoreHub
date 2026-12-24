/**
 * Imports the pinned first-parent chain of one Git branch into a fresh Lore repository, one Lore
 * revision per Git commit, oldest first, through Lore 0.15's revision-tree API (docs/git-import.md).
 *
 * Each commit: plan its tree → upload new contents → edit the loaded tree (rename, delete, modify,
 * add) → set the metadata (message, author time, author and committer names, Git provenance) →
 * commit → read the committed tree back and check it against Git → publish the branch
 * (fast-forward only) → append the mapping line. The importer never
 * forces a push and never writes to a repository that has revisions it did not make.
 *
 * Interruption: the mapping is appended only after the branch is published, so a run stopped at
 * any point leaves either nothing new on the server, or one published revision not yet in the
 * mapping. The next run recognizes that revision by this import's id and the Git SHA it records,
 * checks its tree against Git, and adopts it instead of committing the commit again.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { LoreCallError, LoreErrorCodes, LoreSession, parseRepositoryUrl, type MetadataValue } from "@lorehub/lore-client";
import { firstParentChain, GitError, GitObjects, openRepository, resolveBranch, type GitRepository } from "./git.ts";
import { gitBlobId, readCommit, sha256File, TreeReader, type Commit } from "./history.ts";
import { inventoryAt, type Inventory } from "./inventory.ts";
import { compareTree, foldersOf, loreName, walkTree, ZERO_CONTEXT, ZERO_HASH, type FileNode } from "./lore-tree.ts";
import { caseClashText, ContentResolver, planCommit, type Content, type OmitPolicy, type PlannedCommit } from "./plan.ts";
import { overlapProblems } from "./paths.ts";
import { ImportState, STATE_VERSION, type ContentRecord, type Manifest, type MappingRecord, type OmittedRecord } from "./state.ts";
import { MERGED_KEY, mergedMetadata, mergeRecord } from "./provenance.ts";

/** Metadata keys on every imported revision besides Lore's own `message`, `timestamp`, `created-by` and `committed-by`. */
export const METADATA = {
  gitCommit: "git.commit",
  gitParents: "git.parents",
  gitAuthorDate: "git.author-date",
  gitCommitterDate: "git.committer-date",
  gitMessageRaw: "git.message-raw-base64",
  gitMerged: MERGED_KEY,
  importId: "lorehub.import",
  importIndex: "lorehub.import-index",
  omitted: "lorehub.omitted",
} as const;

export class ImportRefused extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(reasons.join("; "));
    this.reasons = reasons;
  }
}

export interface ImportOptions {
  repoPath: string;
  branch: string;
  /** `lore://` or `lores://host:port/<repository>`: an existing, empty repository. */
  targetUrl: string;
  stateDir: string;
  policy: OmitPolicy;
  /** Import at most this many commits in this run. */
  limit?: number;
  /** Checked before each commit: true stops the run cleanly after the commit in hand. */
  shouldStop?: () => boolean;
  log?: (line: string) => void;
  /** Receives the inventory of a new import before anything is written. */
  onInventory?: (inv: Inventory) => void;
}

export interface ImportResult {
  total: number;
  imported: number;
  recovered: number;
  done: boolean;
  last: MappingRecord | null;
}

const MAX_BATCH_BYTES = 64 * 1024 * 1024;
const MAX_BATCH_ITEMS = 256;
const MAX_OMITTED_METADATA = 64 * 1024;

const newContext = () => randomBytes(16).toString("hex");
const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const depth = (path: string) => (path ? path.split("/").length : 0);

export async function runImport(o: ImportOptions): Promise<ImportResult> {
  const log = o.log ?? (() => {});
  // Nothing is written before the source is open, the target named and the paths checked.
  const repo = await openRepository(o.repoPath);
  const target = parseRepositoryUrl(o.targetUrl);
  const state = new ImportState(o.stateDir);
  const overlap = overlapProblems(state.dir, repo);
  if (overlap.length) throw new ImportRefused(overlap);
  const unlock = state.acquire(true);
  let session: LoreSession | null = null;
  let store: number | null = null;
  let tree: number | null = null;
  let objects: GitObjects | null = null;
  try {
    objects = new GitObjects(repo.path, repo.gitDir);
    const git = objects;
    for (const note of state.repair()) log(note);
    // ------------------------------------------------------------ the import's identity
    let manifest: Manifest;
    if (!state.exists()) {
      const head = await resolveBranch(repo, o.branch);
      log(`reading the history of ${o.branch} (${head.slice(0, 12)}) …`);
      const inv = await inventoryAt(repo, o.branch, head, o.policy);
      o.onInventory?.(inv);
      if (inv.blockers.length) throw new ImportRefused(inv.blockers);
      const chain = await firstParentChain(repo, head);
      session = await freshInstance(state, o.targetUrl);
      const info = await session.repository();
      store = await session.storageOpen(target.serverUrl);
      const tip = await remoteTip(session, store, info.id, info.defaultBranchName);
      if (tip !== null) throw new ImportRefused([`${o.targetUrl} already has revisions: G1 imports only into a new, empty repository`]);
      const branch = (await session.localBranches(store, info.id)).find(b => b.name.toLowerCase() === info.defaultBranchName.toLowerCase());
      if (!branch) throw new ImportRefused([`${o.targetUrl} has no branch ${info.defaultBranchName}`]);
      manifest = {
        version: STATE_VERSION, importId: randomBytes(16).toString("hex"), createdAt: new Date().toISOString(),
        source: { path: repo.path, branch: o.branch, head, objectFormat: repo.objectFormat, commits: chain.length },
        target: { serverUrl: target.serverUrl, repository: target.name, repositoryId: info.id, branchId: branch.id, branchName: branch.name },
        policy: { omitUnsupported: o.policy.unsupported, omitMissingLfs: o.policy.missingLfs },
        provenance: 1,
      };
      state.create(manifest, chain);
      log(`new import ${manifest.importId}: ${chain.length} commit(s) → ${o.targetUrl} (${info.id})`);
    } else {
      manifest = state.manifest();
      const mismatch: string[] = [];
      if (manifest.source.branch !== o.branch) mismatch.push(`the import is of branch ${manifest.source.branch}, not ${o.branch}`);
      if (manifest.target.serverUrl !== target.serverUrl || manifest.target.repository !== target.name) mismatch.push(`the import targets lore ${manifest.target.serverUrl}/${manifest.target.repository}`);
      if (manifest.policy.omitUnsupported !== o.policy.unsupported || manifest.policy.omitMissingLfs !== o.policy.missingLfs) mismatch.push("the omission options differ from the ones the import started with");
      if (manifest.source.objectFormat !== repo.objectFormat) mismatch.push(`the repository's object format is ${repo.objectFormat}, the import's ${manifest.source.objectFormat}`);
      if (mismatch.length) throw new ImportRefused(mismatch);
      if (!(await git.info(manifest.source.head))) throw new ImportRefused([`the repository no longer holds the pinned head ${manifest.source.head}`]);
      const now = await resolveBranch(repo, o.branch).catch(() => null);
      if (now !== manifest.source.head) log(`note: ${o.branch} now points at ${now?.slice(0, 12) ?? "nothing"}; the import continues with the pinned head ${manifest.source.head.slice(0, 12)}`);
    }
    const chain = state.chain();
    const mapping = state.mapping();
    const contents = state.contents();
    const continuity = [...mappingProblems(manifest, chain, mapping), ...await chainProblems(repo, manifest, chain)];
    if (continuity.length) throw new ImportRefused(continuity);

    // ------------------------------------------------------------ the target, as the server has it
    if (!session) session = await freshInstance(state, o.targetUrl);
    const info = await session.repository();
    if (info.id !== manifest.target.repositoryId) throw new ImportRefused([`${o.targetUrl} is now another repository (id ${info.id}, the import's is ${manifest.target.repositoryId})`]);
    store ??= await session.storageOpen(target.serverUrl);
    const repositoryId = manifest.target.repositoryId;
    const trees = new TreeReader(git, repo.objectFormat);
    const resolver = new ContentResolver(repo, git);
    /** A commit to import now: LFS availability decides, under the policy. */
    const plan = async (index: number): Promise<PlannedCommit> => {
      const planned = await planCommit(await readCommit(git, chain[index]!), trees, resolver, o.policy);
      // Refused before a new import starts (inventory.ts); an import from before that check stops here.
      if (planned.caseClashes.length) throw new ImportRefused(planned.caseClashes.slice(0, 5).map(paths => `Git commit ${planned.commit.oid} has ${caseClashText(paths)}`));
      return planned;
    };
    /** A commit already imported: planned with the omissions recorded when it was. */
    const replan = async (index: number, omitted: OmittedRecord[]): Promise<PlannedCommit> => {
      const planned = await planCommit(await readCommit(git, chain[index]!), trees, resolver, o.policy, omitted);
      if (planned.problems.length) throw new ImportRefused([`commit ${chain[index]} and its recorded omissions disagree: ${planned.problems.slice(0, 5).join("; ")}`]);
      return planned;
    };
    /** The merge provenance a revision records, when this import records it. */
    const merged = (commit: Commit) => mergedFor(manifest, repo, git, trees, commit);

    let tip = await remoteTip(session, store, repositoryId, manifest.target.branchName);
    let expected = mapping.at(-1)?.lore ?? null;
    let recovered = 0;
    if (tip !== expected) {
      // An interrupted run may have published revisions it did not record. Adopt them only if
      // they are this import's own, in order, on top of the last recorded one, with the metadata
      // and the tree the commit gives.
      const adopted = await adoptable(session, manifest, chain, mapping, tip);
      if (!adopted) {
        throw new ImportRefused([`the server's ${manifest.target.branchName} is at ${tip ?? "no revision"}, the import's last revision is ${expected ?? "none"}: the repository changed outside this import`]);
      }
      for (const a of adopted) {
        const planned = await replan(mapping.length, a.omitted);
        const where = `revision ${a.revision} (published by an interrupted run)`;
        const metaProblems = metadataProblems(a.metadata, metadata(planned.commit, manifest, mapping.length + 1, planned, await merged(planned.commit)));
        if (metaProblems.length) throw new ImportRefused([`${where} has other metadata than Git commit ${planned.commit.oid} gives: ${metaProblems.slice(0, 5).join("; ")}`]);
        const t = await session.treeLoad(store, repositoryId, a.revision);
        try {
          const problems = compareTree(await walkTree(session, t), planned, contents);
          if (problems.length) throw new ImportRefused([`${where} does not match Git commit ${planned.commit.oid}: ${problems.slice(0, 5).join("; ")}`]);
        } finally {
          await session.treeClose(t);
        }
        const record = mappingRecord(mapping.length + 1, planned, a.revision, expected, true);
        state.appendMapping(record);
        mapping.push(record);
        expected = a.revision;
        recovered++;
        log(`[${record.index}/${chain.length}] ${record.git.slice(0, 12)} → ${a.revision.slice(0, 12)} (published by an interrupted run; checked and adopted)`);
      }
    }

    // ------------------------------------------------------------ the tree to build on
    tree = await session.treeLoad(store, repositoryId, expected ?? ZERO_HASH);
    let maps = await walkTree(session, tree);
    // What each Lore file holds, as content keys: known for files of the last imported commit.
    const keys = new Map<string, string>();
    if (expected !== null) {
      const last = await replan(mapping.length - 1, mapping.at(-1)!.omitted);
      const problems = compareTree(maps, last, contents);
      if (problems.length) throw new ImportRefused([`the last imported revision ${expected} does not match Git commit ${chain[mapping.length - 1]}: ${problems.slice(0, 5).join("; ")}`]);
      for (const [p, f] of last.files) keys.set(p, f.content.key);
    }

    // ------------------------------------------------------------ the commits
    const end = Math.min(chain.length, mapping.length + (o.limit ?? Infinity));
    let imported = 0;
    for (let i = mapping.length; i < end; i++) {
      if (o.shouldStop?.()) { log("stopping: interrupted"); break; }
      const planned = await plan(i);
      await applyCommit(session, store, tree, repositoryId, repo, git, planned, maps, keys, contents, state);
      const meta = metadata(planned.commit, manifest, i + 1, planned, await merged(planned.commit));
      if (i === 0) meta.branch = { context: manifest.target.branchId };
      await session.treeMetadataSet(tree, meta);
      const revision = await session.treeCommit(tree);
      // The publication boundary: the revision is uploaded, but the branch does not name it until
      // the push. Check the committed tree as Lore holds it first; on a mismatch nothing is published.
      maps = await walkTree(session, tree);
      const problems = compareTree(maps, planned, contents);
      if (problems.length) throw new ImportRefused([`the revision built for Git commit ${planned.commit.oid} does not match it, so it was not published: ${problems.slice(0, 5).join("; ")}`]);
      let published: string;
      try {
        published = await session.branchPush(store, repositoryId, manifest.target.branchId);
      } catch (e) {
        if (e instanceof LoreCallError && e.code === 41) throw new ImportRefused([`the server's ${manifest.target.branchName} moved during the import; nothing was overwritten`]);
        throw e;
      }
      if (published !== revision) throw new ImportRefused([`the push published ${published}, not the new revision ${revision}`]);
      const record = mappingRecord(i + 1, planned, revision, expected, false);
      state.appendMapping(record);
      mapping.push(record);
      expected = revision;
      imported++;
      const omitted = planned.omitted.length ? `, ${planned.omitted.length} omitted` : "";
      log(`[${i + 1}/${chain.length}] ${planned.commit.oid.slice(0, 12)} → ${revision.slice(0, 12)} ${record.subject.slice(0, 60)}${omitted}`);
    }

    // A cheap end check: the branch tip is the last recorded revision.
    tip = await remoteTip(session, store, repositoryId, manifest.target.branchName);
    if (tip !== expected) throw new ImportRefused([`after the run the server's ${manifest.target.branchName} is at ${tip}, not ${expected}`]);
    return { total: chain.length, imported, recovered, done: mapping.length === chain.length, last: mapping.at(-1) ?? null };
  } finally {
    if (session && tree !== null) await session.treeClose(tree).catch(() => {});
    if (session && store !== null) await session.storageClose(store).catch(() => {});
    await objects?.close().catch(() => {});
    // A new import that stopped before its state was written leaves the directory empty again.
    if (!state.exists()) {
      try { state.removeOwnedDir(state.lorePath); } catch { /* the error in flight says what went wrong */ }
    }
    unlock();
  }
}

/** A new bare instance of the target in one of the state's own directories (any earlier one is discarded). */
export async function freshInstance(state: ImportState, url: string, which: "lore" | "verify" = "lore"): Promise<LoreSession> {
  const root = which === "lore" ? state.lorePath : state.verifyPath;
  state.resetOwnedDir(root);
  const dir = which === "lore" ? root : join(root, "lore");
  mkdirSync(dir, { recursive: true });
  return LoreSession.clone(url, dir, true, { ownStore: true });
}

/** The server's latest revision of the branch, or null when the branch has none. */
export async function remoteTip(session: LoreSession, store: number, repositoryId: string, branchName: string): Promise<string | null> {
  try {
    const b = await session.resolveRemoteBranch(store, repositoryId, branchName);
    return b.latest && b.latest !== ZERO_HASH ? b.latest : null;
  } catch (e) {
    if (e instanceof LoreCallError && e.code === LoreErrorCodes.BRANCH_NOT_FOUND) return null;
    throw e;
  }
}

/**
 * The mapping must be a gapless prefix of the pinned chain: record n names the chain's commit n,
 * is built on record n-1's revision, and no Lore revision appears twice.
 */
export function mappingProblems(manifest: Manifest, chain: string[], mapping: MappingRecord[]): string[] {
  const problems: string[] = [];
  if (chain.length !== manifest.source.commits) problems.push(`commits.txt holds ${chain.length} commit(s), import.json says ${manifest.source.commits}`);
  if (chain.at(-1) !== manifest.source.head) problems.push(`commits.txt does not end at the pinned head ${manifest.source.head}`);
  if (mapping.length > chain.length) problems.push(`mapping.jsonl has ${mapping.length} records for ${chain.length} commits`);
  const seen = new Set<string>();
  mapping.forEach((r, i) => {
    const line = `mapping.jsonl record ${i + 1}`;
    if (r.index !== i + 1) problems.push(`${line} has index ${r.index}: a record is missing, repeated or out of order`);
    else if (r.git !== chain[i]) problems.push(`${line} names Git commit ${r.git}, the pinned chain has ${chain[i]}`);
    if (r.loreParent !== (i === 0 ? null : mapping[i - 1]!.lore)) problems.push(`${line} is not built on the record before it`);
    if (seen.has(r.lore)) problems.push(`${line} repeats Lore revision ${r.lore}`);
    seen.add(r.lore);
    if (!Array.isArray(r.omitted)) problems.push(`${line} has no omission list`);
  });
  return problems.slice(0, 20);
}

/**
 * commits.txt must be exactly the first-parent chain of the pinned head as the repository gives
 * it now (not of the branch's current head): every entry, in order. A shallow repository cannot
 * give the whole chain and is refused.
 */
export async function chainProblems(repo: GitRepository, manifest: Manifest, chain: string[]): Promise<string[]> {
  if (repo.shallow) return ["the repository is a shallow clone: the pinned history cannot be read whole"];
  let actual: string[];
  try {
    actual = await firstParentChain(repo, manifest.source.head);
  } catch (e) {
    return [`the first-parent history of the pinned head ${manifest.source.head} cannot be read: ${(e as Error).message}`];
  }
  if (actual.length !== chain.length) return [`commits.txt holds ${chain.length} commit(s), the pinned head's first-parent history has ${actual.length}`];
  const i = actual.findIndex((c, k) => c !== chain[k]);
  return i < 0 ? [] : [`commits.txt entry ${i + 1} is ${chain[i]}, the pinned head's first-parent history has ${actual[i]}`];
}

/** Lore metadata that differs from what the importer writes for the commit (`branch` aside). */
export function metadataProblems(actual: Record<string, MetadataValue>, expected: ReturnType<typeof metadata>): string[] {
  const problems: string[] = [];
  for (const [k, v] of Object.entries(expected)) {
    if (k === "branch") continue;
    if (actual[k] !== v) problems.push(`${k} is ${actual[k] === undefined ? "missing" : JSON.stringify(String(actual[k]).slice(0, 80))}, expected ${JSON.stringify(String(v).slice(0, 80))}`);
  }
  for (const k of [METADATA.omitted, METADATA.gitMessageRaw, METADATA.gitMerged]) if (!(k in expected) && actual[k] !== undefined) problems.push(`${k} is set, expected none`);
  return problems;
}

/**
 * The `git.merged` value for a commit: its merge record (provenance.ts) for a merge in an import
 * that records them (manifest `provenance: 1`), else null. Imports started before LoreHub recorded
 * merges never write it, so their revisions stay exactly as they were made.
 */
export async function mergedFor(manifest: Manifest, repo: GitRepository, objects: GitObjects, trees: TreeReader, commit: Commit): Promise<string | null> {
  if (manifest.provenance !== 1 || commit.parents.length < 2) return null;
  return mergedMetadata(await mergeRecord(repo, objects, trees, commit));
}

interface Adoptable { revision: string; metadata: Record<string, MetadataValue>; omitted: OmittedRecord[] }

/** The omissions a revision records in its metadata, or null when they cannot be read back whole. */
function omittedFromMetadata(v: MetadataValue | undefined): OmittedRecord[] | null {
  if (v === undefined) return [];
  try {
    const parsed = JSON.parse(String(v)) as unknown;
    if (!Array.isArray(parsed)) return null; // the truncated form
    return parsed.map(e => {
      if (!Array.isArray(e) || typeof e[0] !== "string" || typeof e[1] !== "string") throw new Error("bad entry");
      return { path: e[0], reason: e[1] };
    });
  } catch {
    return null;
  }
}

/**
 * The revisions between the last recorded one and the server's tip, oldest first, when every
 * one of them is this import's next commit in order; null otherwise.
 */
async function adoptable(session: LoreSession, manifest: Manifest, chain: string[], mapping: MappingRecord[], tip: string | null): Promise<Adoptable[] | null> {
  if (tip === null) return null;
  const expected = mapping.at(-1)?.lore ?? null;
  const history = await session.history(tip, 16);
  const out: string[] = [];
  for (const r of history) {
    if (r.revision === expected) break;
    out.unshift(r.revision);
    if (out.length > 8) return null;
  }
  const lastSeen = history.find(r => r.revision === expected) ?? null;
  if (expected !== null && !lastSeen) return null;
  let parent = expected ?? ZERO_HASH;
  const result: Adoptable[] = [];
  for (let k = 0; k < out.length; k++) {
    const r = history.find(h => h.revision === out[k])!;
    if (r.metadata[METADATA.importId] !== manifest.importId || r.metadata[METADATA.gitCommit] !== chain[mapping.length + k] || r.parents[0] !== parent) return null;
    const omitted = omittedFromMetadata(r.metadata[METADATA.omitted]);
    if (!omitted) return null;
    result.push({ revision: r.revision, metadata: r.metadata, omitted });
    parent = r.revision;
  }
  return result.length ? result : null;
}

function person(s: Commit["author"]): MappingRecord["author"] {
  return { name: s.name, email: s.email, seconds: s.seconds, offset: s.offset, ...(!s.parsed && { raw: s.raw }) };
}

function mappingRecord(index: number, planned: PlannedCommit, lore: string, loreParent: string | null, recovered: boolean): MappingRecord {
  const c = planned.commit;
  return {
    index, git: c.oid, lore, loreParent, gitParents: c.parents, gitTree: c.tree,
    author: person(c.author), committer: person(c.committer),
    subject: c.message.split("\n", 1)[0] ?? "",
    omitted: planned.omitted.map(u => ({ path: u.path, reason: u.reason, ...(u.detail && { detail: u.detail }) })),
    ...(recovered && { recovered: true }),
    importedAt: new Date().toISOString(),
  };
}

/**
 * The revision's metadata. Lore shows `message` and `timestamp` (the Git author time, as `git
 * log` shows it). Names, not email addresses, go to Lore; the addresses stay in the local mapping.
 */
export function metadata(c: Commit, manifest: Manifest, index: number, planned: PlannedCommit, merged: string | null = null): Record<string, string | number | { context: string }> {
  const m: Record<string, string | number | { context: string }> = {
    message: c.message,
    timestamp: (c.author.parsed ? c.author.seconds : c.committer.seconds) * 1000,
    "created-by": c.author.name,
    "committed-by": c.committer.name,
    [METADATA.gitCommit]: c.oid,
    [METADATA.gitParents]: c.parents.join(" "),
    [METADATA.gitAuthorDate]: c.author.parsed ? `${c.author.seconds} ${c.author.offset}` : c.author.raw,
    [METADATA.gitCommitterDate]: c.committer.parsed ? `${c.committer.seconds} ${c.committer.offset}` : c.committer.raw,
    [METADATA.importId]: manifest.importId,
    [METADATA.importIndex]: index,
  };
  if (c.messageLossy) m[METADATA.gitMessageRaw] = c.messageRaw.toString("base64");
  if (merged !== null) m[METADATA.gitMerged] = merged;
  if (planned.omitted.length) {
    let json = JSON.stringify(planned.omitted.map(u => [u.path, u.reason]));
    if (json.length > MAX_OMITTED_METADATA) json = JSON.stringify({ count: planned.omitted.length, truncated: true, first: planned.omitted.slice(0, 200).map(u => [u.path, u.reason]) });
    m[METADATA.omitted] = json;
  }
  return m;
}

/**
 * Renames, in place, every file and directory whose path the commit spells with other letter case,
 * and gives them their new paths in `maps` and `keys`. Lore compares names without their case: a
 * node deleted and added again under the other spelling in one revision comes back under the first
 * one. In place, a file also keeps its file id, and a large folder needs no upload.
 */
async function renameCase(
  session: LoreSession, tree: number, next: ReadonlyMap<string, unknown>, needed: ReadonlySet<string>,
  maps: { dirs: Map<string, number>; files: Map<string, FileNode> }, keys: Map<string, string>,
): Promise<void> {
  type Respelled = Array<[was: string, now: string]>;
  /** The paths of the tree that the commit has under another spelling (one: a commit with two is refused, plan.ts). */
  const respelled = (tree: ReadonlyMap<string, unknown>, commit: ReadonlyMap<string, unknown> | ReadonlySet<string>): Respelled => {
    const spelling = new Map([...commit.keys()].filter(p => !tree.has(p)).map(p => [loreName(p), p]));
    return [...tree.keys()].filter(p => !commit.has(p) && spelling.has(loreName(p))).map(p => [p, spelling.get(loreName(p))!]);
  };
  const dirs = respelled(maps.dirs, needed), files = respelled(maps.files, next);
  // Where only a folder's name differs, that folder's node is the one to rename.
  const renames = (paths: Respelled, node: (path: string) => number) => paths.filter(([was, now]) => baseOf(was) !== baseOf(now))
    .map(([was, now]) => ({ nodeId: node(was), parent: maps.dirs.get(parentOf(was))!, name: baseOf(now) }));
  const entries = [...renames(dirs, d => maps.dirs.get(d)!), ...renames(files, p => maps.files.get(p)!.nodeId)];
  for (let k = 0; k < entries.length; k += MAX_BATCH_ITEMS) await session.treeMove(tree, entries.slice(k, k + MAX_BATCH_ITEMS));
  const rekey = <T>(map: Map<string, T>, paths: Respelled) => {
    for (const [was, now] of paths) { map.set(now, map.get(was)!); map.delete(was); }
  };
  rekey(maps.dirs, dirs);
  rekey(maps.files, files);
  rekey(keys, files);
}

/**
 * Edits the loaded tree from the files it holds (`maps`, `keys`) to the planned commit's:
 * renames what changed only in letter case, deletes files and directories left empty, rewrites
 * changed files, adds new directories and files. Uploads every content the edits need first.
 * Updates `maps` and `keys`. Exported for tests.
 */
export async function applyCommit(
  session: LoreSession, store: number, tree: number, repositoryId: string, repo: GitRepository, objects: GitObjects,
  planned: PlannedCommit, maps: { dirs: Map<string, number>; files: Map<string, FileNode> }, keys: Map<string, string>,
  contents: Map<string, ContentRecord>, state: ImportState,
): Promise<void> {
  const next = planned.files;
  const needed = foldersOf(next.keys());

  // 0. Rename what the commit only spells differently.
  await renameCase(session, tree, next, needed, maps, keys);
  const deletedFiles = [...maps.files.keys()].filter(p => !next.has(p));
  const changed = [...next].filter(([p, f]) => maps.files.has(p) && (keys.get(p) !== f.content.key || Boolean(maps.files.get(p)!.mode & 1) !== Boolean(f.mode & 1)));
  const added = [...next].filter(([p]) => !maps.files.has(p));
  const deletedDirs = new Set([...maps.dirs.keys()].filter(d => !needed.has(d)));
  const underDeleted = (p: string) => { for (let d = parentOf(p); d; d = parentOf(d)) if (deletedDirs.has(d)) return true; return false; };

  // 1. Delete: topmost nodes only (a deleted directory takes its subtree).
  const deleteNodes = [
    ...[...deletedDirs].filter(d => !underDeleted(d)).map(d => maps.dirs.get(d)!),
    ...deletedFiles.filter(p => !underDeleted(p)).map(p => maps.files.get(p)!.nodeId),
  ];
  await session.treeDelete(tree, deleteNodes);
  for (const d of deletedDirs) maps.dirs.delete(d);
  for (const p of deletedFiles) { maps.files.delete(p); keys.delete(p); }

  // 2. Upload what changed and what is new. A changed file keeps its file id (its context); a
  //    file whose mode alone changed keeps its address.
  const uploads: Array<{ path: string; content: Content; context: string }> = [
    ...changed.filter(([p, f]) => keys.get(p) !== f.content.key).map(([p, f]) => ({ path: p, content: f.content, context: maps.files.get(p)!.context })),
    ...added.map(([p, f]) => ({ path: p, content: f.content, context: newContext() })),
  ];
  const addresses = await upload(session, store, repositoryId, repo, objects, uploads, contents, state);
  for (const [p, f] of changed) if (keys.get(p) === f.content.key) addresses.set(p, { hash: maps.files.get(p)!.hash, context: maps.files.get(p)!.context });

  // 3. Rewrite changed files.
  await session.treeModify(tree, changed.map(([p, f]) => ({ nodeId: maps.files.get(p)!.nodeId, mode: f.mode, size: f.content.size, address: addresses.get(p)! })));
  for (const [p, f] of changed) {
    const n = maps.files.get(p)!;
    Object.assign(n, { size: f.content.size, mode: f.mode, hash: addresses.get(p)!.hash });
    keys.set(p, f.content.key);
  }

  // 4. Add new directories, one depth at a time, then new files.
  const newDirs = [...needed].filter(d => d && !maps.dirs.has(d));
  for (const level of [...new Set(newDirs.map(depth))].sort((a, b) => a - b)) {
    const batch = newDirs.filter(d => depth(d) === level);
    const ids = await session.treeAdd(tree, batch.map(d => ({ parent: maps.dirs.get(parentOf(d))!, name: baseOf(d), kind: 0, mode: 0o755, size: 0, address: { hash: ZERO_HASH, context: ZERO_CONTEXT } })));
    batch.forEach((d, k) => maps.dirs.set(d, ids[k]!));
  }
  for (let k = 0; k < added.length; k += MAX_BATCH_ITEMS) {
    const slice = added.slice(k, k + MAX_BATCH_ITEMS);
    const ids = await session.treeAdd(tree, slice.map(([p, f]) => ({ parent: maps.dirs.get(parentOf(p))!, name: baseOf(p), kind: 1, mode: f.mode, size: f.content.size, address: addresses.get(p)! })));
    slice.forEach(([p, f], j) => {
      const a = addresses.get(p)!;
      maps.files.set(p, { nodeId: ids[j]!, size: f.content.size, mode: f.mode, hash: a.hash, context: a.context });
      keys.set(p, f.content.key);
    });
  }
}

/**
 * Uploads each item's bytes under its context, in bounded batches, and records new content
 * hashes. Git blob bytes are checked against their id, LFS objects against their SHA-256, before
 * anything is sent. Empty files need no upload.
 */
async function upload(
  session: LoreSession, store: number, repositoryId: string, repo: GitRepository, objects: GitObjects,
  items: Array<{ path: string; content: Content; context: string }>, contents: Map<string, ContentRecord>, state: ImportState,
): Promise<Map<string, { hash: string; context: string }>> {
  const out = new Map<string, { hash: string; context: string }>();
  const fresh: ContentRecord[] = [];
  const note = (it: { content: Content }, hash: string) => {
    const known = contents.get(it.content.key);
    if (known && known.hash !== hash) throw new GitError(`Lore hashed ${it.content.key} as ${hash}, earlier as ${known.hash}`);
    if (!known) {
      const rec = { key: it.content.key, hash, size: it.content.size };
      contents.set(rec.key, rec);
      fresh.push(rec);
    }
  };
  const blobs = items.filter(i => i.content.kind === "blob" && i.content.size > 0);
  const lfs = items.filter(i => i.content.kind === "lfs" && i.content.size > 0);
  for (const i of items) if (i.content.size === 0) out.set(i.path, { hash: ZERO_HASH, context: i.context });

  for (let k = 0; k < blobs.length;) {
    const batch: Array<{ item: (typeof blobs)[number]; data: Buffer }> = [];
    let bytes = 0;
    while (k < blobs.length && batch.length < MAX_BATCH_ITEMS && (batch.length === 0 || bytes + blobs[k]!.content.size <= MAX_BATCH_BYTES)) {
      const item = blobs[k++]!;
      const o = await objects.read(item.content.oid);
      if (!o || o.type !== "blob") throw new GitError(`the repository does not hold blob ${item.content.oid}`);
      if (gitBlobId(o.data, repo.objectFormat) !== item.content.oid) throw new GitError(`blob ${item.content.oid} does not match its id (a damaged repository?)`);
      batch.push({ item, data: o.data });
      bytes += o.data.length;
    }
    const addrs = await session.put(store, repositoryId, batch.map(b => ({ context: b.item.context, data: b.data })));
    batch.forEach((b, j) => { out.set(b.item.path, addrs[j]!); note(b.item, addrs[j]!.hash); });
  }
  for (let k = 0; k < lfs.length; k += 16) {
    const batch = lfs.slice(k, k + 16);
    // The object must match its pointer (size and SHA-256) before the upload and still after it:
    // a store that changes while the importer reads it stops the import before anything refers to
    // the upload. The source must be left alone during an import (docs/git-import.md).
    const check = async (when: string) => {
      for (const item of batch) {
        const c = item.content as Extract<Content, { kind: "lfs" }>;
        const size = statSync(c.path).size;
        if (size !== c.size || (await sha256File(c.path)) !== c.oid) throw new GitError(`the local LFS object for ${item.path} does not match its pointer (sha256:${c.oid}, ${c.size} bytes) ${when}`);
      }
    };
    await check("before the upload");
    const addrs = await session.putFile(store, repositoryId, batch.map(b => ({ context: b.context, path: (b.content as Extract<Content, { kind: "lfs" }>).path })));
    await check("after the upload (it changed while being read)");
    batch.forEach((b, j) => { out.set(b.path, addrs[j]!); note(b, addrs[j]!.hash); });
  }
  state.appendContents(fresh);
  return out;
}
