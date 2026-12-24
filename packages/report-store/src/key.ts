/**
 * Report keys and where they live in the store
 * (docs/design/semantic-diff-integration.md, sections 4.1 and 5.7).
 *
 *   <root>/.locks/<server>-<repositoryId>-<revision>-<processorVersion>.lock
 *   <root>/.work/<generation>/
 *   <root>/<server>/<repositoryId>/<revision>/<processorVersion>.json
 *
 * Only pattern-checked ids ever become path segments: every function that builds a path or a
 * name checks its input first (F027), so a caller that skipped validation gets an
 * InvalidKeyError, not a path outside the store.
 */

/**
 * The generator's code-behaviour version (SD-8). Bump it, by hand, whenever a code change
 * could change a stored report for the same input and limit profile: handler behaviour,
 * classification, report shape or outcome codes. Limits are not part of it (they are
 * recorded in the envelope).
 */
export const PROCESSOR_VERSION = "15";

/**
 * Older processor versions whose stored reports the API may serve while no report of
 * PROCESSOR_VERSION exists for a revision, when `servableAsCurrent` holds for the report: then
 * its semantic content is what PROCESSOR_VERSION produces for the same input.
 *
 * - Version 3 only added optional Blueprint graph views
 *   (docs/design/blueprint-graph-visualization.md, section 5.9); its events are byte-identical
 *   to version 2's. A version-2 report has no views (`no_views_in_report`).
 * - Version 4 registers godot-diff (docs/godot-diff.md). It changes exactly one outcome: a
 *   changed `.tscn` / `.tres` file, `no_handler` before, is now compared. Everything else,
 *   Unreal included, is unchanged.
 * - Version 5 registers unity-diff (docs/unity-diff.md; Y-D10). It changes exactly one
 *   outcome: a changed `.unity` / `.prefab` / `.asset` / `.mat` file, `no_handler` before, is
 *   now compared. Everything else, Unreal and Godot included, is unchanged.
 * - Version 6 (G1.5 PR 1, docs/design/replay-findings-bulk-plan.md, section 8) fixes parsers.
 *   unity-diff reads a closing quote at column 0 and nested sequences, which failed the whole
 *   file before (`handler_error`), and a partial file with no listed change no longer says the
 *   bytes differ only in formatting. godot-diff decodes a TileMapLayer's `tile_map_data` into
 *   cells. Everything else, Unreal included, is unchanged; `servableAsCurrent` leaves out the
 *   reports with a file those changes concern.
 * - Version 7 (G1.5 PR 2, section 7.1) adds typed `limitations` to a semantic file's output and
 *   optional change `records` beside it. Every existing field keeps its value and meaning, so a
 *   version-6 report says what version 7 does, without those two (records state `legacy`).
 * - Version 8 (G1.5 PR 4a) has godot-diff compare `project.godot`. It changes exactly one
 *   outcome: a changed `project.godot`, `no_handler` before, is now compared. Everything else is
 *   unchanged, so `servableAsCurrent` leaves out only the reports with such a file.
 * - Version 9 (G1.5 PR 4b) registers unreal-config-diff (docs/unreal-config-diff.md). It changes
 *   exactly one outcome: a changed Unreal config file (CONFIG_INI_PATH), `no_handler` before, is
 *   now compared. Everything else is unchanged, so `servableAsCurrent` leaves out only the reports
 *   with such a file.
 * - Version 10 (G1.5 PR 4c) has unity-diff compare animation clips and animator controllers
 *   (docs/unity-diff.md). It changes two outcomes: a changed `.anim` / `.controller` file
 *   (UNITY_ANIMATION_PATH), `no_handler` before, is now compared; and any unity-diff file that
 *   holds an object of one of those classes (UNITY_ANIMATION_CLASSES), as its main object or as a
 *   subasset of a `.asset`, `.prefab` or scene, is compared and checked curve by curve and state
 *   by state rather than as whole lists, also when that object did not change (a malformed or
 *   repeated entry is now a partial cause). A stored result names only the class of a file's main
 *   object and counts its documents, so `unityAnimationExcluded` decides which older results
 *   cannot hold such an object.
 * - Version 11 (W5) has unity-diff compare the build's scene list scene by scene
 *   (docs/unity-diff.md, "Build scene list"): added, removed, reordered, enabled and disabled scenes,
 *   where version 10 gave one row with the whole list, cut at 200 characters. Everything else is
 *   unchanged, so `servableAsCurrent` leaves out only the reports with such a file
 *   (`buildScenesCompared`).
 * - Version 12 (issue #80) lists every file of a folder whose name changed only in letter case as
 *   moved, with its path before. Before, the files that had not changed otherwise were missing, and
 *   the rest had no previous path. Everything else is unchanged, so `servableAsCurrent` leaves out
 *   only the reports of revisions with such a folder (`folderMoved`).
 * - Version 13 (#78, #81) changes two outcomes of unity-diff: the six fields Unity writes on a
 *   stripped MonoBehaviour are compared instead of making the file partial, and an added or removed
 *   prefab override that sets a reference shows that reference as its value instead of an empty text.
 *   `servableAsCurrent` leaves out only the reports with such a file (`prefabPartsReworded`). It also
 *   adds the optional record field `parent`; a version-11 report without it says the same changes
 *   (the page lists its new objects apart instead of as one tree). A stripped object's changed type
 *   line is a row now; Unity never changes one, so no report is left out for it.
 * - Version 14 has uasset-diff tell three things differently (docs/format-support.md): an input pin
 *   that gained or lost its connection is one change between its default and what is linked to it;
 *   a Widget Blueprint's widgets and animations are matched by name, and its compiled copy lists only
 *   what it has differently; a generic result over its change limit keeps edits to existing objects
 *   first and says what kinds it left out. Everything else is unchanged, so `servableAsCurrent`
 *   leaves out only the reports with a file one of these may concern (`unrealToldDifferently`).
 * - Version 15 (#73, #77) cuts the two sides of a changed value that is too long to show whole
 *   around their first difference, and the two rows of an edited Unreal config entry likewise;
 *   version 11 cut each from its start, where two different values can read the same. It compares Unity's quality levels and Godot 3's script classes entry by
 *   entry instead of as one such value. And it stores why a file was not compared as a typed code
 *   (`result.unreadable`), which the API also reads from an older report's fixed sentence.
 *   Everything else is unchanged, so `servableAsCurrent` leaves out only the reports with such a
 *   value or list (`longValuesCompared`).
 */
export const COMPATIBLE_PROCESSOR_VERSIONS: readonly string[] = ["14", "13", "12", "11", "10", "9", "8", "7", "6", "5", "4", "3", "2"];

/**
 * Paths a handler added since the compatible versions takes: godot-diff's `.tscn` / `.tres`
 * (since version 4) and `project.godot` (since version 8, PROJECT_GODOT_PATH), unity-diff's
 * `.unity` / `.prefab` / `.asset` / `.mat` (since version 5); tests keep them in step with the
 * handlers. unreal-config-diff's paths (since version 9) are CONFIG_INI_PATH, apart because the
 * directory name is matched with its case. Not imported from the differs: the store does not depend on parsers. A version-4
 * report never has a `.tscn` / `.tres` `no_handler`, so that half only ever excludes version-3
 * and version-2 reports.
 */
export const HANDLED_SINCE_COMPATIBLE = /(?:\.(?:tscn|tres|unity|prefab|asset|mat)|(?:^|\/)project\.godot)$/i;

/** The path godot-diff takes since version 8. */
export const PROJECT_GODOT_PATH = /(?:^|\/)project\.godot$/i;

/** The paths unreal-config-diff takes since version 9: `.ini` under a directory named `Config` (that case). */
export const CONFIG_INI_PATH = /(?:^|\/)Config\/(?:[^/]+\/)*[^/]+\.[iI][nN][iI]$/;

/** The paths unity-diff takes since version 10: animation clips and animator controllers. */
export const UNITY_ANIMATION_PATH = /\.(?:anim|controller)$/i;

/**
 * unity-diff asset classes (`before.class` / `after.class`) that version 10 compares by curve,
 * key, event, parameter and state: a file's main object, or the label of a `.anim` / `.controller`.
 */
export const UNITY_ANIMATION_CLASSES: ReadonlySet<string> = new Set([
  "AnimationClip", "AnimatorController", "BlendTree", "AnimatorState", "AnimatorStateMachine", "AnimatorStateTransition", "AnimatorTransition",
]);

/** A file a version-10 handler compares that the given compatible version left `no_handler`. */
const newlyHandled = (f: CompatibleFile, version: string): boolean =>
  f.processing.code === "no_handler" && (UNITY_ANIMATION_PATH.test(f.path) || (version !== "9" && CONFIG_INI_PATH.test(f.path))
    || (version !== "9" && version !== "8" && PROJECT_GODOT_PATH.test(f.path)));

/** Extensions whose unity-diff `class` names the file, not its document (UnityModel.assetClass). */
const CLASS_BY_EXTENSION = /\.(?:unity|prefab|mat|anim|controller)$/i;

/**
 * Whether a stored unity-diff result shows, from its stored fields alone, that the file held no
 * object of an animation class on either side, so that version 10 says what it said (R60-1). Its
 * `before` / `after` record the class of the main object and the number of documents
 * (`documents`, since version 5); a subasset is not named. So a file is excluded only when:
 * - a side was not read (null): the reader is unchanged, so that side fails the same way and
 *   nothing is compared, whatever the other side holds; or
 * - each side held no document, or one document whose class is recorded (not named by the
 *   extension) and is not an animation class.
 * Anything else (several documents, a missing or unexpected field, no result) cannot be excluded,
 * and the report is regenerated rather than served (ES-6). Never read from display text.
 */
function unityAnimationExcluded(f: CompatibleFile): boolean {
  const output = isRecord(f.processing.output) ? f.processing.output : undefined;
  const result = output && isRecord(output.result) ? output.result : undefined;
  if (!result) return false;
  if (result.before === null || result.after === null) return true;
  const excluded = (side: unknown): boolean => {
    if (!isRecord(side) || typeof side.documents !== "number") return false;
    if (side.documents === 0) return true;
    return side.documents === 1 && typeof side.class === "string" && !UNITY_ANIMATION_CLASSES.has(side.class) && !CLASS_BY_EXTENSION.test(f.path);
  };
  return excluded(result.before) && excluded(result.after);
}

/** A unity-diff file that version 10 may compare differently (it may hold an animation object). */
const animationCompared = (f: CompatibleFile): boolean => f.processing.handler === "unity-diff" && !unityAnimationExcluded(f);

/** Unity's build settings file: the only file the editor writes an EditorBuildSettings object to, as its one object. */
const BUILD_SETTINGS_PATH = /(?:^|\/)EditorBuildSettings\.asset$/i;

/**
 * A unity-diff file with the build's scene list, which version 11 compares scene by scene: by its
 * path, or by the class of its main object on either side when it was saved under another name.
 */
function buildScenesCompared(f: CompatibleFile): boolean {
  if (f.processing.handler !== "unity-diff") return false;
  if (BUILD_SETTINGS_PATH.test(f.path)) return true;
  const output = isRecord(f.processing.output) ? f.processing.output : undefined;
  const result = output && isRecord(output.result) ? output.result : undefined;
  return [result?.before, result?.after].some(side => isRecord(side) && side.class === "EditorBuildSettings");
}

/**
 * A report of a revision in which Lore lists a folder as moved: only the case of its name changed
 * (packages/lore-client/src/classify.ts), and an older report misses files in it. The folder's own
 * entry in the report's `warnings` is the one trace that the older versions kept. LoreHub writes
 * it (never a handler or Lore), all versions in these words, and stored reports never cut it. A
 * path that happens to contain the words only costs a new report.
 */
const folderMoved = (warnings: readonly string[] | undefined): boolean => warnings?.some(w => w.includes(": directory moved from ")) ?? false;

/**
 * A unity-diff file that version 13 reports differently, by its stored fields alone:
 * - partial because of a placeholder's fields (a stripped MonoBehaviour's are compared now), or
 *   partial without the typed limitations that would tell (before version 7); or
 * - with a prefab override added or removed whose value is empty: if it sets a reference, that is its
 *   value now. One that sets neither says the same, but these fields cannot tell the two apart.
 */
function prefabPartsReworded(f: CompatibleFile): boolean {
  const output = f.processing.handler === "unity-diff" && isRecord(f.processing.output) ? f.processing.output : undefined;
  if (output?.status === "partial" && !(Array.isArray(output.limitations) && output.limitations.every(l => isRecord(l) && l.code !== "placeholder_unrecognized"))) return true;
  const result = output && isRecord(output.result) ? output.result : undefined;
  const changes = Array.isArray(result?.changes) ? (result.changes as unknown[]) : [];
  return changes.some(c => isRecord(c) && c.kind === "override" && (c.op === "added" ? c.after : c.op === "removed" ? c.before : undefined) === '""');
}

/** Changes of a Widget Blueprint's own widgets, animations and their variables' ids, by property name. */
const WIDGET_PROPERTY = /^(?:WidgetTree|Animations|WidgetVariableNameToGuidMap)(?:[.[]|$)/;

/** The compiled copy of the widgets and animations ("<name>_INST", "WidgetAnimation_<n>"): objects of the generated class, by path. */
const COMPILED_WIDGET_OBJECT = /(?:_C\.WidgetTree|_C\.WidgetAnimation_\d+|_INST)(?:\.|$)/;

/**
 * A uasset-diff file that version 14 may tell differently, by its stored events:
 * - it did not keep every change it found (`omittedChanges`): version 14 keeps other ones;
 * - a Blueprint with a changed link or pin default, or with a node that came or went with links: an
 *   input of another node may have changed what it uses, which older versions told as a default,
 *   as a removed link or not at all;
 * - a Widget Blueprint with a change in its widgets or animations, or in their compiled copy;
 * - a Blueprint that was not read in full: nothing says which links it could not compare.
 * Besides the first, nothing changes for a generic result (only these have `coverage`), nor for one
 * whose sides are of different classes: their contents were not compared.
 */
function unrealToldDifferently(f: CompatibleFile): boolean {
  if (f.processing.handler !== "uasset-diff") return false;
  const output = isRecord(f.processing.output) ? f.processing.output : undefined;
  const result = output && isRecord(output.result) ? output.result : undefined;
  if (!result) return false;
  if (typeof result.omittedChanges === "number" && result.omittedChanges > 0) return true;
  if (result.coverage !== undefined) return false;
  const changes = (Array.isArray(result.changes) ? result.changes : []).filter(isRecord);
  if (output!.status === "partial" && !changes.some(e => e.kind === "asset")) return true;
  return changes.some(e => {
    if (e.kind === "link" || (e.kind === "pin" && e.field === "default")) return true;
    if (e.kind === "node" && e.op !== "changed" && e.links !== 0) return true;
    const owner = isRecord(e.owner) ? e.owner : undefined;
    if (owner?.kind === "blueprint" && WIDGET_PROPERTY.test(String(e.name))) return true;
    return COMPILED_WIDGET_OBJECT.test(String(e.kind === "object" ? e.id : owner?.kind === "object" ? owner.id : ""));
  });
}

/** The lists version 15 compares entry by entry, by the field of the one change each was before. */
const LISTS_BY_ENTRY: Readonly<Record<string, string>> = { "unity-diff": "m_QualitySettings", "godot-diff": "_global_script_classes" };

/** Version 15 still cuts two long values from their start when they first differ at most this far in (NEAR_START in each differ). */
const CUT_FROM_START = 100;

/** The shortest value in a change that may be a cut one; a record says so itself (`cut`). */
const CUT_TEXT = 199;

/** The value in a config entry's stored text, `+Key=value`. */
const entryValue = (text: unknown): string => String(text).slice(String(text).indexOf("=") + 1);

/**
 * Whether version 15 shows one of the file's changed values otherwise: one of the lists above, or
 * two sides, at least one of them shortened, whose stored texts have more than their first 100
 * characters in common, once both are quoted if one is. The two sides can also be an Unreal config
 * entry that was removed and the one added right after it. Read from the stored values only: the
 * ones of the changes, but for uasset-diff, which keeps them there as decoded, and the ones of the
 * records.
 */
function longValuesCompared(f: CompatibleFile): boolean {
  const output = isRecord(f.processing.output) ? f.processing.output : undefined;
  const result = output && isRecord(output.result) ? output.result : undefined;
  const list = f.processing.handler === undefined ? undefined : LISTS_BY_ENTRY[f.processing.handler];
  const alike = (a: string, b: string): boolean => {
    let same = 0;
    while (same <= CUT_FROM_START && same < a.length && a[same] === b[same]) same++;
    return same > CUT_FROM_START;
  };
  const cutElsewhere = (a: string, b: string): boolean => alike(a, b) || alike(JSON.stringify(a), b) || alike(a, JSON.stringify(b));
  const long = (a: string, b: string): boolean => Math.max(a.length, b.length) >= CUT_TEXT && cutElsewhere(a, b);
  if (f.processing.handler !== "uasset-diff" && Array.isArray(result?.changes)) {
    let removed: Record<string, unknown> | undefined; // the config entry the row before says was removed
    for (const c of result.changes as unknown[]) {
      if (!isRecord(c)) continue;
      if (c.op === "added" && removed && c.field === removed.field && c.target === removed.target && long(entryValue(removed.before), entryValue(c.after))) return true;
      removed = f.processing.handler === "unreal-config-diff" && c.kind === "entry" && c.op === "removed" ? c : undefined;
      if (typeof c.before !== "string" || typeof c.after !== "string") continue;
      if (list !== undefined && c.field === list) return true;
      if (long(c.before, c.after)) return true;
    }
    // The change limit left out what followed: perhaps the entry this one became.
    if (removed && output?.status === "partial" && entryValue(removed.before).length >= CUT_TEXT) return true;
  }
  return Array.isArray(f.records) && (f.records as unknown[]).some(r => isRecord(r) && isRecord(r.before) && isRecord(r.after)
    && (r.before.cut === true || r.after.cut === true) && cutElsewhere(String(r.before.text), String(r.after.text)));
}

/** A stored file, as far as `servableAsCurrent` reads it. */
export interface CompatibleFile {
  path: string;
  processing: { code?: string; handler?: string; output?: unknown };
  records?: unknown;
}

/**
 * Whether a report of compatible older version `version` says what PROCESSOR_VERSION would. None
 * does with a long value or list that version 15 shows otherwise (`longValuesCompared`); besides
 * that, a version-14 report does. No older one
 * does with an Unreal file that version 14 may tell differently (`unrealToldDifferently`); besides
 * that, a version-13 report does. No older one does with a file whose placeholders or overrides
 * version 13 reports differently (`prefabPartsReworded`); besides that, a version-12 report does. No
 * older one does with a folder that moved (version 12, `folderMoved`); besides that, a version-11
 * report does. No older one does with a compared build scene list (version 11); besides that, a
 * version-10 report does. No
 * report of version 9 or older does when it left a changed `.anim` / `.controller` file
 * `no_handler`, or has a unity-diff file that its stored fields cannot show to be free of
 * animation objects (`unityAnimationExcluded`; version 10). Besides that, a
 * version-9 report does. A version-8 report does unless it left a changed Unreal config file `no_handler` (version 9
 * compares it). A version-7 or version-6 report does unless it left such a file or a changed
 * `project.godot` `no_handler` (version 8 compares it; version 7 only added limitations and
 * records, which a version-6 report reads as absent). An older one does not when it has a file that:
 * - it left `no_handler`, and a newer handler now takes (versions 4 and 5);
 * - unity-diff failed (`handler_error`): version 6 reads quoted values closed at column 0 and
 *   nested sequences, which failed whole files before;
 * - unity-diff compared as partial with no change: version 6 words that line differently;
 * - godot-diff reported a change to `tile_map_data`, or did not keep every change it found
 *   (`omittedChanges`), so one may be among those not kept: version 6 decodes it into cells.
 * These are read from stored fields (handler, code, status, change fields), never from text; the
 * moved folder is the exception that `folderMoved` explains.
 * A unity-diff result that version 5 did produce is otherwise what version 6 produces: version 6
 * compares by position only nested sequences in the compact form, which failed whole files in
 * version 5 (`handler_error` above); flow and indented nested sequences are compared whole, as
 * in version 5 (F167).
 * Otherwise the report is not served in place of the current version's, and the page shows
 * that a report of another version exists (regeneration needed, ES-6); nothing is regenerated
 * automatically.
 */
export function servableAsCurrent(report: { files: CompatibleFile[]; warnings?: readonly string[] }, version: string): boolean {
  if (report.files.some(longValuesCompared)) return false;
  if (version === "14") return true;
  if (report.files.some(unrealToldDifferently)) return false;
  if (version === "13") return true;
  if (report.files.some(prefabPartsReworded)) return false;
  if (version === "12") return true;
  if (folderMoved(report.warnings)) return false;
  if (version === "11") return true;
  if (report.files.some(buildScenesCompared)) return false;
  if (version === "10") return true;
  if (["9", "8", "7", "6"].includes(version)) return !report.files.some(f => newlyHandled(f, version) || animationCompared(f));
  return !report.files.some(f => {
    const p = f.processing;
    if (p.code === "no_handler") return HANDLED_SINCE_COMPATIBLE.test(f.path) || CONFIG_INI_PATH.test(f.path) || UNITY_ANIMATION_PATH.test(f.path);
    if (animationCompared(f)) return true;
    const output = isRecord(p.output) ? p.output : undefined;
    const result = output && isRecord(output.result) ? output.result : undefined;
    const changes = result && Array.isArray(result.changes) ? (result.changes as unknown[]) : undefined;
    if (p.handler === "unity-diff") return p.code === "handler_error" || (output?.status === "partial" && changes?.length === 0);
    if (p.handler === "godot-diff") {
      if (typeof result?.omittedChanges === "number" && result.omittedChanges > 0) return true;
      return changes?.some(c => isRecord(c) && c.field === "tile_map_data") ?? false;
    }
    return false;
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const STORED_REPORT_SCHEMA = "lorehub.stored-report/v1";

/** The largest stored report (section 8): the generator publishes nothing larger, the API reads nothing larger. */
export const MAX_STORED_BYTES = 16 * 1024 * 1024;

export const PATTERNS = {
  server: /^[0-9a-f]{16}$/,
  repositoryId: /^[0-9a-f]{32}$/,
  revision: /^[0-9a-f]{64}$/,
  processorVersion: /^[1-9][0-9]{0,5}$/,
  generation: /^[0-9a-f]{32}$/,
} as const;

export interface ReportKey {
  /** serverKey(canonical server URL): 16 hex. */
  server: string;
  /** Lore repository id: 32 hex. */
  repositoryId: string;
  /** Full revision hash: 64 hex. */
  revision: string;
  processorVersion: string;
}

export function isReportKey(key: unknown): key is ReportKey {
  if (!key || typeof key !== "object") return false;
  const k = key as Record<string, unknown>;
  return (["server", "repositoryId", "revision", "processorVersion"] as const)
    .every(f => typeof k[f] === "string" && PATTERNS[f].test(k[f] as string));
}

/** A key, generation id or directory segment that is not of the fixed form. Nothing was touched. */
export class InvalidKeyError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidKeyError";
  }
}

export function checkKey(key: ReportKey): void {
  if (!isReportKey(key)) throw new InvalidKeyError("not a valid report key");
}

export function isGeneration(generation: unknown): generation is string {
  return typeof generation === "string" && PATTERNS.generation.test(generation);
}

export function checkGeneration(generation: string): void {
  if (!isGeneration(generation)) throw new InvalidKeyError("not a valid generation id");
}

/** Directory segments below the root that hold the key's report. */
export function keyDirSegments(key: ReportKey): string[] {
  checkKey(key);
  return [key.server, key.repositoryId, key.revision];
}
export function reportFileName(key: ReportKey): string {
  checkKey(key);
  return `${key.processorVersion}.json`;
}
export function lockFileName(key: ReportKey): string {
  checkKey(key);
  return `${key.server}-${key.repositoryId}-${key.revision}-${key.processorVersion}.lock`;
}
export const LOCKS_DIR = ".locks";
export const WORK_DIR = ".work";

/**
 * Checks that `segments` is one of the store's directories: nothing (the root), `.locks`,
 * `.work[/<generation>]`, or `<server>[/<repositoryId>[/<revision>]]`.
 */
export function checkSegments(segments: readonly string[]): void {
  const matches = (pattern: RegExp, s: unknown) => typeof s === "string" && pattern.test(s);
  const ok = Array.isArray(segments) && (
    segments.length === 0
    || (segments[0] === LOCKS_DIR && segments.length === 1)
    || (segments[0] === WORK_DIR && (segments.length === 1 || (segments.length === 2 && isGeneration(segments[1]))))
    || (segments.length <= 3 && [...segments].every((s, i) => matches([PATTERNS.server, PATTERNS.repositoryId, PATTERNS.revision][i], s))));
  if (!ok) throw new InvalidKeyError("not a directory of the report store");
}
