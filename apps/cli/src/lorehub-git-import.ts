#!/usr/bin/env node
/**
 * lorehub-git-import (G1): imports the first-parent history of one local Git branch into a new,
 * empty Lore repository, one Lore revision per Git commit, and keeps a Git SHA → Lore revision
 * mapping. docs/git-import.md.
 *
 *   inventory --repo <path> --branch <name> [--omit-unsupported] [--omit-missing-lfs] [--json]
 *   import    --repo <path> --branch <name> --target lore[s]://host:port/<repository> --state <dir>
 *             [--limit <n>] [--omit-unsupported] [--omit-missing-lfs] [--lore-token-file <path>]
 *   verify    --repo <path> --state <dir> [--content] [--last <n>] [--lore-token-file <path>]
 *   map       --state <dir> [--json]
 *   revisions --state <dir>
 *
 * The Git repository is only read (plumbing commands; no checkout, hooks, filters or network).
 * `import` continues an interrupted import from its state directory: run it again with the same
 * arguments. Ctrl-C stops after the commit in hand; a second Ctrl-C stops at once, which the next
 * run also recovers from.
 *
 * Exit codes: 0 done (or, with --limit, this run's share done; verify: no problem, complete or
 * not); 1 refused (blockers, a target that is not empty or changed, a state directory that is in
 * use, not empty or overlaps the repository, verification problems); 2 usage; 3 a Git or Lore failure.
 */
import { pathToFileURL } from "node:url";
import { checkTokenServers, LoreCallError, parseRepositoryUrl, readLoreAccessTokenFile, redactLoreToken, useLoreAccessToken } from "@lorehub/lore-client";
import { GitError, ImportRefused, ImportState, inventory, mappingProblems, runImport, StateError, verifyImport, type Inventory, type MappingRecord } from "@lorehub/git-import";

export const EXIT = { ok: 0, refused: 1, usage: 2, failed: 3 } as const;

const USAGE = `usage: lorehub-git-import <command>
  inventory --repo <path> --branch <name> [--omit-unsupported] [--omit-missing-lfs] [--json]
  import    --repo <path> --branch <name> --target lore[s]://host:port/<repository> --state <dir>
            [--limit <n>] [--omit-unsupported] [--omit-missing-lfs] [--lore-token-file <path>]
  verify    --repo <path> --state <dir> [--content] [--last <n>] [--lore-token-file <path>]
  map       --state <dir> [--json]
  revisions --state <dir>`;

const SWITCHES = new Set(["--omit-unsupported", "--omit-missing-lfs", "--json", "--content"]);
const VALUES = new Set(["--repo", "--branch", "--target", "--state", "--limit", "--last", "--lore-token-file"]);

class Usage extends Error {}

export interface Io { out(text: string): void; err(text: string): void }
const defaultIo: Io = { out: t => console.log(t), err: t => console.error(t) };

function parse(argv: string[]): { command: string; flags: Map<string, string> } {
  const [command, ...rest] = argv;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (SWITCHES.has(a) && !flags.has(a)) flags.set(a, "true");
    else if (VALUES.has(a) && !flags.has(a) && rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("--")) flags.set(a, rest[++i]!);
    else throw new Usage(`bad argument ${a}`);
  }
  return { command: command ?? "", flags };
}

const need = (flags: Map<string, string>, name: string) => {
  const v = flags.get(name);
  if (!v) throw new Usage(`${name} is required`);
  return v;
};
const count = (flags: Map<string, string>, name: string) => {
  const v = flags.get(name);
  if (v === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(v)) throw new Usage(`${name} takes a positive number`);
  return Number(v);
};
const allowOnly = (flags: Map<string, string>, allowed: string[]) => {
  for (const k of flags.keys()) if (!allowed.includes(k)) throw new Usage(`${k} does not apply here`);
};

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function describeInventory(inv: Inventory): string {
  const lines = [
    `branch ${inv.source.branch} at ${inv.source.head} (${inv.source.objectFormat}${inv.source.shallow ? ", SHALLOW" : ""})`,
    `commits: ${inv.commits} on the first-parent chain (${inv.merges} merge(s) flattened to their first parent, ${inv.emptyCommits} with no file change)`,
    inv.firstCommit && inv.lastCommit ? `dates: ${inv.firstCommit.date} … ${inv.lastCommit.date}` : "",
    `files: ${inv.files.atHead} at the head, at most ${inv.files.maxInOneCommit} in one commit; ${inv.files.distinctContents} distinct contents, ${mib(inv.files.distinctBytes)} to upload`,
    `Git LFS: ${inv.lfs.distinctObjects} object(s), ${inv.lfs.missing.length} missing locally, ${mib(inv.lfs.presentBytes)} present`,
    ...inv.lfs.missing.slice(0, 10).map(m => `  missing LFS object sha256:${m.oid} (${m.size} bytes), first at ${m.firstPath} in ${m.firstCommit.slice(0, 12)}`),
    ...(["symlink", "submodule", "undecodable_path"] as const).flatMap(r => inv.unsupported[r].length
      ? [`unsupported ${r}: ${inv.unsupported[r].length} path(s)`, ...inv.unsupported[r].slice(0, 10).map(u => `  ${u.path} (first in ${u.firstCommit.slice(0, 12)}, ${u.commits} commit(s))`)]
      : []),
    inv.caseClashes.length ? `paths of one commit that differ only in letter case: ${inv.caseClashes.length} pair(s)` : "",
    ...inv.caseClashes.slice(0, 10).map(c => `  ${c.paths.join(" and ")} (first in ${c.firstCommit.slice(0, 12)}, ${c.commits} commit(s))`),
    inv.messages.notUtf8OrLossy ? `messages not decodable exactly: ${inv.messages.notUtf8OrLossy} (their raw bytes are kept in git.message-raw-base64)` : "",
    inv.signaturesUnparsed ? `author/committer lines that do not parse: ${inv.signaturesUnparsed}` : "",
    Object.keys(inv.droppedHeaders).length ? `commit headers Lore does not keep: ${Object.entries(inv.droppedHeaders).map(([k, n]) => `${k} (${n})`).join(", ")}` : "",
    inv.blockers.length ? `BLOCKED:\n${inv.blockers.map(b => `  - ${b}`).join("\n")}` : "no blockers: an import can start",
  ];
  return lines.filter(Boolean).join("\n");
}

function useToken(flags: Map<string, string>, serverUrl: string): void {
  const file = flags.get("--lore-token-file");
  if (!file) return;
  checkTokenServers([serverUrl], "--lore-token-file");
  useLoreAccessToken(readLoreAccessTokenFile(file));
}

/**
 * The mapping, read without changing the state and without its lock (an import may be appending):
 * only complete records, which must form a gapless prefix of the pinned history.
 */
function readMapping(dir: string, io: Io): MappingRecord[] {
  const state = new ImportState(dir);
  if (!state.exists()) throw new StateError(`${state.dir} holds no import (no import.json)`);
  for (const [file, bytes] of Object.entries(state.tornTails())) io.err(`note: ${file} ends in an unterminated record (${bytes} bytes) from an interrupted or running import; it is not listed`);
  const mapping = state.mapping();
  const problems = mappingProblems(state.manifest(), state.chain(), mapping);
  if (problems.length) throw new ImportRefused(problems);
  return mapping;
}

export async function main(argv: string[], io: Io = defaultIo, signals: NodeJS.Process | null = process): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (e) {
    io.err(`${(e as Error).message}\n${USAGE}`);
    return EXIT.usage;
  }
  const { command, flags } = parsed;
  try {
    const policy = { unsupported: flags.has("--omit-unsupported"), missingLfs: flags.has("--omit-missing-lfs") };
    switch (command) {
      case "inventory": {
        allowOnly(flags, ["--repo", "--branch", "--omit-unsupported", "--omit-missing-lfs", "--json"]);
        const inv = await inventory(need(flags, "--repo"), need(flags, "--branch"), policy);
        io.out(flags.has("--json") ? JSON.stringify(inv, null, 2) : describeInventory(inv));
        return inv.blockers.length ? EXIT.refused : EXIT.ok;
      }
      case "import": {
        allowOnly(flags, ["--repo", "--branch", "--target", "--state", "--limit", "--omit-unsupported", "--omit-missing-lfs", "--lore-token-file"]);
        const targetUrl = need(flags, "--target");
        useToken(flags, parseRepositoryUrl(targetUrl).serverUrl);
        let stop = false;
        const onSignal = () => {
          if (stop) process.exit(130);
          stop = true;
          io.err("stopping after the commit in hand (Ctrl-C again to stop at once; the next run recovers either way)");
        };
        signals?.on("SIGINT", onSignal);
        try {
          const result = await runImport({
            repoPath: need(flags, "--repo"), branch: need(flags, "--branch"), targetUrl, stateDir: need(flags, "--state"), policy,
            limit: count(flags, "--limit"), shouldStop: () => stop, log: l => io.out(l), onInventory: inv => io.out(describeInventory(inv)),
          });
          io.out(result.done
            ? `done: ${result.total} commit(s) imported (${result.imported} in this run${result.recovered ? `, ${result.recovered} recovered` : ""})`
            : `${result.last?.index ?? 0} of ${result.total} commit(s) imported (${result.imported} in this run${result.recovered ? `, ${result.recovered} recovered` : ""}); run the same command again to continue`);
          return EXIT.ok;
        } finally {
          signals?.off("SIGINT", onSignal);
        }
      }
      case "verify": {
        allowOnly(flags, ["--repo", "--state", "--content", "--last", "--lore-token-file"]);
        const state = new ImportState(need(flags, "--state"));
        useToken(flags, state.manifest().target.serverUrl);
        const r = await verifyImport({ stateDir: state.dir, repoPath: need(flags, "--repo"), content: flags.has("--content"), last: count(flags, "--last"), log: l => io.out(l) });
        for (const n of r.notes) io.err(`note: ${n}`);
        for (const p of r.problems) io.err(`problem: ${p}`);
        io.out(`${r.checked} revision(s) checked (${r.mapped} of ${r.total} imported${r.complete ? "" : ": INCOMPLETE"})${flags.has("--content") ? `, ${r.contentsChecked} content(s) compared byte for byte` : ""}: ${r.problems.length ? `${r.problems.length} problem(s)` : "all match Git"}`);
        return r.problems.length ? EXIT.refused : EXIT.ok;
      }
      case "map": {
        allowOnly(flags, ["--state", "--json"]);
        const mapping = readMapping(need(flags, "--state"), io);
        if (flags.has("--json")) io.out(JSON.stringify(mapping.map(r => ({ index: r.index, git: r.git, lore: r.lore, date: r.author.seconds, author: r.author.name, subject: r.subject, omitted: r.omitted.length })), null, 2));
        else for (const r of mapping) io.out(`${r.index}\t${r.git}\t${r.lore}\t${new Date(r.author.seconds * 1000).toISOString()}\t${r.author.name}\t${r.subject}${r.omitted.length ? `\t(${r.omitted.length} omitted)` : ""}`);
        return EXIT.ok;
      }
      case "revisions": {
        allowOnly(flags, ["--state"]);
        for (const r of readMapping(need(flags, "--state"), io)) io.out(r.lore);
        return EXIT.ok;
      }
      default:
        throw new Usage(command ? `unknown command ${command}` : "no command");
    }
  } catch (e) {
    if (e instanceof Usage) {
      io.err(`${e.message}\n${USAGE}`);
      return EXIT.usage;
    }
    if (e instanceof ImportRefused) {
      io.err(`refused:\n${e.reasons.map(r => `  - ${r}`).join("\n")}`);
      return EXIT.refused;
    }
    if (e instanceof StateError) {
      io.err(`refused: ${e.message}`);
      return EXIT.refused;
    }
    const message = e instanceof LoreCallError || e instanceof GitError ? e.message : (e as Error).stack ?? String(e);
    io.err(`error: ${redactLoreToken(message)}`);
    return EXIT.failed;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
