/**
 * The forbidden-string check for stored reports (docs/design/semantic-diff-integration.md,
 * section 5.5): server URLs and local directories must never appear in a stored report.
 *
 * Shared by the generator's producer (apps/cli), which refuses to publish an envelope that
 * holds one, and the API (stage 4), which checks a runner's result for its own paths and
 * server URLs before publishing it (docs/design/report-processing-pipeline.md, section 10.1).
 * Both build their lists and search with the functions here, so they judge the same text alike.
 *
 * URLs, host names and tokens are searched as text. A directory is searched as a path, because
 * game projects are full of folders named like a server's: `/tmp` is in `Resources/TMP
 * Settings.asset` once letter case is ignored, and `/data` in `Assets/Data` (issue #72).
 * A directory is found only
 * - where an absolute path starts, not inside a longer path (`Assets/tmp/x`, `res://tmp/x`);
 * - in the letter case of its platform: a POSIX path exactly, a Windows path in any case and
 *   with either slash;
 * - when its name does not go on with a letter or digit (`/home/me`, not `/home/melissa`).
 *   A name made from it (`lorehub-runner` or `lorehub.old` beside `lorehub`) is still found.
 */
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/** Where this LoreHub's code is: a checkout, or /opt/lorehub/app. */
const INSTALLATION = fileURLToPath(new URL("../../../", import.meta.url));

/** Lore's port when a server URL names none. */
const LORE_PORT = 41337;

/**
 * The directories of this machine that no report may name, whichever LoreHub process makes or
 * checks it. Each caller adds the directories of its own data.
 */
export function machineDirectories(): string[] {
  return [homedir(), tmpdir(), INSTALLATION];
}

/** Strings that must never appear in a stored report: server URLs and local directories. */
export function forbiddenStrings(input: { url: string; serverUrl: string; directories: string[] }): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    if (s.length >= 4) out.add(s);
  };
  add(input.url);
  add(input.serverUrl);
  const host = input.serverUrl.replace(/^lores?:\/\//, ""); // host:port
  if (/[.:]/.test(host)) add(host);
  else {
    // A one-word host without a port is an ordinary word (lore://lore, lore://assets): it is
    // looked for only where it is an address.
    add(`//${host}`);
    add(`${host}:${LORE_PORT}`);
  }
  for (const dir of input.directories) {
    for (const form of [dir, realPath(dir)]) add(form.replace(/[\\/]+$/, ""));
  }
  return [...out];
}

/** The directory with links followed (on Windows also short names spelled out); itself when it can't be read. */
function realPath(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** How a forbidden string is compared. Its own form decides, so a list can be sent to another process as plain strings. */
type Form = "text" | "posix" | "windows";

const formOf = (s: string): Form => (s.startsWith("/") ? "posix" : /^(?:[a-z]:[\\/]|\\\\)/i.test(s) ? "windows" : "text");

/** A string as it is compared with forbidden strings of each form. */
const COMPARED: Record<Form, (s: string) => string> = {
  text: s => s.toLowerCase().replace(/\\/g, "/"),
  posix: s => s,
  windows: s => s.toLowerCase().replace(/[\\/]+/g, "/"), // `C:\\Users` too: a path quoted with escapes
};

/** The first forbidden string found in any key or string value of `value`, or null. */
export function findForbidden(value: unknown, forbidden: readonly string[]): string | null {
  const needles = forbidden.map(original => {
    const form = formOf(original);
    return { original, form, needle: COMPARED[form](original) };
  });
  const forms = [...new Set(needles.map(n => n.form))];
  const stack: unknown[] = [value];
  while (stack.length) {
    const v = stack.pop();
    const strings: string[] = [];
    if (typeof v === "string") strings.push(v);
    else if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) {
        strings.push(k);
        stack.push(child);
      }
    }
    for (const s of strings) {
      const compared: Partial<Record<Form, string>> = {};
      for (const form of forms) compared[form] = COMPARED[form](s);
      for (const { original, form, needle } of needles) {
        if (form === "text" ? compared[form]!.includes(needle) : holdsDirectory(compared[form]!, needle)) return original;
      }
    }
  }
  return null;
}

function holdsDirectory(s: string, dir: string): boolean {
  for (let i = s.indexOf(dir); i >= 0; i = s.indexOf(dir, i + 1)) {
    if (startsPath(s, i) && endsName(s, i + dir.length) && !(dir === SCENE_ROOT && isNodePath(s, i))) return true;
  }
  return false;
}

/**
 * A character a folder name can end with, or the `…` of a shortened text: a `/` after it goes on
 * from there. After anything else (a space, a quote, `=`, `(`, `,`) a `/` starts at the root.
 */
const PATH_BEFORE = /[\p{L}\p{M}\p{N}\p{So}\p{Pc}\p{Pd}\p{Pe}.~!@#$%+*…]$/u;

/** Whether the directory found at `i` starts an absolute path of this machine. */
function startsPath(s: string, i: number): boolean {
  if (s[i] !== "/") return true; // a drive letter
  let start = i;
  while (start > 0 && s[start - 1] === "/") start--;
  if (start === 0) return true;
  const slashes = i - start + 1;
  if (s[start - 1] === ":" && slashes === 2) return false; // res://tmp, https://tmp: a project folder, a host
  if (s[start - 1] === ":" && slashes === 1) return !/(?:^|[^\p{L}\p{N}])[a-z]:$/iu.test(s.slice(Math.max(0, start - 3), start)); // C:/tmp is not /tmp
  return !PATH_BEFORE.test(s.slice(Math.max(0, start - 2), start));
}

/** Whether a name ends at `i`. */
const endsName = (s: string, i: number): boolean => !/^[\p{L}\p{M}\p{N}]/u.test(s.slice(i, i + 2));

/**
 * `/root` is the home of a LoreHub that runs as root, and also how every absolute node path starts
 * in a Godot scene: `NodePath("/root/Global")`. Only text that is such a path, whole and in the
 * double quotes Godot writes, is let through: node names can't hold `.`, `:`, `/` or `"`, so
 * `/root/.ssh` or `/root/app/server.log` never is one. LoreHub's own directories under /root are
 * in the list by their full paths, and those are never let through.
 */
const SCENE_ROOT = "/root";
const NODE_PATH = /^\/root(?:\/[^/.:]+)*\/?(?::[^/:][^:]*)*$/;

function isNodePath(s: string, i: number): boolean {
  return s[i - 1] === "\"" && NODE_PATH.test(/^[^"\\…]*/.exec(s.slice(i))![0]);
}
