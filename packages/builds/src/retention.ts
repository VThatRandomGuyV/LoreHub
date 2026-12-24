/**
 * Which packages to remove (docs/builds.md, "Disk use"). The last successful package of every
 * configuration in use is never removed: it is the game people can still get, whatever has failed
 * since. Which one that is, the job store decides (docs/builds.md, "Last successful build"); it is
 * not always the one that finished last. While a new package is being published, the one before it
 * is still the last successful.
 */

export interface KeptPackage {
  buildId: string;
  configurationId: string;
  /** False once the operator removed the configuration: its packages are then the first to go. */
  inUse: boolean;
  /** The last successful package of a configuration in use, not necessarily its own. */
  last: boolean;
  bytes: number;
  finishedAt: number;
}

export interface RetentionRules {
  /** Packages kept per configuration. */
  keep: number;
  /** All packages together. */
  maxBytes: number;
}

export interface RetentionPlan {
  /** Build ids whose packages go, in order. */
  remove: string[];
  /** Whether `incoming` more bytes fit after that. */
  fits: boolean;
}

export function planRetention(packages: readonly KeptPackage[], rules: RetentionRules, incoming = 0): RetentionPlan {
  const newestFirst = [...packages].sort((a, b) => Number(b.last) - Number(a.last) || b.finishedAt - a.finishedAt || Number(b.buildId) - Number(a.buildId));
  const seen = new Map<string, number>();
  const remove: KeptPackage[] = [];
  const spare: KeptPackage[] = [];
  let total = 0;
  for (const p of newestFirst) {
    const rank = seen.get(p.configurationId) ?? 0;
    seen.set(p.configurationId, rank + 1);
    if (rank >= rules.keep && !p.last) {
      remove.push(p);
      continue;
    }
    total += p.bytes;
    if (!p.last) spare.push(p);
  }
  // Over the limit: packages of removed configurations first, then the oldest.
  spare.sort((a, b) => Number(a.inUse) - Number(b.inUse) || a.finishedAt - b.finishedAt || Number(a.buildId) - Number(b.buildId));
  for (const p of spare) {
    if (total + incoming <= rules.maxBytes) break;
    remove.push(p);
    total -= p.bytes;
  }
  return { remove: remove.map(p => p.buildId), fits: total + incoming <= rules.maxBytes };
}
