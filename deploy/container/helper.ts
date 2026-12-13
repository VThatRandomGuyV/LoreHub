/**
 * The in-image half of the `lorehub` helper (docs/operations-compose.md; design
 * docs/design/docker-compose-distribution.md §§9, 10, 12.3). The host script `lorehub` runs these
 * in one-shot containers (`--network none`, read-only, no capabilities unless named) or, for the
 * two runner commands, inside the running `api` container. No dependencies.
 *
 *   helper.ts provisioning --mode <m> [--team-domain <d>] [--audience <a>] [--public-origin <o>] --want auto|off
 *       Prints `enable`, or `off: <reason>`: whether setup may enable repository creation (OD-12).
 *   helper.ts render-api --mode <m> [--team-domain <d> --audience <a> --public-origin <o>] [--provisioning]
 *       Prints the API configuration for a new installation (JSON). Refuses `--provisioning`
 *       unless the OD-12 conditions hold: never in development mode.
 *   helper.ts check-config api|runner <file>
 *       Loads the file with the service's own loader. Prints `mode=<m> provisioning=yes|no` (api)
 *       or `ok` (runner); exits 2 with the loader's message if it is invalid.
 *   helper.ts lock-record < lock file
 *       Checks a lock record (lorehub.lock or runner.lock) is complete. Prints
 *       `pid=<n> host=<h> since=<t>`; exits 1 with the reason if it is not.
 *   helper.ts runner-state <name>                  (in the api container)
 *       Prints `absent`, `active` or `revoked`: the API's record of that runner.
 *   helper.ts register-runner <name> <server id>   (in the api container)
 *       `runner add`; writes **only the new token** to stdout, for `store-token` on the other end
 *       of a pipe. Refuses a name the API already has (active or revoked): never a second record.
 *   helper.ts check-job-store <source dir> <scratch dir>
 *       The non-mutating job store check of `unlock api`: copies jobs.db and jobs.db-wal from the
 *       source directory (mounted read-only) into the private scratch directory, refusing if a
 *       source file changes while it is copied or a rollback journal exists, then runs the
 *       backup check (`backupJobStore`, which may checkpoint the WAL it opens) on the copy only.
 *       Prints `schema=<v> jobs=<n> attempts=<n> events=<n> wal=<bytes>`.
 *   helper.ts store-token <file> < token
 *       Stores a runner token (64 hex) in <file>, which must not exist: a private temporary file
 *       (O_EXCL, 0600), fsynced, then linked to <file> (which fails if <file> appeared meanwhile).
 *   helper.ts strip-config < API configuration
 *       Prints the configuration without `discovery` and `provisioning` (JSON), for the API's
 *       reconciliation window after a restore or a restore rollback (design §13.2 step 6).
 *   helper.ts summary <source dir> <scratch dir>
 *       Copies the job store from the source directory (as check-job-store does) and prints, from
 *       the copy only, one line per table: its row count and a SHA-256 of its rows (sorted), then
 *       the jobs per state. Two stores with equal summaries hold the same rows. For the restore drill.
 *   helper.ts lore-summary <lore url> <token file>
 *       One line per repository the server lists (name and id), and per branch its head revision.
 *       Reads only. For the restore drill.
 *
 * Nothing here prints a token anywhere but register-runner's stdout, and nothing takes one as an
 * argument or from the environment.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLES = join(APP, "deploy/container/config");

/** The provisioning token's path inside the api container (secrets/api is mounted there). */
export const PROVISIONER_TOKEN_FILE = "/run/secrets/lorehub/lore-provisioner.token";
export const RUNNER_TOKEN = /^[0-9a-f]{64}$/;
const MAX_LOCK_RECORD = 4096;

export class HelperError extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.name = "HelperError";
    this.code = code;
  }
}

export interface AuthSettings {
  mode: string;
  teamDomain?: string;
  audience?: string;
  publicOrigin?: string;
}

/** Why the Access settings are incomplete or malformed for cloudflare-access, or null. */
export function accessRefusal(s: AuthSettings): string | null {
  if (!s.teamDomain || !/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s.teamDomain)) {
    return "CF_TEAM_DOMAIN must be the Access team domain, e.g. https://example.cloudflareaccess.com";
  }
  if (!s.audience || !/^[A-Za-z0-9_-]{1,255}$/.test(s.audience)) return "CF_AUDIENCE must be the Access application's AUD tag";
  if (!s.publicOrigin) return "PUBLIC_ORIGIN is not set";
  if (!/^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/.test(s.publicOrigin)) {
    return "PUBLIC_ORIGIN must be an https origin with no path or trailing slash, e.g. https://lorehub.example.com";
  }
  return null;
}

/**
 * OD-12: repository creation is enabled for a new installation only with cloudflare-access, a
 * valid https publicOrigin, the team domain and the audience, and only if the operator didn't
 * turn it off. The separate token (its own subject and file, a different value) is the fourth
 * condition: setup mints it only after this says `enable`, and compares the values before
 * rendering.
 */
export function provisioningDecision(s: AuthSettings, want: string): { enable: true } | { enable: false; reason: string } {
  if (want !== "auto" && want !== "off") throw new HelperError("LOREHUB_PROVISIONING must be auto or off", 2);
  if (s.mode === "development") return { enable: false, reason: "development mode: repository creation is never enabled there (docs/repository-provisioning.md)" };
  if (s.mode !== "cloudflare-access") throw new HelperError(`AUTH_MODE must be cloudflare-access or development (it is '${s.mode}')`, 2);
  const access = accessRefusal(s);
  if (access) return { enable: false, reason: access };
  if (want === "off") return { enable: false, reason: "LOREHUB_PROVISIONING=off" };
  return { enable: true };
}

/** The API configuration of a new installation, from the example for its mode. */
export function renderApiConfig(s: AuthSettings, provisioning: boolean, examples = EXAMPLES): Record<string, unknown> {
  let config: Record<string, unknown>;
  if (s.mode === "development") {
    if (provisioning) throw new HelperError("refused: repository creation is never enabled in development mode", 2);
    config = JSON.parse(readFileSync(join(examples, "lorehub.config.development.json"), "utf8")) as Record<string, unknown>;
  } else if (s.mode === "cloudflare-access") {
    const access = accessRefusal(s);
    if (access) throw new HelperError(access, 2);
    config = JSON.parse(readFileSync(join(examples, "lorehub.config.cloudflare.json"), "utf8")) as Record<string, unknown>;
    config.auth = { mode: "cloudflare-access", teamDomain: s.teamDomain, audience: s.audience, publicOrigin: s.publicOrigin };
    if (provisioning) {
      const decision = provisioningDecision(s, "auto");
      if (!decision.enable) throw new HelperError(`refused: provisioning: ${decision.reason}`, 2);
      config.provisioning = { servers: { main: { loreAccessTokenFile: PROVISIONER_TOKEN_FILE } } };
    }
  } else {
    throw new HelperError(`AUTH_MODE must be cloudflare-access or development (it is '${s.mode}')`, 2);
  }
  return config;
}

export interface LockRecord { pid: number; hostname: string; startedAt: string; token: string }

/**
 * A lock record as DataDirLock and the runner's work root write it, complete and well formed,
 * or the reason it is not. Anything partial or odd is ambiguous: unlock refuses it.
 */
export function parseLockRecord(text: string): LockRecord | string {
  if (text.length === 0) return "the lock file is empty";
  if (text.length > MAX_LOCK_RECORD) return "the lock file is larger than a lock record";
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return "the lock file is not a complete JSON record";
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "the lock file is not a record";
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "hostname,pid,startedAt,token") return `the lock record has the fields ${keys || "(none)"}, not pid, hostname, startedAt and token`;
  if (typeof r.pid !== "number" || !Number.isSafeInteger(r.pid) || r.pid <= 0) return "the lock record's pid is not a positive integer";
  if (typeof r.hostname !== "string" || !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$/.test(r.hostname)) return "the lock record's hostname is not a host name";
  if (typeof r.startedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(r.startedAt) || Number.isNaN(Date.parse(r.startedAt))) return "the lock record's startedAt is not a time";
  if (typeof r.token !== "string" || !/^[0-9a-f]{32}$/.test(r.token)) return "the lock record's token is not a lock token";
  return { pid: r.pid, hostname: r.hostname, startedAt: r.startedAt, token: r.token };
}

/** The API's record of a runner, from `runner list` output. */
export function runnerState(listOutput: string, name: string): "absent" | "active" | "revoked" {
  const v = JSON.parse(listOutput) as { runners?: unknown };
  if (!Array.isArray(v.runners)) throw new HelperError("runner list did not return a runner list");
  const found = (v.runners as Array<{ name?: unknown; revokedAt?: unknown }>).filter(r => r.name === name);
  if (found.length === 0) return "absent";
  return found.some(r => r.revokedAt === null || r.revokedAt === undefined) ? "active" : "revoked";
}

/** The token from `runner add` output. */
export function runnerToken(addOutput: string): string {
  let v: { token?: unknown };
  try {
    v = JSON.parse(addOutput) as { token?: unknown };
  } catch {
    throw new HelperError("runner add did not return JSON");
  }
  if (typeof v.token !== "string" || !RUNNER_TOKEN.test(v.token)) throw new HelperError("runner add did not return a runner token");
  return v.token;
}

/**
 * Stores a runner token in `file`, which must not exist. A temporary file beside it, created
 * exclusively with mode 0600 (so private from the start), written and fsynced, then hard-linked
 * to `file`: the link fails if `file` exists, so nothing is ever replaced. The directory is
 * fsynced so the name survives a power loss.
 */
export function storeToken(file: string, input: string): void {
  const token = input.trim();
  if (!RUNNER_TOKEN.test(token) || input.replace(/\r?\n$/, "") !== token) throw new HelperError("refused: the input is not one runner token");
  try {
    lstatSync(file);
    throw new HelperError(`refused: ${file} exists; not replacing it`);
  } catch (e) {
    if (e instanceof HelperError) throw e;
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const temp = join(dirname(file), `.${basename(file)}.${randomBytes(8).toString("hex")}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, `${token}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, file);
  } catch (e) {
    unlinkSync(temp);
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new HelperError(`refused: ${file} appeared meanwhile; not replacing it`);
    throw e;
  }
  unlinkSync(temp);
  if (process.platform === "win32") return; // no directory fsync there (development only)
  const dir = openSync(dirname(file), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** The job store files copied for the check; anything else beside them (the -shm index) SQLite rebuilds. */
export const JOB_STORE_FILES = ["jobs.db", "jobs.db-wal"] as const;

/**
 * Copies jobs.db and jobs.db-wal from `source` (never opened as a database, never written) into
 * `scratch`. Each source file is read twice; a difference means a writer is active and is
 * refused, as is a rollback journal. Returns the WAL's size.
 */
export function copyJobStore(source: string, scratch: string): number {
  const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  if (existsSync(join(source, "jobs.db-journal"))) throw new HelperError(`refused: ${join(source, "jobs.db-journal")} exists (a rollback journal): not an ordinary stopped job store`);
  let wal = 0;
  for (const name of JOB_STORE_FILES) {
    const from = join(source, name);
    if (!existsSync(from)) {
      if (name === "jobs.db") throw new HelperError(`refused: no job store at ${from}`);
      continue;
    }
    if (!lstatSync(from).isFile()) throw new HelperError(`refused: ${from} is not a regular file`);
    const first = readFileSync(from);
    writeFileSync(join(scratch, name), first, { flag: "wx", mode: 0o600 });
    if (digest(readFileSync(from)) !== digest(first)) throw new HelperError(`refused: ${from} changed while it was copied: something writes the job store`);
    if (name === "jobs.db-wal") wal = first.length;
  }
  return wal;
}

/** The API configuration without `discovery` and `provisioning` (the reconciliation window, design §13.2). */
export function stripConfig(text: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new HelperError("the API configuration is not JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HelperError("the API configuration is not an object");
  const out = { ...(v as Record<string, unknown>) };
  delete out.discovery;
  delete out.provisioning;
  return out;
}

/**
 * A summary of a job store copy: per table (sorted by name) its row count and a SHA-256 of its
 * rows' JSON, sorted, so the rows' order on disk doesn't matter; then the jobs per state. Opens
 * the copy only.
 */
export async function summarizeJobStore(file: string): Promise<string[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(t => t.name);
    const lines: string[] = [];
    for (const t of tables) {
      const rows = (db.prepare(`SELECT * FROM "${t.replace(/"/g, '""')}"`).all() as unknown[]).map(r => JSON.stringify(r, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))).sort();
      lines.push(`table ${t} rows=${rows.length} sha256=${createHash("sha256").update(rows.join("\n")).digest("hex")}`);
    }
    if (tables.includes("jobs")) {
      for (const r of db.prepare("SELECT state, count(*) AS n FROM jobs GROUP BY state ORDER BY state").all() as Array<{ state: string; n: number }>) lines.push(`jobs ${r.state}=${r.n}`);
    }
    return lines;
  } finally {
    db.close();
  }
}

/** Repositories and branch heads a Lore server lists, one line each (sorted). Reads only. */
export async function loreSummary(url: string, tokenFile: string, work: string): Promise<string[]> {
  const { LoreBrowser, readLoreAccessTokenFile, useLoreAccessToken } = await import("../../packages/lore-client/src/index.ts");
  useLoreAccessToken(readLoreAccessTokenFile(tokenFile));
  const browser = LoreBrowser.open({ dataDir: work, servers: [{ id: "s", url }] });
  try {
    const lines: string[] = [];
    for (const repo of await browser.repositories("s")) {
      lines.push(`repository ${repo.name} id=${repo.id}`);
      for (const b of (await browser.branches("s", repo.name)).branches) lines.push(`branch ${repo.name}@${b.name} head=${b.latestRevision}`);
    }
    return lines.sort();
  } finally {
    await browser.close();
  }
}

/**
 * Copies the job store from `source` (never opened as a database, never written) into `scratch`
 * and checks the copy with the backup check. Each source file is read twice; a difference means
 * a writer is active and is refused, as is a rollback journal (`jobs.db-journal`: not the WAL
 * mode LoreHub uses, so its state is not what this check knows).
 */
export async function checkJobStoreCopy(source: string, scratch: string): Promise<string> {
  const wal = copyJobStore(source, scratch);
  const { backupJobStore } = await import("../../packages/jobs-sqlite/src/index.ts");
  try {
    const r = backupJobStore(join(scratch, "jobs.db"), join(scratch, "check.db"));
    return `schema=${r.schemaVersion} jobs=${r.jobs} attempts=${r.attempts} events=${r.events} wal=${wal}`;
  } catch (e) {
    throw new HelperError(`the job store copy does not pass the backup check: ${(e as Error).message}`);
  }
}

function flags(args: string[], allowed: string[], booleans: string[] = []): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (booleans.includes(a)) out.set(a, "");
    else if (allowed.includes(a) && i + 1 < args.length) out.set(a, args[++i]!);
    else throw new HelperError(`unexpected argument: ${a}`, 2);
  }
  return out;
}

function auth(f: Map<string, string>): AuthSettings {
  const s: AuthSettings = { mode: f.get("--mode") ?? "" };
  if (f.get("--team-domain")) s.teamDomain = f.get("--team-domain");
  if (f.get("--audience")) s.audience = f.get("--audience");
  if (f.get("--public-origin")) s.publicOrigin = f.get("--public-origin");
  return s;
}

/** All of stdin, up to `limit` bytes (more is refused). */
async function readStdin(limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HelperError("refused: the input is too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The admin CLI's output, captured. */
async function admin(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const { main } = await import("../../apps/cli/src/lorehub-admin.ts");
  let out = "", err = "";
  const code = await main(argv, { out: t => { out += `${t}\n`; }, err: t => { err += `${t}\n`; }, env: process.env, fetch: (...a) => fetch(...a) });
  return { code, out, err };
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "provisioning": {
      const f = flags(rest, ["--mode", "--team-domain", "--audience", "--public-origin", "--want"]);
      const d = provisioningDecision(auth(f), f.get("--want") ?? "auto");
      console.log(d.enable ? "enable" : `off: ${d.reason}`);
      return 0;
    }
    case "render-api": {
      const f = flags(rest, ["--mode", "--team-domain", "--audience", "--public-origin"], ["--provisioning"]);
      process.stdout.write(`${JSON.stringify(renderApiConfig(auth(f), f.has("--provisioning")), null, 2)}\n`);
      return 0;
    }
    case "check-config":
    case "paths": {
      const [role, file] = rest;
      if ((role !== "api" && role !== "runner") || !file || rest.length !== 2) throw new HelperError(`usage: ${command} api|runner <file>`, 2);
      try {
        if (role === "api") {
          const { loadConfig } = await import("../../apps/api/src/config.ts");
          const c = loadConfig(file);
          console.log(command === "paths" ? c.dataDir : `mode=${c.auth.mode} provisioning=${c.provisioning ? "yes" : "no"}`);
        } else {
          const { loadRunnerConfig } = await import("../../apps/runner/src/config.ts");
          const c = loadRunnerConfig(file, false);
          console.log(command === "paths" ? c.workRoot : "ok");
        }
      } catch (e) {
        throw new HelperError(`${file}: ${(e as Error).message}`, 2);
      }
      return 0;
    }
    case "lock-record": {
      const r = parseLockRecord(await readStdin(MAX_LOCK_RECORD + 1));
      if (typeof r === "string") throw new HelperError(r);
      console.log(`pid=${r.pid} host=${r.hostname} since=${r.startedAt}`);
      return 0;
    }
    case "runner-state": {
      const [name] = rest;
      if (!name || rest.length !== 1) throw new HelperError("usage: runner-state <name>", 2);
      const r = await admin(["runner", "list"]);
      if (r.code !== 0) throw new HelperError(`runner list failed (${r.code}): ${r.err.trim()}`);
      console.log(runnerState(r.out, name));
      return 0;
    }
    case "register-runner": {
      const [name, server] = rest;
      if (!name || !server || rest.length !== 2) throw new HelperError("usage: register-runner <name> <server id>", 2);
      const list = await admin(["runner", "list"]);
      if (list.code !== 0) throw new HelperError(`runner list failed (${list.code}): ${list.err.trim()}`);
      const state = runnerState(list.out, name);
      if (state !== "absent") throw new HelperError(`refused: the API already has a runner named ${name} (${state}); not adding another`);
      const r = await admin(["runner", "add", name, "--servers", server]);
      // The output holds the token: never echoed. Only the API's refusal text is shown.
      if (r.code !== 0) throw new HelperError(`runner add failed (${r.code}): ${r.out.trim().slice(0, 500)}`);
      process.stdout.write(`${runnerToken(r.out)}\n`);
      return 0;
    }
    case "check-job-store": {
      const [source, scratch] = rest;
      if (!source || !scratch || rest.length !== 2) throw new HelperError("usage: check-job-store <source dir> <scratch dir>", 2);
      console.log(await checkJobStoreCopy(source, scratch));
      return 0;
    }
    case "store-token": {
      const [file] = rest;
      if (!file || rest.length !== 1) throw new HelperError("usage: store-token <file>", 2);
      storeToken(file, await readStdin(4096));
      console.error(`helper: stored ${file}`);
      return 0;
    }
    case "strip-config": {
      if (rest.length !== 0) throw new HelperError("usage: strip-config < configuration", 2);
      process.stdout.write(`${JSON.stringify(stripConfig(await readStdin(1 << 20)), null, 2)}\n`);
      return 0;
    }
    case "summary": {
      const [source, scratch] = rest;
      if (!source || !scratch || rest.length !== 2) throw new HelperError("usage: summary <source dir> <scratch dir>", 2);
      copyJobStore(source, scratch);
      console.log((await summarizeJobStore(join(scratch, "jobs.db"))).join("\n"));
      return 0;
    }
    case "lore-summary": {
      const [url, tokenFile] = rest;
      if (!url || !tokenFile || rest.length !== 2) throw new HelperError("usage: lore-summary <lore url> <token file>", 2);
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      console.log((await loreSummary(url, tokenFile, mkdtempSync(join(tmpdir(), "lore-summary-")))).join("\n"));
      return 0;
    }
    default:
      throw new HelperError("usage: helper.ts provisioning|render-api|check-config|paths|lock-record|runner-state|register-runner|check-job-store|store-token|strip-config|summary|lore-summary ...", 2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, (e: unknown) => {
    console.error(`helper: ${(e as Error).message}`);
    process.exitCode = e instanceof HelperError ? e.code : 1;
  });
}
