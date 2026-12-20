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
 *   Unreal's per-platform `Saved/Config/<platform>/*.ini`, Visual Studio's `.vs/`, `.DS_Store`);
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
 * first group is the root with its trailing slash. Only files no other kind of project has.
 */
const EVIDENCE: Record<Engine, RegExp[]> = {
  unity: [
    /^((?:[^/]+\/)*?)ProjectSettings\/ProjectVersion\.txt$/,
    /^((?:[^/]+\/)*?)ProjectSettings\/[^/]+\.asset$/,
    /^((?:[^/]+\/)*?)Packages\/manifest\.json$/,
    /^((?:[^/]+\/)*?)Assets\/(?:[^/]+\/)*[^/]+\.(?:meta|unity|prefab)$/,
  ],
  unreal: [
    /^((?:[^/]+\/)*?)[^/]+\.uproject$/,
    /^((?:[^/]+\/)*?)Content\/(?:[^/]+\/)*[^/]+\.(?:uasset|umap)$/,
    /^((?:[^/]+\/)*?)Config\/Default[^/]*\.ini$/,
    /^((?:[^/]+\/)*?)Source\/(?:[^/]+\/)*[^/]+\.(?:Build|Target)\.cs$/,
    /^((?:[^/]+\/)*?)Saved\/Config\/[^/]+\/[^/]+\.ini$/,
    /^((?:[^/]+\/)*?)DerivedDataCache\//,
  ],
  godot: [
    /^((?:[^/]+\/)*?)project\.godot$/,
    /^((?:[^/]+\/)*?)\.godot\//,
  ],
};

/**
 * Self-evident: classed wherever they are, without other evidence. `.godot/` and
 * `DerivedDataCache/` are engine names; Unreal writes `Saved/Config/<platform>/<name>.ini` for
 * each machine (`WindowsEditor`, `LinuxEditor` …), and no other engine uses that shape.
 */
const ANYWHERE: Array<{ re: RegExp; rule: string; kind: GeneratedKind; reason: string }> = [
  { re: /(?:^|\/)\.godot\//, rule: "godot:.godot", kind: "generated", reason: ENGINE_DIRS.godot[0]!.reason },
  { re: /(?:^|\/)DerivedDataCache\//, rule: "unreal:DerivedDataCache", kind: "generated", reason: ENGINE_DIRS.unreal[2]!.reason },
  { re: /(?:^|\/)Saved\/Config\/[^/]+\/[^/]+\.ini$/, rule: "unreal:Saved", kind: "local", reason: ENGINE_DIRS.unreal[0]!.reason },
  { re: /(?:^|\/)\.vs\//, rule: "any:.vs", kind: "local", reason: "Visual Studio's .vs folder: one user's IDE state" },
  { re: /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/, rule: "any:os", kind: "local", reason: "A folder view file written by the operating system" },
];

/** The project roots of each engine that these paths show, as prefixes with a trailing slash ("" for the top). */
export function engineRoots(paths: Iterable<string>): Record<Engine, Set<string>> {
  const roots: Record<Engine, Set<string>> = { unity: new Set(), unreal: new Set(), godot: new Set() };
  for (const path of paths) {
    for (const engine of Object.keys(EVIDENCE) as Engine[]) {
      for (const re of EVIDENCE[engine]) {
        const m = re.exec(path);
        if (m) roots[engine].add(m[1]!);
      }
    }
  }
  return roots;
}

/** The class of one path under the given roots, or null for a source file. */
export function classifyPath(path: string, roots: Record<Engine, Set<string>>): Generated | null {
  for (const a of ANYWHERE) if (a.re.test(path)) return { kind: a.kind, rule: a.rule, reason: a.reason };
  for (const engine of Object.keys(ENGINE_DIRS) as Engine[]) {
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

/**
 * The class of each changed path, in order. Evidence comes from every path of the revision, before
 * and after a move, so a revision that changes only cache files of an otherwise unseen project
 * leaves them as source (the conservative side).
 */
export function classifyChanges(changes: ReadonlyArray<Pick<ChangedPath, "path" | "previousPath">>): Array<Generated | null> {
  const roots = engineRoots(changes.flatMap(c => (c.previousPath !== undefined ? [c.path, c.previousPath] : [c.path])));
  return changes.map(c => classifyPath(c.path, roots));
}

export const GENERATED_WORD: Record<GeneratedKind, string> = { generated: "Generated", local: "Local" };
