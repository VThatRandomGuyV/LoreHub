/** The runner token file (docs/runner.md), read by the report runner and by the builder. */
import { lstatSync, readFileSync } from "node:fs";

const POSIX = process.platform !== "win32";
export const RUNNER_TOKEN = /^[0-9a-f]{64}$/;

export class TokenError extends Error {}

/** Reads the runner token from its file: not a link; on POSIX 0600 (no group or other bits) and the runner user's own. */
export function readTokenFile(path: string): string {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    throw new TokenError(`cannot read the runner token file (${(e as NodeJS.ErrnoException).code ?? "error"}): ${path}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new TokenError(`the runner token file is not a regular file: ${path}`);
  if (st.size > 1024) throw new TokenError(`the runner token file is too large: ${path}`);
  if (POSIX) {
    if ((st.mode & 0o077) !== 0) throw new TokenError(`the runner token file is readable by other users (mode ${(st.mode & 0o777).toString(8)}); make it 0600: ${path}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new TokenError(`the runner token file belongs to another user: ${path}`);
  }
  const token = readFileSync(path, "utf8").trim();
  if (!RUNNER_TOKEN.test(token)) throw new TokenError(`the runner token file does not hold a runner token: ${path}`);
  return token;
}
