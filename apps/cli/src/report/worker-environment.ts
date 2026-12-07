/**
 * The report worker's environment: an explicit allow-list, never the parent's whole
 * environment (docs/design/report-processing-pipeline.md, section 13.3; finding F036).
 *
 * Whoever runs the generator may have secrets or settings in their environment (tokens,
 * Lore credentials, the API's configuration) that a worker parsing untrusted asset bytes
 * has no use for. `NODE_OPTIONS` in particular could preload code into the worker, so it is
 * never passed, not even as an explicit extra variable.
 *
 * The list is what Node, the OS and the Lore SDK need to run: the program search path, the
 * Windows system root (Winsock and other system DLLs), the temporary and home directories,
 * and the locale, plus `SSL_CERT_FILE`: the CA file the Lore SDK trusts for a `lores://`
 * server with a private certificate (a path, not a secret; docs/operations.md). On Windows names
 * are compared case-insensitively (the OS does) and keep the parent's spelling (`Path`, for example).
 */
export const WORKER_ENVIRONMENT = ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "SSL_CERT_FILE"] as const;

/**
 * On Windows, libuv (under Node's child_process) adds these to every child's environment,
 * copied from the parent's, when the given environment lacks them (its `required_vars`, of
 * which PATH, SYSTEMROOT, TEMP and USERPROFILE are on the list above). Node has no option to
 * stop that, so a Windows worker also has them. They are the user's, domain's and machine's
 * names and system folders, not credentials, but they are outside the allow-list.
 */
export const WINDOWS_SPAWN_ADDS = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "SYSTEMDRIVE", "USERDOMAIN", "USERNAME", "WINDIR"] as const;

const NEVER = "NODE_OPTIONS";

/**
 * The allow-listed variables of `parent`, plus `extra` (variables the caller sets
 * explicitly, for example a measurement probe's output file). Throws if `extra` names
 * NODE_OPTIONS.
 */
export function workerEnvironment(
  parent: NodeJS.ProcessEnv = process.env,
  extra: Readonly<Record<string, string>> = {},
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const fold = platform === "win32" ? (name: string) => name.toUpperCase() : (name: string) => name;
  const allowed = new Set<string>(WORKER_ENVIRONMENT.map(fold));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined && allowed.has(fold(name))) env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (fold(name) === fold(NEVER)) throw new Error(`${NEVER} is never passed to a worker`);
    env[name] = value;
  }
  return env;
}
