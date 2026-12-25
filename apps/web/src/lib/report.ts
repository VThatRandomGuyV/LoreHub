/**
 * What the revision page makes of a semantic report (design
 * docs/design/semantic-diff-integration.md, sections 4.2 and 9.1 to 9.3): whether it belongs
 * to the revision on screen, which entry belongs to which changed path, how each outcome is
 * worded, and how events are grouped. Pure: no DOM, no React.
 *
 * The revision's own details are authoritative. A report only ever adds to a changed path it
 * agrees with; nothing is taken from it otherwise.
 */
import type {
  ChangedPath, ChangeKind, InvalidReason, Limitation, LimitationCode, ProcessingCode, ReportCoverage, ReportFile, ReportLookup, RevisionDetail, RevisionReport,
  SemanticDiff, SemanticEvent, UnreadableCode,
} from "@lorehub/api-types";
import { formatSize } from "./format.ts";

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A phrase as a sentence of its own. */
export const sentence = (text: string): string => (text === "" ? "" : `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?…]$/.test(text) ? "" : "."}`);

/** "a", "a and b", "a, b and c". */
export const listOf = (parts: readonly string[]): string => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0] ?? "");

// ---------------------------------------------------------------- reconciliation

type EntryId = Pick<ChangedPath, "kind" | "path" | "previousPath">;

/** The match key of design section 9.2: (kind, path, previousPath). */
export const entryKey = (c: EntryId): string => JSON.stringify([c.kind, c.path, c.previousPath ?? null]);

/** What the report says about one changed path. */
export type EntryMatch =
  | { state: "matched"; file: ReportFile }
  | { state: "absent" }
  /** The report has an entry, but it contradicts the revision's details. It is not used. */
  | { state: "disagrees" };

export type Reconciled =
  | { state: "missing"; otherProcessorVersions: string[] }
  | { state: "invalid"; reason: InvalidReason | "different_base" }
  | {
    state: "available";
    report: RevisionReport;
    entry(change: ChangedPath): EntryMatch;
    /** Report entries that belong to no changed path. Shown as a warning, never merged. */
    unmatched: ReportFile[];
    /** Changed paths whose report entry contradicts the revision's details. */
    disagreeing: ChangedPath[];
    /** Changed paths without a report entry. */
    absent: ChangedPath[];
  };

/** A lookup held against the revision's details. The caller has already compared the repository ids. */
export function reconcile(detail: RevisionDetail, lookup: ReportLookup): Reconciled {
  if (lookup.state === "missing") return { state: "missing", otherProcessorVersions: lookup.otherProcessorVersions };
  if (lookup.state === "invalid") return { state: "invalid", reason: lookup.reason };
  const { report } = lookup;
  if (report.base !== detail.base) return { state: "invalid", reason: "different_base" };

  const files = new Map(report.files.map(f => [entryKey(f), f]));
  const seen = new Set<string>();
  const ambiguous = new Set<string>(); // listed twice in the details: no telling which one the entry is about
  for (const c of detail.changes) {
    const key = entryKey(c);
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  const entry = (change: ChangedPath): EntryMatch => {
    const key = entryKey(change);
    const file = files.get(key);
    if (!file) return { state: "absent" };
    return ambiguous.has(key) || file.contentChanged !== change.contentChanged ? { state: "disagrees" } : { state: "matched", file };
  };
  return {
    state: "available",
    report,
    entry,
    unmatched: report.files.filter(f => !seen.has(entryKey(f))),
    disagreeing: detail.changes.filter(c => entry(c).state === "disagrees"),
    absent: detail.changes.filter(c => entry(c).state === "absent"),
  };
}

// ---------------------------------------------------------------- wording

export const INVALID_WORDING: Record<InvalidReason | "different_base", string> = {
  too_large: "The stored report is larger than LoreHub reads.",
  not_regular_file: "The stored report is not a regular file.",
  store_link: "The report store contains a link where a folder or file should be.",
  store_untrusted: "The report store's folders are not safe to read from.",
  changed_while_reading: "The report changed while it was being read. Checking again may help.",
  malformed_json: "The stored report is not valid JSON.",
  wrong_schema: "The stored report has a format this version of LoreHub does not read.",
  key_mismatch: "The stored report belongs to a different repository, revision or processor version.",
  baseline_mismatch: "The stored report names a baseline that does not fit its own revision.",
  status_not_storable: "The stored report has a status that can't be shown.",
  inconsistent_entries: "The stored report contradicts itself.",
  too_large_to_show: "The stored report lists too many files to show.",
  unreadable: "The stored report could not be read.",
  different_base: "The report compared against a different revision.",
};

/** Reasons where generating the report again can help. */
export const REPLACEABLE: ReadonlySet<InvalidReason | "different_base"> = new Set<InvalidReason | "different_base">([
  "too_large", "malformed_json", "wrong_schema", "key_mismatch", "baseline_mismatch", "status_not_storable", "inconsistent_entries", "different_base",
]);

/**
 * How an outcome is marked. Always shown as text too, never by colour alone.
 * `none` is used only when a complete comparison found nothing.
 */
export type Tone = "changes" | "none" | "partial" | "not-compared" | "failed" | "neutral";

/** `text` is short and plain; `detail`, when there is more to say, is the exact reason, shown only on request. */
export interface Outcome { tone: Tone; text: string; detail?: string }

/** Changes the reader found: those stored plus those its own limit left out (F092). */
export const changesFound = (s: SemanticDiff) => s.eventCount + s.eventsNotStored;
const count = (s: SemanticDiff) => plural(changesFound(s), "change");

/**
 * What a file's change list leaves out, or null when it is complete. Says the three counts
 * apart: changes found by the reader, kept in the stored report, and received by this page.
 * Followed by `notStoredLines` when the report says what it left out.
 */
export function eventCountsNotice(s: SemanticDiff): string | null {
  const found = changesFound(s);
  if (s.eventsNotStored > 0) {
    const kept = s.eventCount.toLocaleString("en-US");
    const received = s.eventsShown < s.eventCount ? `; this page received ${s.eventsShown.toLocaleString("en-US")}` : "";
    // Not "the first": from version 14 a large Unreal file keeps edits first, also when this response has no kinds.
    return s.notStoredByKind === undefined
      ? `The reader found ${plural(found, "change")} and the stored report keeps only ${kept} of them${received}. The rest are not listed anywhere.`
      : `The reader found ${plural(found, "change")} and the stored report keeps ${kept} of them, edits to existing objects first${received}. Not listed anywhere:`;
  }
  if (s.eventsShown < s.eventCount) return `The page received ${s.eventsShown} of ${s.eventCount} events; the stored report has ${s.eventCount}.`;
  return null;
}

/** `eventCountsNotice` in a few words, for the page; null when the change list is complete. */
export const listedText = (s: SemanticDiff): string | null =>
  eventCountsNotice(s) === null ? null : `${s.eventsShown.toLocaleString("en-US")} of ${plural(changesFound(s), "change")} are listed.`;

/** Types of objects named in a line of `notStoredLines`; the rest are added up. */
const NOT_STORED_TYPES = 5;

/**
 * What the stored report does not keep, one line per kind of change, objects by their type:
 * "348 objects removed: 111 StaticMeshComponent, 66 Light, and 171 of other types". Empty when the
 * report doesn't say. Type names come from the repository: show the lines through visibleName.
 */
export function notStoredLines(s: SemanticDiff): string[] {
  const kinds = s.notStoredByKind ?? [];
  const sum = (list: typeof kinds) => list.reduce((n, k) => n + k.count, 0);
  const number = (n: number) => n.toLocaleString("en-US");
  const whole = (op: string) => {
    const objects = kinds.filter(k => k.kind === "object" && k.op === op);
    if (objects.length === 0) return [];
    const named = objects.filter(k => k.class !== undefined).slice(0, NOT_STORED_TYPES);
    const rest = sum(objects) - sum(named);
    const types = [...named.map(k => `${number(k.count)} ${k.class}`), ...(rest > 0 ? [`${number(rest)} of other types`] : [])];
    return [`${plural(sum(objects), "object")} ${op}${named.length > 0 ? `: ${new Intl.ListFormat("en").format(types)}` : ""}`];
  };
  const edits = sum(kinds.filter(k => !(k.kind === "object" && (k.op === "added" || k.op === "removed"))));
  return [...(edits > 0 ? [`${plural(edits, "more edit")} to existing objects`] : []), ...whole("added"), ...whole("removed")];
}

/**
 * What a comparison found. Whether it is complete or generic is a separate signal (fileSignals),
 * shown beside it, so a partial file's outcome says only what was found.
 */
function diffedOutcome(semantic: SemanticDiff): Outcome {
  if (semantic.status === "partial") {
    return changesFound(semantic) > 0 ? { tone: "changes", text: count(semantic) } : { tone: "neutral", text: "0 changes listed" };
  }
  if (semantic.eventCount > 0) return { tone: "changes", text: count(semantic) };
  if (semantic.identical === true) return { tone: "none", text: "No changes" };
  if (semantic.identical === false) return { tone: "none", text: "No semantic changes", detail: "The file's bytes differ, but only in data LoreHub does not compare." };
  // The handler listed no events and did not say whether the bytes are the same: claim nothing.
  return { tone: "neutral", text: "0 changes listed", detail: "The file was compared, and no change events were recorded." };
}

/** A handler failed on the file. Only the Unreal handler's failure names a format. */
const readFailed = (file: ReportFile): Outcome => ({
  tone: "failed", text: "Failed",
  detail: file.handler === "uasset-diff" ? "The file could not be read as a supported Unreal package." : "The file could not be read by its handler.",
});

const notCompared = (detail: string): Outcome => ({ tone: "not-compared", text: "Not compared", detail });

/**
 * Why a file is not supported (#77), by typed reason, shown on request: `now`, when this revision's version could
 * not be read, with what helps later changes; `was`, when only the previous version could not;
 * `count`, in the revision's list of reasons.
 */
export const UNREADABLE_WORDING: Record<UnreadableCode, { now: (path: string) => string; was: string; count: string }> = {
  unity_binary: {
    // Unity keeps some .asset files (lighting data, navigation meshes) binary whatever the setting.
    now: path => `this Unity file is saved as binary. With Force Text, later changes can ${/\.asset$/i.test(path) ? "usually " : ""}be compared.`,
    was: "the previous version of this Unity file is saved as binary",
    count: "Unity files saved as binary",
  },
  unity_old_prefab: {
    now: () => "this file uses Unity's prefab format from before 2018.3. Saved again in a newer Unity version, later changes can be compared.",
    was: "the previous version uses Unity's prefab format from before 2018.3",
    count: "Unity's prefab format from before 2018.3",
  },
  godot_3: {
    now: () => "this file is in the Godot 3 format. LoreHub compares scenes and resources saved by Godot 4.",
    was: "the previous version is in the Godot 3 format",
    count: "the Godot 3 format",
  },
  unreal_before_5_4: {
    now: () => "this asset was saved by an Unreal Engine version before 5.4. Saved again in 5.4 or newer, later changes can be compared.",
    was: "the previous version was saved by an Unreal Engine version before 5.4",
    count: "saved by an Unreal Engine version before 5.4",
  },
  other: {
    now: () => "LoreHub does not support this file's format or type",
    was: "LoreHub does not support the previous version's format or type",
    count: "a format or type LoreHub does not support",
  },
};

const MALFORMED: Outcome = { tone: "failed", text: "Failed", detail: "The stored result is malformed." };

const BY_CODE: Record<ProcessingCode, (file: ReportFile) => Outcome> = {
  added: () => ({ tone: "neutral", text: "Added" }),
  removed: () => ({ tone: "neutral", text: "Removed" }),
  unchanged: f => ({
    tone: "neutral",
    text: f.kind === "moved" || f.kind === "copied" ? `${f.kind === "moved" ? "Moved" : "Copied"} from ${f.previousPath ?? ""}, content unchanged` : "Content unchanged",
  }),
  no_handler: () => ({ tone: "not-compared", text: "No semantic diff" }),
  handler_unsupported: f => {
    const { before, after } = f.semantic?.unreadable ?? {};
    const why = before && !after ? `${UNREADABLE_WORDING[before].was}. Later changes can be compared.` : UNREADABLE_WORDING[after ?? "other"].now(f.path);
    return { tone: "not-compared", text: "Not supported", detail: `${sentence(why)}${f.semantic?.identical ? " The two versions are identical." : ""}` };
  },
  file_limit: () => notCompared("The revision has more changed files than this report's limit."),
  size_limit: () => notCompared("The file is larger than this report's size limit."),
  size_unknown: () => notCompared("The file's size could not be determined, so it was not read."),
  download_limit: () => notCompared("The file is over this report's download budget."),
  read_failed: () => notCompared("The content could not be read when the report was made."),
  no_content: () => notCompared("The content could not be read when the report was made."),
  handler_threw: f => readFailed(f),
  handler_error: f => readFailed(f),
  malformed_output: () => MALFORMED,
};

/** One report entry, worded by its code and never by stored free text (section 9.2). May contain repository names: show it through visibleName. */
export function outcome(file: ReportFile): Outcome {
  if (file.code !== null) return BY_CODE[file.code](file);
  return file.semantic ? diffedOutcome(file.semantic) : MALFORMED;
}

export const ABSENT: Outcome = { tone: "not-compared", text: "Not in the report" };
export const DISAGREES: Outcome = { tone: "not-compared", text: "Not shown", detail: "The report contradicts this revision's details for this file." };

/** Coverage in words: one part per kind of outcome that occurs. */
export function coverageParts(c: ReportCoverage): string[] {
  const parts: Array<[number, string]> = [
    [c.diffed, "compared"],
    [c.partial, "partly compared"],
    [c.unsupported, "not supported"],
    [c.limited, "not compared because of limits"],
    [c.error, "failed or unreadable"],
    [c.skipped, "with nothing to compare (added, removed or unchanged)"],
  ];
  return parts.filter(([n]) => n > 0).map(([n, text]) => `${n} ${text}`);
}

// ---------------------------------------------------------------- signals (G1.5 PR 3)
// docs/design/replay-findings-bulk-plan.md, section 6: outcome, completeness and confidence are
// separate, and the last two come only from typed evidence (`limitations`), never from text.

/** Whether a compared file is complete. `codes` null: the report does not say why (before v7, or an invalid list). */
export type Completeness = { state: "complete" } | { state: "incomplete"; codes: LimitationCode[] | null };

export interface FileSignals {
  /** null: the file was not compared (its outcome says why). */
  completeness: Completeness | null;
  /** Compared generically: partial only because the class is not yet on the verified list. */
  generic: boolean;
}

/** Every limitation code, and the bounds the server validates with (report-store records.ts). */
export const LIMITATION_CODES = Object.keys({
  unverified_class: 0, undecoded_properties: 0, failed_objects: 0, changes_truncated: 0, field_not_compared: 0, opaque_data_changed: 0,
  unclaimed_bytes: 0, class_changed: 0, duplicate_identity: 0, placeholder_unrecognized: 0, tile_data_not_decoded: 0, compared_as_whole: 0,
  identity_unresolved: 0,
} satisfies Record<LimitationCode, 0>) as readonly LimitationCode[];
export const LIMITATION_LIMITS = { entries: 16, count: 1_000_000 } as const;
const CODES: ReadonlySet<string> = new Set(LIMITATION_CODES);

/**
 * A file's limitations under the server's rules, all or nothing (F177), or null when they break any:
 * - a result that is not partial has none (`[]`);
 * - a partial one has 1 to 16 entries, each `{ code, count }` and nothing else, with a known code
 *   that appears once and a whole count from 1 to 1,000,000.
 */
export function validLimitations(value: unknown, status: unknown): Limitation[] | null {
  if (status !== "partial") return Array.isArray(value) && value.length === 0 ? [] : null;
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITATION_LIMITS.entries) return null;
  const seen = new Set<string>();
  const out: Limitation[] = [];
  for (const l of value) {
    if (typeof l !== "object" || l === null || Array.isArray(l)) return null;
    const o = l as Record<string, unknown>;
    if (Object.keys(o).some(k => k !== "code" && k !== "count")) return null;
    if (typeof o.code !== "string" || !CODES.has(o.code) || seen.has(o.code)) return null;
    if (typeof o.count !== "number" || !Number.isSafeInteger(o.count) || o.count < 1 || o.count > LIMITATION_LIMITS.count) return null;
    seen.add(o.code);
    out.push({ code: o.code as LimitationCode, count: o.count });
  }
  return out;
}

export const LIMITATION_WORDING: Record<LimitationCode, string> = {
  unverified_class: "the class is not yet verified",
  undecoded_properties: "some properties could not be decoded",
  failed_objects: "some objects could not be read",
  changes_truncated: "there were more changes than the report keeps",
  field_not_compared: "some fields were not compared",
  opaque_data_changed: "some data that LoreHub can't read changed",
  unclaimed_bytes: "some bytes are not accounted for",
  class_changed: "the class or kind of something changed, so its contents were not compared",
  duplicate_identity: "some objects share an identity, so they were not matched",
  placeholder_unrecognized: "some placeholders were not recognised",
  tile_data_not_decoded: "tile data could not be decoded",
  compared_as_whole: "some values were compared as a whole",
  identity_unresolved: "some identities could not be resolved",
};

/**
 * The completeness and confidence of one report entry (rules 1 and 2 of section 6). Verification
 * only: status partial, a non-empty list, and every code `unverified_class`. Any other partial,
 * including one without a list (older reports), is incomplete. Changes the handler found but did
 * not store make a file incomplete whatever its status says.
 */
export function fileSignals(file: ReportFile): FileSignals {
  const s = file.semantic;
  if (!s || file.processing !== "diffed") return { completeness: null, generic: false };
  // Checked again here, whole (F177): a list that breaks any rule is no evidence, so it can't make
  // a partial file generic; the file reads as incomplete with no known reasons.
  const valid = validLimitations(s.limitations, s.status);
  const list = valid !== null && valid.length > 0 ? valid : null;
  if (s.status !== "partial" && s.eventsNotStored === 0) return { completeness: { state: "complete" }, generic: false };
  if (s.status === "partial" && s.eventsNotStored === 0 && list && list.every(l => l.code === "unverified_class")) {
    return { completeness: { state: "complete" }, generic: true };
  }
  return { completeness: { state: "incomplete", codes: list ? list.map(l => l.code) : null }, generic: false };
}

/** Why a file is incomplete, one phrase per reason; a list the report doesn't have reads as unknown. */
function incompleteWords(c: Extract<Completeness, { state: "incomplete" }>): string[] {
  if (c.codes === null) return ["the report does not say which parts were left out"];
  const reasons = c.codes.filter(code => code !== "unverified_class").map(code => LIMITATION_WORDING[code]);
  return reasons.length > 0 ? reasons : [LIMITATION_WORDING.unverified_class];
}

export const incompleteText = (c: Extract<Completeness, { state: "incomplete" }>): string => `Incomplete: ${new Intl.ListFormat("en").format(incompleteWords(c))}`;

/** The commit-level signals over the entries used for this revision's changed paths (rule 3). */
export interface CommitSignals {
  /** Compared, but incomplete. */
  incomplete: number;
  /** Complete except that the class is not yet verified. */
  generic: number;
  /** A handler failed, or the stored result is malformed. */
  failed: number;
  /** Not compared because of the report's limits, or content that could not be read. */
  notCompared: number;
  /** A handler exists, but does not read this file's format or type. */
  unsupported: number;
  /** No semantic comparison exists for this file type (code, text, images): their text diffs stand. */
  noHandler: number;
}

export function commitSignals(r: Extract<Reconciled, { state: "available" }>, changes: ChangedPath[]): CommitSignals {
  const out: CommitSignals = { incomplete: 0, generic: 0, failed: 0, notCompared: 0, unsupported: 0, noHandler: 0 };
  for (const c of changes) {
    const e = r.entry(c);
    if (e.state !== "matched") continue;
    const f = e.file;
    const sig = fileSignals(f);
    if (sig.completeness?.state === "incomplete") out.incomplete++;
    if (sig.generic) out.generic++;
    switch (f.code) {
      case "handler_threw": case "handler_error": case "malformed_output": out.failed++; break;
      case "file_limit": case "size_limit": case "size_unknown": case "download_limit": case "read_failed": case "no_content": out.notCompared++; break;
      case "handler_unsupported": out.unsupported++; break;
      case "no_handler": out.noHandler++; break;
      default: break;
    }
  }
  return out;
}

/** Whether anything compared or meant to be compared is missing: the commit then reads "Incomplete". */
export const commitIncomplete = (s: CommitSignals): boolean => s.incomplete + s.failed + s.notCompared + s.unsupported > 0;

/**
 * Why a revision's semantic account is incomplete, one phrase each, or [] when nothing is known to
 * be missing. Typed evidence only: per-file signals (each reason with its files; a file can have
 * several), the details' own completeness, a report that doesn't match the details, and a response
 * the API had to shorten.
 */
export function incompleteReasons(r: Extract<Reconciled, { state: "available" }>, detail: RevisionDetail): string[] {
  const signals = commitSignals(r, detail.changes);
  const mismatched = r.unmatched.length + r.disagreeing.length + r.absent.length > 0;
  const unsupported = new Map<UnreadableCode, number>(); // by reason (#77)
  const leftOut = new Map<string, number>();
  for (const c of detail.changes) {
    const e = r.entry(c);
    if (e.state !== "matched") continue;
    const { completeness } = fileSignals(e.file);
    if (completeness?.state === "incomplete") for (const why of new Set(incompleteWords(completeness))) leftOut.set(why, (leftOut.get(why) ?? 0) + 1);
    if (e.file.code !== "handler_unsupported") continue;
    const { before, after } = e.file.semantic?.unreadable ?? {};
    const code = after ?? before ?? "other";
    unsupported.set(code, (unsupported.get(code) ?? 0) + 1);
  }
  return [
    ...[...leftOut].sort((a, b) => b[1] - a[1]).map(([why, n]) => `${plural(n, "file")}: ${why}`),
    signals.failed > 0 ? `${plural(signals.failed, "file")} could not be read` : null,
    ...[...unsupported].map(([code, n]) => `${plural(n, "file was", "files were")} not compared (${UNREADABLE_WORDING[code].count})`),
    signals.notCompared > 0 ? `${plural(signals.notCompared, "file was", "files were")} not compared (limits or unreadable content)` : null,
    detail.incomplete ? "some changed entries could not be classified" : null,
    mismatched ? "the report and this revision's details don't fully match" : null,
    r.report.limited ? "the report was too long to send whole, so some details are left out or shortened" : null,
  ].filter((x): x is string => x !== null);
}

/**
 * A folder entry Lore lists beside the files in it (lore-client classify.ts: `<path>: directory
 * added` or `removed`). Fully accounted for by the files listed, so it says nothing to a reader:
 * in the three real game jam replays every warning was one of these, up to 157 in one revision.
 * An entry Lore could not account for is not one of these: it makes the list incomplete instead.
 */
export const isFolderNote = (warning: string): boolean => /: directory (?:added|removed)$/.test(warning);

/** A folder of which only the letter case of the name changed (issue #80): its files are listed as moved. */
const MOVED_FOLDER = /^(.+): directory moved from ./s;

/**
 * Warnings without the folder notes that the listed files account for: `isFolderNote`, and a moved
 * folder with a listed file in it. An empty folder that moved keeps its note: nothing else says it.
 */
export function withoutFolderNotes(warnings: readonly string[], changes: ReadonlyArray<Pick<ChangedPath, "path">>): string[] {
  const rest = warnings.filter(w => !isFolderNote(w));
  if (!rest.some(w => MOVED_FOLDER.test(w))) return rest;
  const folders = new Set<string>();
  for (const { path } of changes) for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) folders.add(path.slice(0, i));
  return rest.filter(w => { const moved = MOVED_FOLDER.exec(w); return !moved || !folders.has(moved[1]!); });
}

/** The report's warnings that the revision's own don't say already: the page shows those above it. */
export function reportWarnings(report: Pick<RevisionReport, "warnings">, detail: Pick<RevisionDetail, "warnings" | "changes">): string[] {
  const shown = new Set(detail.warnings);
  return withoutFolderNotes(report.warnings.filter(w => !shown.has(w)), detail.changes);
}

/** Some changed file was not, or not completely, compared: a short list of changes proves nothing. */
export const coverageIncomplete = (r: RevisionReport): boolean =>
  r.status === "partial" || r.coverage.partial + r.coverage.unsupported + r.coverage.error + r.coverage.limited > 0;

export const limitsText = (r: RevisionReport): string =>
  `${plural(r.coverage.limited, "file was", "files were")} not compared because of this report's limits (${plural(r.limits.maxHandledFiles, "file")}, ${formatSize(r.limits.maxFileBytes)} per file)`;

/** Names that mean the same thing in every shell, so that a copied command can't run anything else. */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * The generation command (section 9.1). The Lore URL and the store are placeholders: the
 * browser knows neither. A repository name that a shell could read as something else is
 * a placeholder too (`nameLeftOut`), because it is untrusted text that gets copied.
 */
export function generateCommand(repo: string, repositoryId: string, revision: string): { command: string; nameLeftOut: boolean } {
  const nameLeftOut = !PLAIN_NAME.test(repo);
  const command = `npm run lore -- report --url lore://<host>:<port>/${nameLeftOut ? "<repository>" : repo} --repository-id ${repositoryId} --revision ${revision} --store <reports directory>`;
  return { command, nameLeftOut };
}

// ---------------------------------------------------------------- events

/** Events listed before "Show all" (section 8). */
export const INITIAL_EVENTS = 200;
/** Events shown under a changed path before "Show all". */
export const PREVIEW_EVENTS = 10;

export interface EventGroup { key: string; title: string; graphId: string | null; events: SemanticEvent[] }

/**
 * Text markers, so that meaning never depends on colour: + and − for additions and removals, and a
 * dot for any other op, with its word for screen readers. Never an arrow or a tilde (owner
 * walkthrough, December 20): a change that can be shown is a previous and a new line instead.
 */
export function opMarker(op: string): { marker: string; word: string } {
  switch (op) {
    case "added": return { marker: "+", word: "added" };
    case "removed": return { marker: "−", word: "removed" };
    default: return { marker: "•", word: op };
  }
}

const BLACKBOARD_CLASS = "BlackboardData";

/** Whether a file's events read as a Blackboard's. The class is display text and can be missing from a cut response. */
function isBlackboard(semantic: SemanticDiff): boolean {
  if (semantic.assetClass !== null) return semantic.assetClass === BLACKBOARD_CLASS;
  return semantic.events.some(e => e.kind === "key" || e.kind === "blackboard");
}

/** The fixed groups, in the order they are shown; graph groups come after them, then "compiled" and "other". */
const FIXED_GROUPS = ["keys", "properties", "class", "variables", "components", "widgets", "animations", "graphs"] as const;
type FixedGroup = typeof FIXED_GROUPS[number] | "compiled" | "other";
const TITLES: Record<FixedGroup, string> = {
  keys: "Keys", properties: "Properties", class: "Class and defaults", variables: "Variables", components: "Components",
  widgets: "Widgets", animations: "Animations", graphs: "Graphs", compiled: "Compiled copy", other: "Other changes",
};

/** `section`: the first section id of the event's record, when it is known. */
function fixedGroup(kind: string, blackboard: boolean, section = ""): FixedGroup {
  // Widget Blueprints: what the compiled copy has differently, and the properties of a widget or an animation.
  if (section === "compiled") return "compiled";
  if (section.startsWith("widget:")) return "widgets";
  if (section.startsWith("animation:")) return "animations";
  switch (kind) {
    case "key": return "keys";
    case "blackboard": return "properties";
    case "asset": case "default": case "property": return blackboard ? "properties" : "class";
    case "blueprint": case "interface": return "class";
    case "variable": return "variables";
    case "component": return "components";
    case "widget": return "widgets";
    case "animation": return "animations";
    case "compiled": return "compiled";
    // A graph itself added, removed or renamed: such an event names no graph it is in.
    case "graph": return "graphs";
    default: return "other";
  }
}

const SHORT_ID = 8;

/**
 * The first `shown` events, grouped for reading (section 9.3). Within a group they keep the
 * differ's order. Graph groups are keyed by graph id and follow the differ's order of graphs;
 * a name that more than one graph has, or that is empty, is labelled with a short id.
 */
export function groupEvents(semantic: SemanticDiff, shown: number): EventGroup[] {
  return groupEventList(semantic, semantic.events.slice(0, shown));
}

/**
 * groupEvents over a chosen list of the file's events, in their order (the change view's Blueprint
 * rows). `section`: the first section id of an event's record, when it is known.
 */
export function groupEventList(semantic: SemanticDiff, list: SemanticEvent[], section?: (e: SemanticEvent) => string | undefined): EventGroup[] {
  const blackboard = isBlackboard(semantic);
  const fixed = new Map<FixedGroup, SemanticEvent[]>();
  const graphs = new Map<string, SemanticEvent[]>();
  const push = <K>(map: Map<K, SemanticEvent[]>, key: K, e: SemanticEvent) => {
    const list = map.get(key);
    if (list) list.push(e);
    else map.set(key, [e]);
  };
  // Names come from every event that was sent, so a label doesn't change with "Show all".
  const names = new Map<string, string>();
  for (const e of semantic.events) if (e.graph && !names.has(e.graph.id)) names.set(e.graph.id, e.graph.name);
  for (const e of list) {
    if (e.graph) push(graphs, e.graph.id, e);
    else push(fixed, fixedGroup(e.kind, blackboard, section?.(e)), e);
  }

  const sameName = new Map<string, number>();
  for (const name of names.values()) sameName.set(name, (sameName.get(name) ?? 0) + 1);
  const ids = [...names.keys()];
  const shortId = (id: string) => {
    let length = SHORT_ID;
    while (length < id.length && ids.some(other => other !== id && other.startsWith(id.slice(0, length)))) length += SHORT_ID;
    return id.slice(0, length);
  };
  const graphTitle = (id: string) => {
    const name = names.get(id)!;
    const repeated = sameName.get(name)! > 1;
    if (name === "") return `Graph without a name (id ${shortId(id)})`;
    return repeated ? `Graph ${name} (id ${shortId(id)})` : `Graph ${name}`;
  };

  const groups: EventGroup[] = [];
  const addFixed = (key: FixedGroup) => {
    const events = fixed.get(key);
    if (events) groups.push({ key, title: TITLES[key], graphId: null, events });
  };
  for (const key of FIXED_GROUPS) addFixed(key);
  for (const [id, events] of graphs) groups.push({ key: `graph:${id}`, title: graphTitle(id), graphId: id, events });
  addFixed("compiled");
  addFixed("other");
  return groups;
}

/** Graphs with changes of which no event was sent. */
export function graphsNotSent(semantic: SemanticDiff): number {
  const sent = new Set(semantic.events.flatMap(e => (e.graph ? [e.graph.id] : [])));
  return semantic.graphIds.filter(id => !sent.has(id)).length;
}

/** Warnings that say the same thing about different objects, counted once. */
export interface WarningGroup { message: string; objects: number; sides: string[] }

/** The differ's per-object warning shape: "before|after: <object path>: <message>". */
const OBJECT_WARNING = /^(before|after): (\S+): (.+)$/s;

/**
 * Groups a file's warnings by message for the short technical view; the full list stays
 * available. A warning of another shape is its own group. Order: first appearance.
 */
export function groupWarnings(warnings: string[]): WarningGroup[] {
  const groups = new Map<string, { message: string; objects: Set<string>; sides: Set<string> }>();
  for (const w of warnings) {
    const m = OBJECT_WARNING.exec(w);
    const message = m ? m[3]! : w;
    let g = groups.get(message);
    if (!g) groups.set(message, (g = { message, objects: new Set(), sides: new Set() }));
    g.objects.add(m ? m[2]! : w);
    if (m) g.sides.add(m[1]!);
  }
  return [...groups.values()].map(g => ({ message: g.message, objects: g.objects.size, sides: [...g.sides].sort((a, b) => (a === "before" ? -1 : b === "before" ? 1 : 0)) }));
}

/**
 * The headline's counts: change events of the entries used for this revision's changed paths,
 * and how many of those files have any. Unmatched and disagreeing entries are not used, and
 * files without events (not compared, added, unchanged) are not counted as changed.
 */
export function usedChanges(r: Extract<Reconciled, { state: "available" }>, changes: ChangedPath[]): { events: number; files: number } {
  let events = 0, files = 0;
  for (const c of changes) {
    const e = r.entry(c);
    const n = e.state === "matched" && e.file.semantic ? changesFound(e.file.semantic) : 0;
    events += n;
    if (n > 0) files++;
  }
  return { events, files };
}

// ---------------------------------------------------------------- text diffs

/** The two versions a text diff compares, or null when there is nothing to compare (section 9.5). */
export function textDiffSides(change: ChangedPath, base: string | null, revision: string): { before: { rev: string; path: string }; after: { rev: string; path: string } } | null {
  const offered: Record<ChangeKind, boolean> = { modified: true, moved: change.contentChanged, copied: change.contentChanged, added: false, removed: false };
  if (base === null || !offered[change.kind]) return null;
  return { before: { rev: base, path: change.previousPath ?? change.path }, after: { rev: revision, path: change.path } };
}
