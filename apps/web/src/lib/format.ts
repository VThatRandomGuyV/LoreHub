/** Display formatting. Revision numbers and short hashes are for display; full hashes identify. */

export const shortHash = (hash: string): string => hash.slice(0, 12);

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** A Lore timestamp (ms), or a statement that Lore recorded none. */
export function formatTime(ms: number | null): string {
  if (ms === null) return "Time not recorded";
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "Invalid time" : d.toLocaleString();
}

export const AUTHOR_NOT_RECORDED = "Author not recorded by Lore";
