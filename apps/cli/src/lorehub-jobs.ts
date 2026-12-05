/**
 * lorehub-jobs: operator commands for the job store (stage 3).
 *
 *   lorehub-jobs backup --db <jobs.db> --out <backup.db>
 *
 * `backup` makes an online, consistent copy of the job store with `VACUUM INTO`: safe while the
 * API runs, never overwrites anything, owner-only (0600 on POSIX), and checks the copy
 * (integrity, foreign keys, schema) before giving it its name. It does not migrate or change the
 * source's contents. The report store is not part of the copy; back it up beside it
 * (docs/jobs-sqlite.md).
 *
 * Giving the copy its name (a hard link) is the point of no return. The JSON line on stdout is
 * printed exactly when the backup was published. Exit codes:
 *   0 published and synced;
 *   1 failed: the backup was not published (the message says if anything was left: the staging
 *     directory, or, if the staged file was swapped during publication, the name at --out);
 *   2 usage;
 *   4 published, but something after publication failed (a temporary name left, or the
 *     directory sync, so the name may not survive a power loss): see stderr. The backup is valid.
 */
import { pathToFileURL } from "node:url";
import { backupJobStore } from "@lorehub/jobs-sqlite";

export const EXIT = { published: 0, failed: 1, usage: 2, publishedWithProblems: 4 } as const;

const USAGE = "usage: lorehub-jobs backup --db <jobs.db> --out <backup.db>";

export function main(argv: string[]): number {
  if (argv[0] !== "backup") {
    console.error(USAGE);
    return EXIT.usage;
  }
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if ((name !== "--db" && name !== "--out") || value === undefined || value.startsWith("--") || flags.has(name)) {
      console.error(USAGE);
      return EXIT.usage;
    }
    flags.set(name, value);
  }
  const db = flags.get("--db");
  const out = flags.get("--out");
  if (!db || !out) {
    console.error(USAGE);
    return EXIT.usage;
  }
  let result;
  try {
    result = backupJobStore(db, out);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    return EXIT.failed;
  }
  console.log(JSON.stringify(result));
  for (const problem of result.problems) console.error(`Warning: published ${result.path}, but ${problem}`);
  return result.problems.length > 0 ? EXIT.publishedWithProblems : EXIT.published;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
