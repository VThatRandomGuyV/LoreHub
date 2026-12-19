// The coverage oracle for Unity animation clips and animator controllers (G1.5 PR 4c; used by
// unity-animation-check.ts, tested in packages/unity-diff/test/animation-oracle.test.ts). It does
// not use LoreHub's reader: each version is split into documents by their `--- !u!<class> &<fileID>`
// lines, and an AnimationClip document further into one unit per curve (its list and its path,
// attribute and classID lines) and per event (its time and functionName lines), by plain lines.
// A unit changed when its text differs or one side lacks it. Stored records are matched to units by
// exact identity: the section's fileID, then the record's curve or event segments, never by text.
//
// It is a coverage check, not a proof of semantics: a unit whose identity it cannot read plainly (a
// double-quoted or multi-line scalar, two curves with the same path, attribute and classID but
// different scripts) is "uncheckable", and a document whose text differs only in what the differ
// does not compare would count as missing.

export interface Coverage {
  /** Units whose text differs between the versions, or that one version lacks. */
  changedUnits: number;
  /** Changed units some record names. */
  matched: number;
  /** Changed units no record names, in a complete comparison. */
  missing: number;
  /** Changed units no record names in a comparison cut at the change limit. */
  notListed: number;
  /** Records naming a unit whose text is equal on both sides. */
  spurious: number;
  /** Disagreements on units the plain reader cannot judge. */
  uncheckable: number;
  /** Records checked (a record without a section id, or with a cut field, is skipped). */
  records: number;
  recordsSkipped: number;
}

export const emptyCoverage = (): Coverage => ({ changedUnits: 0, matched: 0, missing: 0, notListed: 0, spurious: 0, uncheckable: 0, records: 0, recordsSkipped: 0 });

const CURVE_LISTS = new Set(["m_RotationCurves", "m_EulerCurves", "m_PositionCurves", "m_ScaleCurves", "m_FloatCurves", "m_PPtrCurves", "m_EditorCurves", "m_EulerEditorCurves"]);
const VECTOR_LISTS = new Set(["m_RotationCurves", "m_EulerCurves", "m_PositionCurves", "m_ScaleCurves"]);

interface Unit { text: string; unusual: boolean }

/** A plain scalar's text: single quotes undone; double-quoted or empty-flow values are unusual. */
function scalar(raw: string): { text: string; unusual: boolean } {
  const t = raw.trim();
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return { text: t.slice(1, -1).replaceAll("''", "'"), unusual: false };
  return { text: t, unusual: t.startsWith("\"") || t.startsWith("|") || t.startsWith(">") };
}

/** Units by id: `doc\0<fileID>`, `curve\0<fileID>\0<list>\0<path>\0<attribute>\0<classID>`, `event\0<fileID>\0<time>\0<function>`. */
export function plainUnits(text: string): Map<string, Unit> {
  const units = new Map<string, Unit>();
  const put = (id: string, text: string, unusual: boolean) => {
    // The file's last line break belongs to no unit: a unit that moves to the end is unchanged.
    const body = text.replace(/\n+$/, "");
    const u = units.get(id);
    // An identity seen twice in one version: neither copy can be judged.
    if (u) units.set(id, { text: `${u.text}\u0001${body}`, unusual: true });
    else units.set(id, { text: body, unusual });
  };
  const lines = text.split(/\r\n|\r|\n/);
  let doc: { id: string; cls: string; lines: string[] } | undefined;
  const flush = () => {
    if (!doc) return;
    if (doc.cls !== "74") {
      put(`doc\u0000${doc.id}`, doc.lines.join("\n"), false);
      return;
    }
    // AnimationClip: top-level keys at two spaces; list entries start with `  - `.
    const rest: string[] = [];
    let list: string | undefined, entry: string[] | undefined;
    const end = () => {
      if (entry && list) {
        const field = (k: string) => {
          for (const l of entry!) {
            const m = l.match(/^ {2}[- ] {1}(\w+): ?(.*)$/);
            if (m && m[1] === k) return scalar(m[2]!);
          }
          return undefined;
        };
        if (list === "m_Events") {
          const time = field("time"), fn = field("functionName");
          put(`event\u0000${doc!.id}\u0000${time?.text}\u0000${fn?.text}`, entry.join("\n"), !time || !fn || time.unusual || fn.unusual);
        } else {
          const path = field("path"), attr = VECTOR_LISTS.has(list) ? { text: "", unusual: false } : field("attribute"), cls = VECTOR_LISTS.has(list) ? { text: "", unusual: false } : field("classID");
          put(`curve\u0000${doc!.id}\u0000${list}\u0000${path?.text}\u0000${attr?.text}\u0000${cls?.text}`, entry.join("\n"), !path || !attr || !cls || path.unusual || attr.unusual || cls.unusual);
        }
      }
      entry = undefined;
    };
    for (const l of doc.lines) {
      const key = l.match(/^ {2}(\w+):/);
      if (key && !l.startsWith("  - ")) {
        end();
        list = CURVE_LISTS.has(key[1]!) || key[1] === "m_Events" ? key[1] : undefined;
        if (!list) rest.push(l);
        continue;
      }
      if (list && l.startsWith("  - ")) {
        end();
        entry = [l];
      } else if (list && entry) entry.push(l);
      else rest.push(l);
    }
    end();
    put(`doc\u0000${doc.id}`, rest.join("\n"), false);
  };
  for (const l of lines) {
    const h = l.match(/^--- !u!(\d+) &(-?\d+)/);
    if (h) {
      flush();
      doc = { id: h[2]!, cls: h[1]!, lines: [l] };
    } else if (doc) doc.lines.push(l);
  }
  flush();
  return units;
}

interface RecordLike { section?: { id?: string }[]; field?: string[]; fieldCut?: boolean }

/** The unit a record names, or undefined when it cannot be told exactly. */
function unitOf(r: RecordLike, clips: ReadonlySet<string>): string | undefined {
  const id = r.section?.[0]?.id;
  if (id === undefined || r.fieldCut) return undefined;
  const f = r.field ?? [];
  if (clips.has(id) && f.length > 0 && CURVE_LISTS.has(f[0]!)) {
    if (VECTOR_LISTS.has(f[0]!)) return f.length >= 2 ? `curve\u0000${id}\u0000${f[0]}\u0000${f[1]}\u0000\u0000` : undefined;
    return f.length >= 4 ? `curve\u0000${id}\u0000${f[0]}\u0000${f[1]}\u0000${f[2]}\u0000${f[3]}` : undefined;
  }
  if (clips.has(id) && f[0] === "m_Events") return f.length >= 3 ? `event\u0000${id}\u0000${f[1]}\u0000${f[2]}` : undefined;
  return `doc\u0000${id}`;
}

/** Count one file pair into `cov`. `complete`: the comparison listed every change (no omitted changes). */
export function checkFile(before: string, after: string, records: RecordLike[], cov: Coverage, complete = true): void {
  const a = plainUnits(before), b = plainUnits(after);
  const clips = new Set<string>();
  for (const t of [before, after]) for (const m of t.matchAll(/^--- !u!74 &(-?\d+)/gm)) clips.add(m[1]!);
  const changed = new Map<string, boolean>(); // id → unusual
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id), y = b.get(id);
    if (x?.text !== y?.text) changed.set(id, (x?.unusual ?? false) || (y?.unusual ?? false));
  }
  cov.changedUnits += changed.size;
  const named = new Set<string>();
  for (const r of records) {
    const id = unitOf(r, clips);
    if (id === undefined) {
      cov.recordsSkipped++;
      continue;
    }
    cov.records++;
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
