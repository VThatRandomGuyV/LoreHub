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
 * Settings.asset` once letter case is ignored, and `/data` in `Assets/Data` (issue #72):
 * - in the letter case of its platform: a POSIX path exactly, a Windows path in any case and
 *   with either slash;
 * - whole names only: `/home/me`, not `/home/melissa`. A name made from it (`lorehub-runner` or
 *   `lorehub.old` beside `lorehub`) is still found;
 * - not where the path goes on from a folder: `/Users/me` is not in `Assets/Users/me/a.png`. Text
 *   that is no folder name does not hide it: `-I/Users/me/sdk`, `+/Users/me`, `../../Users/me`.
 *
 * A directory of one name (`/config`) is an ordinary word in a game. It is found only where an
 * absolute path starts and goes on below it, not in `[UI]/config/Icon` or `Button /config: added`.
 */
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/** Where this LoreHub's code is: a checkout, or /opt/lorehub/app. */
const INSTALLATION = fileURLToPath(new URL("../../../", import.meta.url));

/** Lore's port when a server URL names none. */
const LORE_PORT = 41337;

/** A POSIX directory of one name: `/tmp`, `/config`, `/root`. */
const ONE_NAME = /^\/[^/]+$/;

/**
 * The directories of this machine that no report may name, whichever LoreHub process makes or
 * checks it. Each caller adds the directories of its own data.
 *
 * `/tmp` is the same on every machine and `tmp` a common name in games, so there only what LoreHub
 * puts in it counts: folders whose names start with `lorehub`. (A stored report's worker does not
 * use the temp directory at all, only its own work directory.)
 */
export function machineDirectories(): string[] {
  const temp = [tmpdir(), realPath(tmpdir())].map(dir => (ONE_NAME.test(dir) ? `${dir}/lorehub` : dir));
  return [...new Set([homedir(), ...temp, INSTALLATION])];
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
    // looked for only as the host of a URL (`//host`, see `urlOn`) and with Lore's port.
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
type Form = "text" | "host" | "posix" | "windows";

const formOf = (s: string): Form =>
  s.startsWith("//") ? "host" : s.startsWith("/") ? "posix" : /^(?:[a-z]:[\\/]|\\\\)/i.test(s) ? "windows" : "text";

/** A string as it is compared with forbidden strings of each form. */
const COMPARED: Record<Form, (s: string) => string> = {
  text: s => s.toLowerCase().replace(/\\/g, "/"),
  host: s => s,
  posix: s => s,
  windows: s => s.toLowerCase().replace(/[\\/]+/g, "/"), // `C:\\Users` too: a path quoted with escapes
};

/** Whether a compared string holds the forbidden one. */
function finder(form: Form, needle: string): (s: string) => boolean {
  if (form === "text") return s => s.includes(needle);
  if (form !== "host") return s => holdsDirectory(s, needle);
  const url = urlOn(needle.slice(2));
  return s => url.test(s);
}

/** The first forbidden string found in any key or string value of `value`, or null. */
export function findForbidden(value: unknown, forbidden: readonly string[]): string | null {
  const needles = forbidden.map(original => {
    const form = formOf(original);
    return { original, form, isIn: finder(form, COMPARED[form](original)) };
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
      for (const { original, form, isIn } of needles) if (isIn(compared[form]!)) return original;
    }
  }
  return null;
}

/**
 * A URL on a host of one word: `lore://lore/game`, `https://user:token@LORE:8443`. Godot's own
 * schemes have the same form, but `res://lore/icon.png` names a folder of the project.
 */
const urlOn = (host: string): RegExp =>
  new RegExp(String.raw`(?<!\b(?:res|user|uid)):\/\/(?:[^\s\/@"'<>]*@)?${host.replace(/[^\w-]/g, "\\$&")}(?![\w-]|\.\w)`, "i");

/** Whether the expression matches at `i`. It is sticky; what must stand before `i` is in its lookbehind. */
function at(expression: RegExp, s: string, i: number): boolean {
  expression.lastIndex = i;
  return expression.test(s);
}

function holdsDirectory(s: string, dir: string): boolean {
  const oneName = ONE_NAME.test(dir);
  for (let i = s.indexOf(dir); i >= 0; i = s.indexOf(dir, i + 1)) {
    const end = i + dir.length;
    const whole = oneName ? s[end] === "/" : !at(NAME_GOES_ON, s, end);
    if (whole && startsPath(s, i, oneName ? NAME_BEFORE : FOLDER_BEFORE) && !(dir === SCENE_ROOT && isNodePath(s, i))) return true;
  }
  return false;
}

const NAME_GOES_ON = /[\p{L}\p{M}\p{N}]/uy;

/** `C:` before a `/`: C:/tmp is not /tmp. */
const DRIVE_BEFORE = /(?<=(?<![\p{L}\p{N}])[a-z]:)/iuy;

/** Where a path starts although a word ends there: after a line break or tab as the differs write it, and after the host of a file URL. */
const BREAK_BEFORE = /(?<=\\(?:[nrt]|u00[01][\da-f])|(?<![a-z])file:\/\/[^\s\/]*)/y;

/**
 * A folder name from which a `/` goes on, for a directory of several names. Those are hardly ever in
 * a game by accident, so only a name of ordinary characters counts, not an option (`-I`), a variable
 * (`$HOME`), a host (`git@host`), `..` or a tag (`[code]`); or the `…` of a shortened text.
 */
const FOLDER_BEFORE = /(?<=…|(?:^|[^\p{L}\p{M}\p{N}_.\-@#$%])_*[\p{L}\p{N}][\p{L}\p{M}\p{N}_.\-]*)/uy;

/**
 * For a directory of one name: any character the name of a folder or an object can end with. After others
 * (a space, a quote, `=`, `(`, `,`) a `/` starts at the root. So it does after the `+` that marks an entry
 * in a list of a config file (`+/data/a, +/data/b`), but not after the one that ends `C++`.
 */
const NAME_BEFORE = /(?<=[\p{L}\p{M}\p{N}\p{So}\p{Pc}\p{Pd}\p{Pe}.~!@#$%*…]|[^\s"'=(,]\+)/uy;

/** Whether the directory found at `i` starts a path of this machine, rather than going on from what `before` matches. */
function startsPath(s: string, i: number, before: RegExp): boolean {
  if (s[i] !== "/") return true; // a drive letter
  let start = i;
  while (start > 0 && s[start - 1] === "/") start--;
  if (s[start - 1] === ":" && i - start === 1) return false; // res://tmp, https://tmp: a project folder, a host
  if (i === start && at(DRIVE_BEFORE, s, start)) return false;
  return at(BREAK_BEFORE, s, start) || !at(before, s, start);
}

/**
 * `/root` is the home of a LoreHub that runs as root, and also how every absolute node path starts
 * in a Godot scene: `NodePath("/root/Global")`. A text is let through only when both hold:
 * - it is such a path, whole: node names can't hold `.`, `:`, `/` or `"`, so `/root/.ssh` or
 *   `/root/app/server.log` never is one;
 * - Godot's own syntax stands right before its double quote (NODE_PATH_BEFORE). The path alone can't
 *   tell: `cannot read "/root/private/backup"` is an error message with the same form.
 * LoreHub's own directories under /root are in the list by their full paths, and those are never
 * let through.
 */
const SCENE_ROOT = "/root";
const NODE_PATH = /^\/root(?:\/[^/.:]+)*\/?(?::[^/:][^:]*)*$/;
const MAX_NODE_PATH = 2000; // longer than any text a report keeps

/**
 * What stands before the quote of a node path: `NodePath(` or `^`, the two forms of the value in a
 * scene, and in a script saved in the scene `$` or a function that takes a node's path. The quote is
 * escaped where the text is itself quoted.
 */
const NODE_PATH_BEFORE = /(?:(?<![\w.])NodePath\(|\b(?:has_node|get_node|get_node_or_null)\(\s*|[\^$])\\*"$/;
/** The same where a long value was shortened at its start: what is left of `NodePath(`. */
const SHORTENED_BEFORE = /…(\w*\()\\*"$/;
/** The id of a connection's record (godot-diff), which holds its two nodes as they are: `conn:["Button","pressed","/root/Global","_on_pressed"]`. */
const CONNECTION_ID = /^conn:\["/;

function isNodePath(s: string, i: number): boolean {
  if (s[i - 1] !== "\"") return false;
  const before = s.slice(Math.max(0, i - 40), i), left = SHORTENED_BEFORE.exec(before);
  if (!NODE_PATH_BEFORE.test(before) && !(left && "NodePath(".endsWith(left[1]!)) && !CONNECTION_ID.test(s)) return false;
  const path = /^[^"\\…]*/.exec(s.slice(i, i + MAX_NODE_PATH + 1))![0];
  return path.length <= MAX_NODE_PATH && NODE_PATH.test(path);
}
