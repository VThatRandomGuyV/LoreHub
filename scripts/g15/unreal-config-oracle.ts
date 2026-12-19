// The coverage oracle for Unreal config files (G1.5 PR 4b; used by unreal-config-check.ts, tested in
// packages/unreal-config-diff/test/oracle.test.ts). It does not use LoreHub's parser: each version
// is split into keys by plain lines (a `[section]` line, then `[op]Key=Value` lines; blank lines and
// lines starting with `;` or `//` skipped), and a key changed when its list of trimmed
// `op + value` lines differs. Stored records are matched to changed keys by exact identity: the
// section id and the key, both with ASCII letters folded, never by row text.
//
// It is a coverage check, not a proof of semantics: a line the engine reads differently (a `//`
// comment after a value, `{ }` or a backslash joining lines, quoted values, a line after a comment or
// a setting that continues onto it) makes a disagreement "uncheckable" rather than missing or spurious.

export interface Coverage {
  /** Keys whose lines differ between the versions. */
  changedKeys: number;
  /** Changed keys some record names. */
  matched: number;
  /** Changed keys no record names, on plain lines only, in a complete comparison. */
  missing: number;
  /** Changed keys no record names in a comparison cut at the change limit (compare with its omittedChanges). */
  notListed: number;
  /** Records naming a key whose lines are equal, on plain lines only. */
  spurious: number;
  /** Disagreements on lines the plain reader cannot judge. */
  uncheckable: number;
  /** Records checked (a cut field or a section without an id is skipped). */
  records: number;
  recordsSkipped: number;
}

export const emptyCoverage = (): Coverage => ({ changedKeys: 0, matched: 0, missing: 0, notListed: 0, spurious: 0, uncheckable: 0, records: 0, recordsSkipped: 0 });

const fold = (s: string) => s.replace(/[A-Z]+/g, x => x.toLowerCase());
const OPS = "+-.!@*^";

/** Keys by `section\0key` (folded), each with its lines (`op + value`) in order, and whether any line is unusual. */
export function plainKeys(text: string): Map<string, { lines: string[]; unusual: boolean }> {
  const keys = new Map<string, { lines: string[]; unusual: boolean }>();
  let section: string | undefined;
  // After any line ending in `\` (one line) or with an unclosed `{` (until a `}`), the engine may read
  // the next lines as part of it: a comment line, or a setting with a `//` comment after its value
  // (the engine joins every line, not only comment lines). Keys there are unusual.
  let joined: "line" | "brace" | undefined;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const t = raw.trim();
    const afterJoin = joined !== undefined;
    if (joined === "line" || (joined === "brace" && t.includes("}"))) joined = undefined;
    if (!t) continue;
    if (t.split("{").length > t.split("}").length) joined = "brace";
    else if (t.endsWith("\\")) joined ??= "line";
    if (t.startsWith(";") || t.startsWith("//")) continue;
    if (t.startsWith("[") && t.endsWith("]")) {
      section = fold(t.slice(1, -1));
      continue;
    }
    const eq = t.indexOf("=");
    if (section === undefined || eq < 0) continue;
    let key = t.slice(0, eq).trim();
    if (key.startsWith("~")) key = key.slice(1);
    const op = key !== "" && OPS.includes(key[0]!) ? key[0]! : "";
    key = key.slice(op.length).trim();
    const value = t.slice(eq + 1).trim();
    const id = `${section}\u0000${fold(key)}`;
    let k = keys.get(id);
    if (!k) keys.set(id, k = { lines: [], unusual: false });
    k.lines.push(op + value);
    if (afterJoin || /\/\/|[{}"]|\\$/.test(value) || raw !== raw.trimStart()) k.unusual = true;
  }
  return keys;
}

interface RecordLike { section?: { id?: string }[]; field?: string[]; fieldCut?: boolean }

/** Count one file pair into `cov`. `complete`: the comparison listed every change (status ok). */
export function checkFile(before: string, after: string, records: RecordLike[], cov: Coverage, complete = true): void {
  const a = plainKeys(before), b = plainKeys(after);
  const changed = new Map<string, boolean>(); // id → unusual
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id), y = b.get(id);
    const lx = x?.lines ?? [], ly = y?.lines ?? [];
    if (lx.length !== ly.length || lx.some((l, i) => l !== ly[i])) changed.set(id, (x?.unusual ?? false) || (y?.unusual ?? false));
  }
  cov.changedKeys += changed.size;
  const named = new Set<string>();
  for (const r of records) {
    const sid = r.section?.[0]?.id;
    if (!sid?.startsWith("section:") || !r.field || r.field.length !== 1 || r.fieldCut) {
      cov.recordsSkipped++;
      continue;
    }
    cov.records++;
    const id = `${sid.slice("section:".length)}\u0000${fold(r.field[0]!)}`;
    if (named.has(id)) continue;
    named.add(id);
    if (changed.has(id)) cov.matched++;
    else if ((a.get(id)?.unusual ?? false) || (b.get(id)?.unusual ?? false)) cov.uncheckable++;
    else cov.spurious++;
  }
  for (const [id, unusual] of changed) {
    if (named.has(id)) continue;
    if (!complete) cov.notListed++;
    else if (unusual) cov.uncheckable++;
    else cov.missing++;
  }
}
