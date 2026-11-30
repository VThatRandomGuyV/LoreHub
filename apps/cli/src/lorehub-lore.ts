/**
 * lorehub-lore: a JSON commit report for one Lore revision.
 *
 *   lorehub-lore report --url <lore://host:port/repository> [--revision <spec>]
 *   lorehub-lore report --instance <path to a local Lore instance> [--revision <spec>]
 *
 * Prints a CommitReport (@lorehub/core) on stdout. .uasset and .umap files are
 * diffed by @lorehub/uasset-diff; other files are listed without a diff.
 * Exit codes: 0 report status ok or partial, 1 error, 2 usage.
 */
import { pathToFileURL } from "node:url";
import { buildCommitReport, errorReport, type CommitReport, type FileHandler } from "@lorehub/core";
import { openRevision, type LoreTarget } from "@lorehub/lore-client";
import { uassetHandler } from "@lorehub/uasset-diff";

export const HANDLERS: FileHandler[] = [uassetHandler];

export async function loreReport(target: LoreTarget, handlers = HANDLERS): Promise<CommitReport> {
  let open;
  try {
    open = await openRevision(target);
  } catch (e) {
    return errorReport({ system: "lore", ...(target.url && { server: target.url }) }, target.revision ?? "(current)", e);
  }
  try {
    return await buildCommitReport(open, handlers);
  } finally {
    open.close();
  }
}

const USAGE = "usage: lorehub-lore report (--url <lore://host:port/repository> | --instance <path>) [--revision <spec>]";

export function parseArgs(argv: string[]): LoreTarget | null {
  if (argv[0] !== "report") return null;
  const target: LoreTarget = {};
  for (let i = 1; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined || value.startsWith("--")) return null;
    if (flag === "--url") target.url = value;
    else if (flag === "--instance") target.instance = value;
    else if (flag === "--revision") target.revision = value;
    else return null;
  }
  return !target.url === !target.instance ? null : target;
}

async function main(argv: string[]): Promise<number> {
  const target = parseArgs(argv);
  if (!target) {
    console.error(USAGE);
    return 2;
  }
  const report = await loreReport(target);
  console.log(JSON.stringify(report, null, 2));
  return report.status === "error" ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
