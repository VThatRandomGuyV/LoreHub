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

// ---- Direct value check (R60 follow-up) -----------------------------------------------------
//
// Coverage above only says a changed unit was named. This checks the values themselves: for each
// `changed` record whose before and after are both exact, the value written at the same place in
// each raw version, found by plain lines (the document by its fileID; a curve by its path,
// attribute and classID lines; a key by its `time` line; an event by its time and functionName
// lines; a top-level property of a document), must be the record's text. Records it cannot place
// exactly are counted as not checked, never as agreeing.

export interface ValueCheck {
  /** Exact `changed` records compared against both raw versions. */
  checked: number;
  /** Both sides' raw values equal the record's before and after text. */
  agree: number;
  /** A raw value differs from the record's. */
  disagree: number;
  /** Exact `changed` records whose place the plain lines could not find exactly once on each side. */
  notFound: number;
  /** Records not checked: not `changed`, a side not exact, or a field shape not handled here. */
  skipped: number;
}

export const emptyValueCheck = (): ValueCheck => ({ checked: 0, agree: 0, disagree: 0, notFound: 0, skipped: 0 });

interface ValueRecord extends RecordLike { op?: string; before?: { text?: string; exact?: boolean }; after?: { text?: string; exact?: boolean } }

/** The lines of the document with this fileID, or undefined when not exactly one. */
function docLines(text: string, id: string): string[] | undefined {
  const lines = text.split(/\r\n|\r|\n/);
  const starts = lines.flatMap((l, i) => (new RegExp(`^--- !u!\\d+ &${id}(?: |$)`).test(l) ? [i] : []));
  if (starts.length !== 1) return undefined;
  const end = lines.findIndex((l, i) => i > starts[0]! && l.startsWith("--- "));
  return lines.slice(starts[0]!, end < 0 ? undefined : end);
}

/** Sequence items under `lines` whose dash is at `indent`: each item's lines. */
function items(lines: string[], indent: number): string[][] {
  const out: string[][] = [];
  const dash = " ".repeat(indent) + "- ";
  for (const l of lines) {
    if (l.startsWith(dash)) out.push([l]);
    else if (out.length && (l.startsWith(" ".repeat(indent + 2)) || l.trim() === "")) out[out.length - 1]!.push(l);
    else if (out.length && !l.startsWith(" ".repeat(indent + 1))) break;
  }
  return out;
}

/** An item's own field (at the item's field indent), as a plain scalar, or undefined. */
function itemField(item: string[], indent: number, key: string): string | undefined {
  const re = new RegExp(`^ {${indent}}(?:- | {2})${key}: ?(.*)$`);
  const hits = item.flatMap(l => (l.match(re) ? [l.match(re)![1]!] : []));
  if (hits.length !== 1) return undefined;
  const s = scalar(hits[0]!);
  return s.unusual ? undefined : s.text;
}

/** The raw value a record names on one side, or undefined when it cannot be placed exactly. */
function rawValue(text: string, r: ValueRecord): string | undefined {
  const id = r.section?.[0]?.id, f = r.field ?? [];
  if (id === undefined || r.fieldCut || r.section!.length !== 1) return undefined;
  const doc = docLines(text, id);
  if (!doc) return undefined;
  const block = (key: string) => {
    const at = doc.findIndex(l => l === `  ${key}:`);
    return at < 0 || doc.filter(l => l === `  ${key}:`).length !== 1 ? undefined : doc.slice(at + 1);
  };
  if (CURVE_LISTS.has(f[0]!)) {
    const vector = VECTOR_LISTS.has(f[0]!), n = vector ? 1 : 4;
    // [list, path(, attribute, classID, script), "curve", ("m_Curve",) time, field]
    const rest = f.slice(1 + n);
    if (rest[0] !== "curve") return undefined;
    const keyPath = rest[1] === "m_Curve" ? rest.slice(2) : rest.slice(1);
    if (keyPath.length !== 2) return undefined;
    const list = block(f[0]!);
    if (!list) return undefined;
    const curves = items(list, 2).filter(c => itemField(c, 2, "path") === f[1] && (vector || (itemField(c, 2, "attribute") === f[2] && itemField(c, 2, "classID") === f[3])));
    if (curves.length !== 1) return undefined;
    const keyIndent = rest[1] === "m_Curve" ? 6 : 4;
    const keys = items(curves[0]!, keyIndent).filter(k => itemField(k, keyIndent, "time") === keyPath[0]);
    return keys.length === 1 ? itemField(keys[0]!, keyIndent, keyPath[1]!) : undefined;
  }
  if (f[0] === "m_Events") {
    if (f.length !== 4) return undefined;
    const list = block("m_Events");
    const events = list && items(list, 2).filter(e => itemField(e, 2, "time") === f[1] && itemField(e, 2, "functionName") === f[2]);
    return events?.length === 1 ? itemField(events[0]!, 2, f[3]!) : undefined;
  }
  if (f.length === 2 || f.length === 3) {
    const lines = block(f[0]!);
    if (!lines) return undefined;
    if (f.length === 2) {
      // A setting of a top-level mapping (m_AnimationClipSettings.m_LoopTime).
      const own = lines.slice(0, (i => (i < 0 ? undefined : i))(lines.findIndex(l => !l.startsWith("    "))));
      const hits = own.flatMap(l => (l.startsWith(`    ${f[1]}: `) ? [l.slice(f[1]!.length + 6)] : []));
      const v = hits.length === 1 ? scalar(hits[0]!) : undefined;
      return v && !v.unusual ? v.text : undefined;
    }
    // An entry of a top-level list: by position ("[i]"), by the state or machine it references
    // ("{fileID: N}"), or by its name (a parameter); then its own field.
    const all = items(lines, 2);
    const index = f[1]!.match(/^\[(\d+)\]$/);
    const ref = f[1]!.startsWith("{fileID: ");
    const hit = index ? (all[Number(index[1])] ? [all[Number(index[1])]!] : []) : all.filter(e => (ref ? itemField(e, 2, "m_State") === f[1] || itemField(e, 2, "m_StateMachine") === f[1] : itemField(e, 2, "m_Name") === f[1]));
    return hit.length === 1 ? itemField(hit[0]!, 2, f[2]!) : undefined;
  }
  if (f.length !== 1) return undefined;
  const hits = doc.flatMap(l => (l.startsWith(`  ${f[0]}: `) || l === `  ${f[0]}:` ? [l.slice(f[0]!.length + 4)] : []));
  if (hits.length !== 1) return undefined;
  const s = scalar(hits[0]!);
  return s.unusual ? undefined : s.text;
}

/** Count one file pair's records into `vc`. */
export function checkValues(before: string, after: string, records: ValueRecord[], vc: ValueCheck): void {
  for (const r of records) {
    if (r.op !== "changed" || !r.before?.exact || !r.after?.exact) {
      vc.skipped++;
      continue;
    }
    const a = rawValue(before, r), b = rawValue(after, r);
    if (a === undefined || b === undefined) {
      vc.notFound++;
      continue;
    }
    vc.checked++;
    if (a === r.before.text && b === r.after.text) vc.agree++;
    else vc.disagree++;
  }
}
