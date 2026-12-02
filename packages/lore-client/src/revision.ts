/**
 * A Lore revision as LoreHub `RevisionChanges`: its repository, the revision
 * and parents, and every changed file with both sides readable on demand.
 *
 * Lore calls used (all through @lore-vcs/sdk):
 *   repositoryClone (bare, only with a URL) → a temporary local instance
 *   repositoryInfo  → repository id, name, server URL, default branch
 *   revisionInfo    → revision hash, number and parents
 *   revisionDiff    → the entries that differ from the first parent
 *   revisionInfo with delta → a first revision's entries (it has no parent to diff against)
 *   fileWrite       → a file's content, by content address (or by path and revision for a
 *                     first revision), when a handler reads it
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FileChange, FileVersion, RevisionChanges } from "@lorehub/core";
import { LoreSession } from "./sdk.ts";
import { classify, classifyRootDelta, type ClassifiedFile } from "./classify.ts";

export interface LoreTarget {
  /** A Lore repository URL, e.g. lore://127.0.0.1:41337/my-repo. A temporary bare clone is made and removed. */
  url?: string;
  /** Path of an existing local instance (working tree or clone) to use instead of `url`. */
  instance?: string;
  /** A Lore revision specifier (`<hash>`, `[branch]@<number>`, `[branch]@LATEST`, `~<n>` suffix). Default: the instance's current revision. */
  revision?: string;
}

/** RevisionChanges plus `close`, which removes the temporary files. Call it after the report is built. */
export interface OpenRevision extends RevisionChanges { close(): void }

const isZero = (hash: string) => /^0*$/.test(hash);

/** A first revision's file, from its delta: added, readable only by path and revision. */
export interface RootFile { type: "root"; path: string }

export interface ListedChanges {
  /** In Lore's order. */
  changes: (ClassifiedFile | RootFile)[];
  /** Entries that are not file changes (directories, links) or could not be classified. */
  warnings: string[];
  /** Some entry could not be accounted for. */
  incomplete: boolean;
}

/**
 * The files `revision` changed against `base` (its first parent), classified, without
 * reading any content. `base` null is a first revision: its delta lists every entry as
 * added, because Lore's revision diff needs a source revision (the all-zero hash is
 * refused as "revision not found").
 *
 * Lore calls: revisionDiff, or revisionInfo with delta for a first revision.
 */
export async function listChanges(session: Pick<LoreSession, "delta" | "diff">, revision: string, base: string | null): Promise<ListedChanges> {
  const changes: (ClassifiedFile | RootFile)[] = [];
  const warnings: string[] = [];
  let incomplete = false;
  if (base === null) {
    for (const entry of await session.delta(revision)) {
      const c = classifyRootDelta(entry);
      if (c.type === "other") {
        warnings.push(`${c.path}: ${c.note}`);
        incomplete ||= c.unaccounted;
      } else {
        changes.push({ type: "root", path: c.path });
      }
    }
    return { changes, warnings, incomplete };
  }
  for (const entry of await session.diff(base, revision)) {
    const c = classify(entry);
    if (c.type === "other") {
      warnings.push(`${c.path}: ${c.note}`);
      incomplete ||= c.unaccounted;
    } else {
      changes.push(c);
    }
  }
  return { changes, warnings, incomplete };
}

export function sdkVersion(): string {
  try {
    const entry = createRequire(import.meta.url).resolve("@lore-vcs/sdk");
    const pkg = JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8"));
    return String(pkg.version);
  } catch {
    return "unknown";
  }
}

export async function openRevision(target: LoreTarget): Promise<OpenRevision> {
  if (!target.url === !target.instance) throw new Error("give exactly one of a repository URL or a local instance path");
  const temp = mkdtempSync(join(tmpdir(), "lorehub-lore-"));
  const close = () => rmSync(temp, { recursive: true, force: true });
  try {
    const session = target.instance ? new LoreSession(target.instance) : await LoreSession.clone(target.url!, join(temp, "instance"), true);
    const repo = await session.repository();
    const rev = await session.revision(target.revision ?? "");
    if (isZero(rev.revision)) throw new Error(`revision ${target.revision || "(current)"} not found, or the repository has no revisions`);

    const parents = rev.parents.filter(p => !isZero(p));
    const base = parents[0] ?? null;
    const warnings: string[] = [];
    if (parents.length > 1) warnings.push(`merge revision: changes are listed against the first parent ${parents[0]}`);

    let reads = 0;
    const readVia = (write: (out: string) => Promise<void>) => async () => {
      const out = join(temp, `content-${reads++}`);
      await write(out);
      try {
        return new Uint8Array(readFileSync(out));
      } finally {
        rmSync(out, { force: true });
      }
    };
    const version = (path: string, address: string): FileVersion =>
      ({ path, contentId: address, read: readVia(out => session.writeContent(address, out)) });

    const listed = await listChanges(session, rev.revision, base);
    warnings.push(...listed.warnings);
    const incomplete = listed.incomplete;
    const changes: FileChange[] = listed.changes.map(c => c.type === "root" ? {
      // A first revision's file: its content is read by path and revision (delta entries carry no address).
      path: c.path, kind: "added" as const, contentChanged: true,
      after: { path: c.path, read: readVia(out => session.writeFileAt(c.path, rev.revision, out)) },
    } : {
      path: c.path,
      ...(c.previousPath !== undefined && { previousPath: c.previousPath }),
      kind: c.kind,
      contentChanged: c.contentChanged,
      ...(c.before && { before: version(c.before.path, c.before.address) }),
      ...(c.after && { after: version(c.after.path, c.after.address) }),
    });

    return {
      source: {
        system: "lore",
        client: `@lore-vcs/sdk ${sdkVersion()}`,
        server: repo.remoteUrl,
        access: target.instance ? "local instance" : "temporary bare clone",
      },
      repository: {
        id: repo.id,
        name: repo.name,
        url: target.url ?? `${repo.remoteUrl}/${repo.name}`,
        defaultBranch: repo.defaultBranchName,
      },
      revision: {
        id: rev.revision,
        number: rev.revisionNumber,
        parents,
        base,
        ...(target.revision && { requested: target.revision }),
      },
      changes,
      warnings,
      ...(incomplete && { incomplete: true }),
      close,
    };
  } catch (e) {
    close();
    throw e;
  }
}
