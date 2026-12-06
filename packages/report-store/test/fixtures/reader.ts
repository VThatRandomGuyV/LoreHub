// A reader in its own process (A38.6): reads one report path with readBounded, the lookup's
// read, over and over for `ms` milliseconds, and prints one JSON line: how many reads ended how,
// and the generations seen. A complete read must parse and name an allowed generation.
//
//   node --experimental-strip-types reader.ts <path> <ms> <generation,generation,...>
import { readBounded } from "../../src/index.ts";

const [path, ms, generations] = process.argv.slice(2) as [string, string, string];
const allowed = new Set(generations.split(","));
const tally: Record<string, number> = {};
const seen = new Set<string>();
const add = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };
const until = Date.now() + Number(ms);
process.stdout.write("READING\n");
while (Date.now() < until) {
  const read = readBounded(path, 64 * 1024 * 1024);
  if (read.kind !== "ok") {
    add(read.kind === "invalid" ? `invalid:${read.reason}:${read.detail}` : read.kind);
    continue;
  }
  try {
    const generation = (JSON.parse(read.bytes.toString("utf8")) as { generation?: string }).generation ?? "";
    add(allowed.has(generation) ? "complete" : `unknown:${generation}`);
    seen.add(generation);
  } catch {
    add("partial");
  }
}
process.stdout.write(`${JSON.stringify({ tally, seen: [...seen] })}\n`);
