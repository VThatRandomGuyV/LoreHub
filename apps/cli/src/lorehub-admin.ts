/**
 * lorehub-admin: the operator's commands for durable report processing (stage 4a; section 13.4
 * of docs/design/report-processing-pipeline.md; docs/processing.md).
 *
 * It talks only to the API's admin listener (loopback, admin token) and never opens the job
 * store: the API is its only writer.
 *
 *   lorehub-admin [--url <admin url>] [--token-file <path>] <command>
 *
 *   enqueue <server id> <repository name> <revision>
 *   jobs [--state <state>] [--limit <n>]
 *   job <id>
 *   cancel <id> | retry <id> | replace <id>
 *   status
 *   runner add <name> --servers <id or key,...> [--repositories <id,...>]
 *   runner list
 *   runner revoke <name>
 *   access list
 *   access grant <server id> <repository> (--subject <subject> [--issuer <url>] | --email <email>)
 *   access revoke <server id> (<repository> | --repository-id <id>) (--subject <subject> [--issuer <url>] | --email <email>)
 *   access community <server id> (<repository> | --repository-id <id>) on|off
 *
 * Access (item 4, docs/access-control.md): a person signs in once (and is recorded with no access),
 * then a grant by the email they signed in with, or by their subject, lets them read one repository.
 * Without --url and --token-file, both come from the API's configuration (LOREHUB_CONFIG):
 * `processing.admin` and `<dataDir>/admin.token`. The URL must be loopback http. The token is
 * sent as a bearer token and never printed; `runner add` prints the new runner's token once.
 *
 * Exit codes: 0 the API accepted the command; 1 the API refused it (its answer is printed);
 * 2 usage or configuration; 3 the API could not be reached.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const EXIT = { ok: 0, refused: 1, usage: 2, unreachable: 3 } as const;

const USAGE = `usage: lorehub-admin [--url <admin url>] [--token-file <path>] <command>
  enqueue <server id> <repository name> <revision>
  jobs [--state <state>] [--limit <n>]
  job <id> | cancel <id> | retry <id> | replace <id>
  status
  runner add <name> --servers <id or key,...> [--repositories <id,...>]
  runner list | runner revoke <name>
  access list
  access grant <server id> <repository> (--subject <subject> [--issuer <url>] | --email <email>)
  access revoke <server id> (<repository> | --repository-id <id>) (--subject <subject> [--issuer <url>] | --email <email>)
  access community <server id> (<repository> | --repository-id <id>) on|off`;

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
}

const defaultIo: Io = { out: t => console.log(t), err: t => console.error(t), env: process.env, fetch: (...a) => fetch(...a) };

class Usage extends Error {}

/** Splits `--name value` flags (each at most once) from positional arguments. */
function parse(argv: string[], allowed: string[]): { flags: Map<string, string>; rest: string[] } {
  const flags = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const value = argv[i + 1];
    if (!allowed.includes(a) || value === undefined || value.startsWith("--") || flags.has(a)) throw new Usage(`bad option ${a}`);
    flags.set(a, value);
    i++;
  }
  return { flags, rest };
}

/** The admin URL and token file from the flags or the API's configuration file. */
function target(flags: Map<string, string>, env: NodeJS.ProcessEnv): { url: URL; tokenFile: string } {
  let url = flags.get("--url");
  let tokenFile = flags.get("--token-file") ?? env.LOREHUB_ADMIN_TOKEN_FILE;
  if ((!url || !tokenFile) && env.LOREHUB_CONFIG) {
    // Only the two values are read; the API's own loader validates the rest when it starts.
    const config = JSON.parse(readFileSync(env.LOREHUB_CONFIG, "utf8")) as { dataDir?: string; processing?: { admin?: { host?: string; port?: number } } };
    if (!config.processing) throw new Usage("the configuration has no processing section");
    const host = config.processing.admin?.host ?? "127.0.0.1";
    url ??= `http://${host === "::1" ? "[::1]" : host}:${config.processing.admin?.port ?? 4302}`;
    // As the API resolves it (config.ts): relative to the file's directory, or absolute as given.
    tokenFile ??= resolve(dirname(env.LOREHUB_CONFIG), config.dataDir ?? ".lorehub-data", "admin.token");
  }
  if (!url || !tokenFile) throw new Usage("give --url and --token-file, or set LOREHUB_CONFIG");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Usage(`not a URL: ${url}`);
  }
  if (parsed.protocol !== "http:" || !LOOPBACK.has(parsed.hostname) || parsed.pathname !== "/" || parsed.search || parsed.username) {
    throw new Usage("the admin URL must be http on a loopback address (127.0.0.1, [::1] or localhost), with no path");
  }
  return { url: parsed, tokenFile };
}

function request(argv: string[]): { method: "GET" | "POST"; path: string; body?: unknown; flags: string[] } {
  const [command, ...args] = argv;
  const one = (what: string) => {
    if (args.length !== 1 || !/^[1-9][0-9]{0,15}$/.test(args[0]!)) throw new Usage(`${command} needs one ${what}`);
    return args[0]!;
  };
  switch (command) {
    case "enqueue":
      if (args.length !== 3) throw new Usage("enqueue needs <server id> <repository name> <revision>");
      return { method: "POST", path: "/admin/v1/jobs", body: { server: args[0], repository: args[1], revision: args[2] }, flags: [] };
    case "jobs":
      return { method: "GET", path: "/admin/v1/jobs", flags: ["--state", "--limit"] };
    case "job":
      return { method: "GET", path: `/admin/v1/jobs/${one("job id")}`, flags: [] };
    case "cancel":
    case "retry":
    case "replace":
      return { method: "POST", path: `/admin/v1/jobs/${one("job id")}/${command}`, flags: [] };
    case "status":
      if (args.length !== 0) throw new Usage("status takes no arguments");
      return { method: "GET", path: "/admin/v1/status", flags: [] };
    case "runner": {
      const [sub, name] = args;
      if (sub === "list" && args.length === 1) return { method: "GET", path: "/admin/v1/runners", flags: [] };
      if (sub === "revoke" && args.length === 2) return { method: "POST", path: `/admin/v1/runners/${encodeURIComponent(name!)}/revoke`, flags: [] };
      if (sub === "add" && args.length === 2) return { method: "POST", path: "/admin/v1/runners", body: { name }, flags: ["--servers", "--repositories"] };
      throw new Usage("runner add <name> --servers <...> | runner list | runner revoke <name>");
    }
    case "access": {
      const [sub, server, repository, extra] = args;
      const who = ["--subject", "--issuer", "--email"];
      if (sub === "list" && args.length === 1) return { method: "GET", path: "/admin/v1/access", flags: [] };
      if (sub === "grant" && args.length === 3) return { method: "POST", path: "/admin/v1/access/grant", body: { server, repository }, flags: who };
      if (sub === "revoke" && (args.length === 2 || args.length === 3)) {
        return { method: "POST", path: "/admin/v1/access/revoke", body: { server, ...(repository !== undefined && { repository }) }, flags: [...who, "--repository-id"] };
      }
      if (sub === "community" && (args.length === 3 || args.length === 4)) {
        const state = args.length === 4 ? extra : repository;
        if (state !== "on" && state !== "off") throw new Usage("access community <server id> (<repository> | --repository-id <id>) on|off");
        return { method: "POST", path: "/admin/v1/access/community", body: { server, ...(args.length === 4 && { repository }), enabled: state === "on" }, flags: ["--repository-id"] };
      }
      throw new Usage("access list | access grant ... | access revoke ... | access community ... (see usage)");
    }
    default:
      throw new Usage(command ? `unknown command ${command}` : "no command");
  }
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let url: URL, token: string, req: ReturnType<typeof request>;
  try {
    const parsed = parse(argv, ["--url", "--token-file", "--state", "--limit", "--servers", "--repositories", "--subject", "--issuer", "--email", "--repository-id"]);
    const commandFlags = new Map([...parsed.flags].filter(([k]) => k !== "--url" && k !== "--token-file"));
    req = request(parsed.rest);
    for (const k of commandFlags.keys()) if (!req.flags.includes(k)) throw new Usage(`${k} does not apply to ${parsed.rest[0]}`);
    const where = target(parsed.flags, io.env);
    url = where.url;
    token = readFileSync(where.tokenFile, "utf8").trim();
    const tokenFile = where.tokenFile;
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Usage(`${tokenFile} does not hold an admin token`);
    if (req.path === "/admin/v1/jobs" && req.method === "GET") {
      const q = new URLSearchParams();
      if (commandFlags.has("--state")) q.set("state", commandFlags.get("--state")!);
      if (commandFlags.has("--limit")) q.set("limit", commandFlags.get("--limit")!);
      if ([...q].length) req.path += `?${q}`;
    }
    if (req.path.startsWith("/admin/v1/access/")) {
      const body = req.body as Record<string, unknown>;
      for (const [flag, key] of [["--subject", "subject"], ["--issuer", "issuer"], ["--email", "email"], ["--repository-id", "repositoryId"]] as const) {
        if (commandFlags.has(flag)) body[key] = commandFlags.get(flag);
      }
      if (body.repository !== undefined && body.repositoryId !== undefined) throw new Usage("give a repository name or --repository-id, not both");
      if (body.repository === undefined && body.repositoryId === undefined) throw new Usage("name the repository, or give --repository-id");
      if (req.path !== "/admin/v1/access/community" && (body.subject === undefined) === (body.email === undefined)) throw new Usage("give --subject or --email (one of them)");
    }
    if (req.path === "/admin/v1/runners" && req.method === "POST") {
      const servers = commandFlags.get("--servers");
      if (!servers) throw new Usage("runner add needs --servers");
      const repositories = commandFlags.get("--repositories");
      req.body = { ...(req.body as object), servers: servers.split(","), ...(repositories && { repositories: repositories.split(",") }) };
    }
  } catch (e) {
    io.err(e instanceof Usage ? `${e.message}\n${USAGE}` : `Error: ${(e as Error).message}`);
    return EXIT.usage;
  }

  let response: Response;
  try {
    response = await io.fetch(new URL(req.path, url), {
      method: req.method,
      headers: { authorization: `Bearer ${token}`, ...(req.body !== undefined && { "content-type": "application/json" }) },
      ...(req.body !== undefined && { body: JSON.stringify(req.body) }),
      redirect: "error",
    });
  } catch (e) {
    io.err(`Error: the admin listener at ${url.origin} could not be reached: ${(e as Error).message}`);
    return EXIT.unreachable;
  }
  const text = await response.text();
  let shown = text;
  try {
    shown = JSON.stringify(JSON.parse(text), null, 2);
  } catch { /* not JSON: shown as it is */ }
  io.out(shown);
  if (response.ok && req.path === "/admin/v1/status") {
    // Stage 5: a supervised runner that is not working is said plainly, beside the JSON.
    const runner = (() => { try { return (JSON.parse(text) as { supervisedRunner?: { name?: unknown; condition?: unknown; held?: unknown } | null }).supervisedRunner ?? null; } catch { return null; } })();
    if (runner && runner.condition === "held") io.err(`The supervised runner "${String(runner.name)}" is held and is not restarted (${String(runner.held)}). An operator must act; see docs/runner.md.`);
    else if (runner && runner.condition !== "running") io.err(`The supervised runner "${String(runner.name)}" is ${String(runner.condition)}, not running.`);
    // ES-6: unfinished jobs left from another processor version are said plainly too.
    const stranded = (() => { try { return (JSON.parse(text) as { otherProcessorVersionJobs?: { total?: unknown; jobs?: Array<{ leaseActive?: unknown }> } }).otherProcessorVersionJobs ?? null; } catch { return null; } })();
    if (stranded && typeof stranded.total === "number" && stranded.total > 0) {
      const leased = (stranded.jobs ?? []).filter(j => j.leaseActive === true).length;
      io.err(`${stranded.total} unfinished job(s) belong to another processor version and will not be claimed${leased ? ` (${leased} still hold a valid lease: a runner of that version may be working)` : ""}. Cancel them or re-enqueue chosen revisions; see docs/operations.md.`);
    }
    // Stage 7a: a monitored branch discovery cannot follow is said plainly too.
    type Target = { repository?: unknown; branches?: Array<{ branch?: unknown; state?: unknown; code?: unknown }> };
    const targets = (() => { try { return (JSON.parse(text) as { discovery?: { targets?: Target[] } | null }).discovery?.targets ?? []; } catch { return []; } })();
    for (const t of targets) {
      for (const b of t.branches ?? []) {
        if (b.state === "stalled") io.err(`Discovery is stalled on ${String(t.repository)}/${String(b.branch)}: its checkpoint is beyond processing.discovery.historyLimit; see docs/discovery.md.`);
        else if (b.state === "failed") io.err(`Discovery could not check ${String(t.repository)}/${String(b.branch)} in its last pass (${String(b.code)}); it tries again next pass.`);
      }
    }
  }
  if (response.ok && req.path === "/admin/v1/runners" && req.method === "POST") io.err("The runner's token is shown only once: store it now (a file only the runner's user can read).");
  return response.ok ? EXIT.ok : EXIT.refused;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
