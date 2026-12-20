/**
 * Generated and local files on the revision page (UI improvement 1; roadmap "Reduce
 * generated-file noise"). Pure: no DOM, no React, no report.
 *
 * A changed path is classed as generated or local only by its path, and only conservatively:
 * - an engine's own cache or per-machine folder (Unity `Library/`, Unreal `Saved/`, Godot
 *   `.godot/` …) counts only directly under a folder that this revision's own changed paths show
 *   to be a project of that engine (`ProjectSettings/`, a `.uproject`, `project.godot` …). A
 *   folder that merely has the same name in another kind of project is a source folder;
 * - a few folders and files are unambiguous wherever they are (`.godot/`, `DerivedDataCache/`,
 *   Visual Studio's `.vs/`, `.DS_Store`);
 * - a source file moved into such a folder stays a source change (`movedInto` says where it went);
 * - nothing else: config files, binaries, metadata and sidecars (`.meta`, `.import`, `.uid`)
 *   are source, as are build outputs a team may commit on purpose (`Binaries/`, `Builds/`).
 *
 * A classed file stays a changed file: listed, counted, openable, with its warnings. The class
 * says only where the file sits, never what its change means.
 */
import type { ChangedPath } from "@lorehub/api-types";

export type Engine = "unity" | "unreal" | "godot";
export type GeneratedKind = "generated" | "local";

export interface Generated {
  kind: GeneratedKind;
  /** Stable id of the rule that matched (tests, aggregate checks). */
  rule: string;
  /** Why, in words, for a tooltip: where the file sits, not what its change means. */
  reason: string;
}

interface DirRule { dir: string; kind: GeneratedKind; reason: string }

/** An engine's own folders directly under a project root of that engine. */
const ENGINE_DIRS: Record<Engine, DirRule[]> = {
  unity: [
    { dir: "Library", kind: "generated", reason: "Unity's Library folder: an import cache Unity rebuilds from Assets" },
    { dir: "Temp", kind: "generated", reason: "Unity's Temp folder: temporary files of a running editor" },
    { dir: "obj", kind: "generated", reason: "Unity's obj folder: intermediate script build output" },
    { dir: "Logs", kind: "local", reason: "Unity's Logs folder: editor logs from one machine" },
    { dir: "UserSettings", kind: "local", reason: "Unity's UserSettings folder: one user's editor settings" },
    { dir: "MemoryCaptures", kind: "local", reason: "Unity's MemoryCaptures folder: profiler captures from one machine" },
  ],
  unreal: [
    { dir: "Saved", kind: "local", reason: "Unreal's Saved folder: per-machine settings, logs, autosaves and crash reports" },
    { dir: "Intermediate", kind: "generated", reason: "Unreal's Intermediate folder: build and editor intermediates" },
    { dir: "DerivedDataCache", kind: "generated", reason: "Unreal's DerivedDataCache folder: a cache the editor rebuilds" },
  ],
  godot: [
    { dir: ".godot", kind: "generated", reason: "Godot's .godot folder: the editor's import cache and project state" },
    { dir: ".import", kind: "generated", reason: "Godot 3's .import folder: an import cache" },
    { dir: ".mono", kind: "generated", reason: "Godot 3's .mono folder: C# build output" },
  ],
};

/**
 * Paths that show a folder (`root`, possibly empty) to be a project of an engine. Each pattern's
 * first group is the root with its trailing slash. `strong`: a file only that engine writes
 * (`.uproject`, `project.godot`, a `.unity` scene …). Weak evidence is a name another kind of
 * project could also have (`Config/Default*.ini`, `ProjectSettings/*.asset`, a `.meta` file);
 * it counts only when no other engine's evidence is at, above or below the same root (F2 of the
 * PR #61 review).
 */
const EVIDENCE: Record<Engine, Array<{ re: RegExp; strong: boolean }>> = {
  unity: [
    { re: /^((?:[^/]+\/)*?)ProjectSettings\/ProjectVersion\.txt$/, strong: true },
    { re: /^((?:[^/]+\/)*?)Assets\/(?:[^/]+\/)*[^/]+\.(?:unity|prefab)$/, strong: true },
    { re: /^((?:[^/]+\/)*?)ProjectSettings\/[^/]+\.asset$/, strong: false },
    { re: /^((?:[^/]+\/)*?)Packages\/manifest\.json$/, strong: false },
    { re: /^((?:[^/]+\/)*?)Assets\/(?:[^/]+\/)*[^/]+\.meta$/, strong: false },
  ],
  unreal: [
    { re: /^((?:[^/]+\/)*?)[^/]+\.uproject$/, strong: true },
    { re: /^((?:[^/]+\/)*?)Content\/(?:[^/]+\/)*[^/]+\.(?:uasset|umap)$/, strong: true },
    { re: /^((?:[^/]+\/)*?)Source\/(?:[^/]+\/)*[^/]+\.(?:Build|Target)\.cs$/, strong: true },
    // Unreal writes one per machine and platform (`WindowsEditor`, `LinuxEditor` …).
    { re: /^((?:[^/]+\/)*?)Saved\/Config\/[^/]+\/[^/]+\.ini$/, strong: true },
    { re: /^((?:[^/]+\/)*?)DerivedDataCache\//, strong: true },
    { re: /^((?:[^/]+\/)*?)Config\/Default[^/]*\.ini$/, strong: false },
  ],
  godot: [
    { re: /^((?:[^/]+\/)*?)project\.godot$/, strong: true },
    { re: /^((?:[^/]+\/)*?)\.godot\//, strong: true },
  ],
};

/**
 * Self-evident: classed wherever they are, without other evidence: folders named after their
 * engine or tool, and files only an operating system writes.
 */
const ANYWHERE: Array<{ re: RegExp; rule: string; kind: GeneratedKind; reason: string }> = [
  { re: /(?:^|\/)\.godot\//, rule: "godot:.godot", kind: "generated", reason: ENGINE_DIRS.godot[0]!.reason },
  { re: /(?:^|\/)DerivedDataCache\//, rule: "unreal:DerivedDataCache", kind: "generated", reason: ENGINE_DIRS.unreal[2]!.reason },
  { re: /(?:^|\/)\.vs\//, rule: "any:.vs", kind: "local", reason: "Visual Studio's .vs folder: one user's IDE state" },
  { re: /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/, rule: "any:os", kind: "local", reason: "A folder view file written by the operating system" },
];

const ENGINES: Engine[] = ["unity", "unreal", "godot"];

/** One root is the other or contains it. */
const related = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/**
 * The project roots of each engine that these paths show, as prefixes with a trailing slash ("" for
 * the top). Conservative where engines disagree:
 * - weak evidence for a root is dropped when another engine has any evidence at a related root
 *   (the same folder, one above it or one inside it);
 * - strong evidence of two engines at the same root cancels both.
 * Strong evidence at different roots (an Unreal project inside a Godot repository's sub-folder)
 * stands: each folder rule applies only directly under its own root.
 */
export function engineRoots(paths: Iterable<string>): Record<Engine, Set<string>> {
  const found: Record<Engine, Map<string, boolean>> = { unity: new Map(), unreal: new Map(), godot: new Map() };
  for (const path of paths) {
    for (const engine of ENGINES) {
      for (const { re, strong } of EVIDENCE[engine]) {
        const m = re.exec(path);
        if (m) found[engine].set(m[1]!, (found[engine].get(m[1]!) ?? false) || strong);
      }
    }
  }
  const roots: Record<Engine, Set<string>> = { unity: new Set(), unreal: new Set(), godot: new Set() };
  for (const engine of ENGINES) {
    const others = ENGINES.filter(e => e !== engine);
    for (const [root, strong] of found[engine]) {
      const conflict = strong
        ? others.some(e => found[e].get(root) === true)
        : others.some(e => [...found[e].keys()].some(r => related(r, root)));
      if (!conflict) roots[engine].add(root);
    }
  }
  return roots;
}

/** The class of one path under the given roots, or null for a source file. */
export function classifyPath(path: string, roots: Record<Engine, Set<string>>): Generated | null {
  for (const a of ANYWHERE) if (a.re.test(path)) return { kind: a.kind, rule: a.rule, reason: a.reason };
  for (const engine of ENGINES) {
    for (const root of roots[engine]) {
      if (!path.startsWith(root)) continue;
      const rest = path.slice(root.length);
      const slash = rest.indexOf("/");
      if (slash < 0) continue; // a file directly in the root is never one of these folders
      const dir = rest.slice(0, slash);
      const rule = ENGINE_DIRS[engine].find(r => r.dir === dir);
      if (rule) return { kind: rule.kind, rule: `${engine}:${dir}`, reason: rule.reason };
    }
  }
  return null;
}

/** What the page makes of one changed path. */
export interface PathClass {
  /** Its class, or null for a source file. */
  generated: Generated | null;
  /**
   * A source file moved into a generated or local folder: the class of its new place. Such a move
   * stays a source change (F1 of the PR #61 review): the file is gone from where the project
   * keeps its sources. A copy leaves the source where it was, so a copy takes the class of its new
   * path like any other path.
   */
  movedInto: Generated | null;
}

/**
 * The class of each changed path, in order. Evidence comes from every path of the revision, before
 * and after a move, so a revision that changes only cache files of an otherwise unseen project
 * leaves them as source (the conservative side).
 */
export function classifyPaths(changes: ReadonlyArray<Pick<ChangedPath, "kind" | "path" | "previousPath">>): PathClass[] {
  const roots = engineRoots(changes.flatMap(c => (c.previousPath !== undefined ? [c.path, c.previousPath] : [c.path])));
  return changes.map(c => {
    const generated = classifyPath(c.path, roots);
    if (generated && c.kind === "moved" && c.previousPath !== undefined && classifyPath(c.previousPath, roots) === null) {
      return { generated: null, movedInto: generated };
    }
    return { generated, movedInto: null };
  });
}

/** The class of each changed path (`classifyPaths` without the move detail). */
export const classifyChanges = (changes: ReadonlyArray<Pick<ChangedPath, "kind" | "path" | "previousPath">>): Array<Generated | null> =>
  classifyPaths(changes).map(c => c.generated);

export const GENERATED_WORD: Record<GeneratedKind, string> = { generated: "Generated", local: "Local" };
