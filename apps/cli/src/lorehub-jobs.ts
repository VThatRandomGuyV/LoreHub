/**
 * lorehub-jobs: operator commands for the job store (stage 3).
 *
 *   lorehub-jobs backup --db <jobs.db> --out <backup.db>
 *
 * `backup` makes an online, consistent copy of the job store with `VACUUM INTO`: safe while the
 * API runs, never overwrites anything, and checks the copy (integrity, foreign keys, schema
 * version) before giving it its name. It does not migrate or change the source's contents. The
 * report store is not part of the copy; back it up beside it (docs/jobs-sqlite.md).
 *
 * Prints one JSON line on success. Exit codes: 0 backed up, 1 failed (nothing at --out), 2 usage.
 */
import { pathToFileURL } from "node:url";
import { backupJobStore } from "@lorehub/jobs-sqlite";

const USAGE = "usage: lorehub-jobs backup --db <jobs.db> --out <backup.db>";

export function main(argv: string[]): number {
  if (argv[0] !== "backup") {
    console.error(USAGE);
    return 2;
  }
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const [name, value] = [argv[i], argv[i + 1]];
    if ((name !== "--db" && name !== "--out") || value === undefined || value.startsWith("--") || flags.has(name)) {
      console.error(USAGE);
      return 2;
    }
    flags.set(name, value);
  }
  const db = flags.get("--db");
  const out = flags.get("--out");
  if (!db || !out) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(JSON.stringify(backupJobStore(db, out)));
    return 0;
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
