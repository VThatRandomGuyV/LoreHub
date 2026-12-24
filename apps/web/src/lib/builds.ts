/**
 * Words and rules for game builds (docs/builds.md, "Builds in the browser"). Pure: no React.
 *
 * Engines and platforms are the API's own strings. One that isn't named here is shown as it is,
 * and nothing assumes what kind of game a package holds: it is a ZIP for its platform.
 */
import type { BuildChanges, BuildTarget, BuildTargetChange, GameBuild, RepositoryBuilds } from "@lorehub/api-types";
import { formatSize } from "./format.ts";
import { isValidPath } from "./routes.ts";

const ENGINES: Record<string, string> = { godot: "Godot", unity: "Unity", unreal: "Unreal Engine" };
const SYSTEMS: Record<string, string> = { windows: "Windows", linux: "Linux", macos: "macOS", web: "Web" };

/** `windows-x86_64` is Windows: LoreHub builds one architecture of each system. */
export const platformName = (platform: string): string => SYSTEMS[platform.split("-", 1)[0]!] ?? platform;
export const engineName = (engine: string): string => ENGINES[engine] ?? engine;

type Named = Pick<BuildTarget, "name" | "platform">;
type Made = Pick<BuildTarget, "platform" | "engine" | "engineVersion">;
/** The operator's name for a target; one that got none is called by its platform. */
export const targetName = ({ name, platform }: Named): string => (name === platform ? platformName(platform) : name);
/** What a target's name leaves open: its platform, unless that is the name, and the engine. */
export const targetDetail = (t: Named & Made): string =>
  targetName(t) === platformName(t.platform) ? `${engineName(t.engine)} ${t.engineVersion}` : madeWith(t);
/** A platform and an engine: of a target what it builds now, of a build what its package is for. */
export const madeWith = (m: Made): string => `${platformName(m.platform)} · ${engineName(m.engine)} ${m.engineVersion}`;
/** A build under a target's name, with the platform and engine it was built with, whatever the target is now. */
export const madeFor = (b: GameBuild, name = b.targetName): Named & Made => ({ name, platform: b.platform, engine: b.engine, engineVersion: b.engineVersion });
/** For a build with `earlierSettings`: what its target builds now, as far as the names tell. */
export const earlierNote = (b: GameBuild, target: BuildTarget): string =>
  `Made with this target's earlier settings${madeWith(b) === madeWith(target) ? ", which have changed since." : `. It now builds ${madeWith(target)}.`}`;

export const isActiveBuild = (b: GameBuild): boolean => b.state === "queued" || b.state === "running";
/** Its package is on the server; whether it can be downloaded is the installation's setting. */
export const hasPackage = (b: GameBuild): boolean => b.package?.state === "available";
/** Whether building the same revision again could give the reader something they don't have. */
export const canRepeat = (b: GameBuild): boolean => !isActiveBuild(b) && !hasPackage(b);
/** What building its revision again is called: with other settings it isn't the same build. */
export const repeatLabel = (b: GameBuild): string => (b.earlierSettings ? "Build with current settings" : "Build again");

const PHASES: Record<string, string> = { checkout: "getting the files", import: "importing", export: "exporting", package: "packing", upload: "storing the package" };

export type Tone = "success" | "danger" | "running" | "waiting" | "ended";

/** A build's state in a few words. */
export function buildStatus(b: GameBuild): { tone: Tone; text: string } {
  switch (b.state) {
    case "queued": return { tone: "waiting", text: b.waiting === "no_builder" ? "Waiting for a builder" : "Waiting to start" };
    case "running": return { tone: "running", text: b.cancelRequested ? "Stopping" : b.phase === null ? "Building" : `Building: ${PHASES[b.phase] ?? b.phase}` };
    case "succeeded": return { tone: "success", text: "Succeeded" };
    case "failed": return { tone: "danger", text: "Failed" };
    case "cancelled": return { tone: "ended", text: "Cancelled" };
    case "skipped": return { tone: "ended", text: "Skipped" };
  }
}

/** What a reader can't see for themselves about a build that waits. */
export const waitingNote = (b: GameBuild): string | null =>
  b.waiting === "no_builder" ? "No connected builder has this engine version and may build this repository. If this stays so, tell your LoreHub administrator."
    : b.waiting === "queued" ? "It starts as soon as a builder is free." : null;

/** Why there is no download, or null when there is one. */
export function packageNote(b: GameBuild, downloads: boolean): string | null {
  switch (b.package?.state) {
    case undefined: return null;
    case "expired": return "Package expired";
    case "missing": return "Package file missing";
    case "available": return downloads ? null : "Downloads are off";
  }
}
export const PACKAGE_HINTS = {
  expired: "It was removed to make room for newer packages. Building the revision again makes a new one.",
  missing: "The build succeeded, but its file is not on the server. Tell your LoreHub administrator.",
} as const;
export const DOWNLOADS_OFF = "Downloads in the browser are turned off on this LoreHub. An administrator can turn them on, or give you the package.";

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));
export function formatDuration(ms: number): string {
  const s = seconds(ms);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** How long ago, in one unit. */
export function formatAge(at: number, now: number): string {
  const s = seconds(now - at);
  const ago = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return ago(Math.floor(s / 60), "minute");
  if (s < 86_400) return ago(Math.floor(s / 3600), "hour");
  return ago(Math.floor(s / 86_400), "day");
}
/** What started it. */
export function triggerText(b: GameBuild): string {
  switch (b.trigger) {
    case "automatic": return "automatic";
    case "manual": return "started by hand";
    case "retry": return "built again";
    case "requeue": return "started again, because its builder had stopped responding";
  }
}
/** When the build got to where it is now. */
export const lastChange = (b: GameBuild): number => b.finishedAt ?? b.startedAt ?? b.queuedAt;

/** What lies between a failed build and the last good one, or why that can't be said. `previous` is named beside it. */
export function changesLead(c: BuildChanges): string {
  switch (c.state) {
    case "none": return "This target has not been built successfully yet.";
    case "found": return c.count === 0 ? "This same revision was built successfully before." : `It last worked ${c.count === 1 ? "one revision" : `${c.count} revisions`} earlier.`;
    case "not_in_history": return "No earlier revision in this one's history was built successfully. The target's last successful build is of a revision on another line of history, so LoreHub can't list what changed since.";
    case "unknown": return "LoreHub could not establish whether the target's last successful build comes before this revision, so it doesn't list what changed since.";
  }
}
export const SETTINGS_CHANGED = "What this target builds was also changed in between, so the cause may not be in these revisions.";

/** A project directory as the API takes it ("" is the repository's root), or null if it can't be one. */
export function projectDirectory(typed: string): string | null {
  const dir = typed.trim().replace(/\/+$/, "");
  if (dir === "" || dir === ".") return typed.trim().startsWith("/") ? null : "";
  return isValidPath(dir, false) ? dir : null;
}

/** The versions to choose from: those a builder has, and the chosen one even if none has it any more. */
export const versionChoices = (installed: readonly string[], current: string): Array<{ version: string; label: string }> => [
  ...(installed.includes(current) ? [] : [{ version: current, label: `${current} (not available right now)` }]),
  ...installed.map(version => ({ version, label: version })),
];

/** What to say once an owner's settings are saved. */
export const setupNote = ({ created, target }: BuildTargetChange): string =>
  !created ? "Saved. New builds use these settings. Packages that are there already stay as they are."
    : target.automatic ? `Added. LoreHub builds the newest revision of ${target.branch}, and every new one from here on.`
      : `Added. Nothing is built yet: use "Build newest revision" to start.`;

/** What stays downloadable, and for how long. */
export function keptText({ packagesPerTarget: n, packageBytes, logs }: RepositoryBuilds["kept"]): string {
  return `LoreHub keeps the ${n === 1 ? "newest package" : `newest ${n} packages`} of each target, and ${formatSize(packageBytes)} of packages in all: beyond that, the oldest expire first. `
    + `A target's last successful package never expires while the target is in use. Logs are kept for the newest ${logs} builds of this LoreHub.`;
}
