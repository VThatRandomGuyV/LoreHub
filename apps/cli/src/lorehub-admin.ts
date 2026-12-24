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
 *   enqueue-revisions <server id> <repository name> --file <path> [--limit <n>]
 *   jobs [--state <state>] [--limit <n>]
 *   job <id>
 *   cancel <id> | retry <id> | replace <id>
 *   status
 *   runner add <name> --servers <id or key,...> [--repositories <id,...>] [--kind reports|builds]
 *   runner list
 *   runner revoke <name>
 *   build configure <server id> <repository> --engine godot|unity --engine-version <version>
 *       [--name <name>] [--platform windows-x86_64|linux-x86_64|web] [--project-dir <directory>]
 *       [--preset <Godot export preset> | --profile <Unity build profile>] [--branch <branch>] [--timeout-minutes <n>]
 *   build automatic <configuration id> on|off
 *   build allow <server id> <repository> [--platforms <platform,...>] [--branch <branch>] [--timeout-minutes <n>] [--automatic]
 *   build disallow <server id> <repository or its id>
 *   build configurations | build remove <configuration id>
 *   build run <configuration id> [--revision <revision>]
 *   build list [--configuration <id>] [--state <state>] [--limit <n>]
 *   build show <id> | build log <id> | build cancel <id> | build retry <id>
 *   access list
 *   access grant <server id> <repository> (--subject <subject> [--issuer <url>] | --email <email>) [--role read|owner]
 *   access revoke <server id> (<repository> | --repository-id <id>) (--subject <subject> [--issuer <url>] | --email <email>) [--orphan]
 *   access demote <server id> (<repository> | --repository-id <id>) (--subject <subject> [--issuer <url>] | --email <email>)
 *   access transfer <server id> <repository> (--to-subject <subject> | --to-email <email>)
 *       [(--from-subject <subject> | --from-email <email>) [--keep-read]] [--issuer <url>]
 *   access unassigned <server id>
 *   access community <server id> (<repository> | --repository-id <id>) on|off
 *   access stale <server id>
 *   access creators list [<server id>]
 *   access creators allow|deny <server id> (--subject <subject> [--issuer <url>] | --email <email>)
 *   provisioning list [--state pending|complete|failed|abandoned] [--limit <n>]
 *   provisioning retry <id> | provisioning abandon <id>
 *   discovery list [--state enrolled|not_enrolled|unenrolled]
 *   discovery enroll|unenroll <server id> --repository-id <id>
 *   discovery unenroll <server key> --repository-id <id>   (a server no longer configured)
 *
 * Game builds (docs/builds.md): `build configure` is the opt-in for one repository and one target,
 * and gives that repository's code permission to run in the builder's engine process. `build run`
 * takes the head of the configuration's branch unless --revision names one. `build automatic` lets
 * LoreHub build every new head of that branch it sees; it is off until then. `build allow` lets the
 * repository's owners add and change targets in the browser, for one branch, time limit and list of
 * platforms; a second one replaces the first. `build configurations` lists both. A builder is a
 * runner added with `--kind builds`.
 *
 * Discovery enrollments (self-service S3, docs/discovery.md): `discovery enroll` lets automatic
 * discovery follow a repository's default branch, by its id, within the target limit shared with
 * the configured targets; `discovery unenroll` stops it, and automatic enrollment never undoes
 * that. Both take effect at the next discovery pass, without a restart. An enrollment on a server
 * removed from the configuration still takes a slot: unenroll it by the server key `status` or
 * `discovery list` shows, and its exact id.
 *
 * Creation (self-service S2, docs/repository-provisioning.md): `access creators` names who may
 * create repositories on a server that has provisioning enabled; `provisioning` lists creation
 * intents and retries or abandons a pending one (an abandoned intent never grants anything);
 * `access stale` lists grants and community marks whose repository id the server no longer lists.
 *
 * Ownership (self-service S1, docs/access-control.md): `--role owner` makes an owner; a grant
 * without --role never lowers an owner. The last owner of a repository can't be demoted or
 * revoked (revoke --orphan leaves it unassigned on purpose); transfer moves ownership in one step.
 *
 * Access (item 4, docs/access-control.md): a person signs in once (and is recorded with no access),
 * then a grant by the email they signed in with, or by their subject, lets them read one repository.
 * Without --url and --token-file, both come from the API's configuration (LOREHUB_CONFIG):
 * `processing.admin` and `<dataDir>/admin.token`. The URL must be loopback http. The token is
 * sent as a bearer token and never printed; `runner add` prints the new runner's token once.
 *
 * Backfill (G1, docs/git-import.md): `enqueue-revisions` enqueues the revisions listed in a file
 * (one full hash per line, oldest first, such as `lorehub-git-import revisions` prints), one
 * `enqueue` request each, and stops once it has created `--limit` new jobs (default 50). Enqueue is
 * idempotent by job key, so running it again continues where it stopped: revisions that already
 * have a job are counted as existing. It stops at the first refusal.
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
  enqueue-revisions <server id> <repository name> --file <path> [--limit <n>]
  jobs [--state <state>] [--limit <n>]
  job <id> | cancel <id> | retry <id> | replace <id>
  status
  runner add <name> --servers <id or key,...> [--repositories <id,...>] [--kind reports|builds]
  runner list | runner revoke <name>
  build configure <server id> <repository> --engine godot|unity --engine-version <version> [--name <name>]
      [--platform windows-x86_64|linux-x86_64|web] [--project-dir <directory>]
      [--preset <Godot export preset> | --profile <Unity build profile>] [--branch <branch>] [--timeout-minutes <n>]
  build automatic <configuration id> on|off
  build allow <server id> <repository> [--platforms <platform,...>] [--branch <branch>] [--timeout-minutes <n>] [--automatic]
  build disallow <server id> <repository or its id>
  build configurations | build remove <configuration id>
  build run <configuration id> [--revision <revision>]
  build list [--configuration <id>] [--state <state>] [--limit <n>]
  build show <id> | build log <id> | build cancel <id> | build retry <id>
  access list
  access grant <server id> <repository> (--subject <subject> [--issuer <url>] | --email <email>) [--role read|owner]
  access revoke <server id> (<repository> | --repository-id <id>) (--subject <subject> [--issuer <url>] | --email <email>) [--orphan]
  access demote <server id> (<repository> | --repository-id <id>) (--subject <subject> [--issuer <url>] | --email <email>)
  access transfer <server id> <repository> (--to-subject <subject> | --to-email <email>)
      [(--from-subject <subject> | --from-email <email>) [--keep-read]] [--issuer <url>]
  access unassigned <server id>
  access community <server id> (<repository> | --repository-id <id>) on|off
  access stale <server id>
  access creators list [<server id>]
  access creators allow|deny <server id> (--subject <subject> [--issuer <url>] | --email <email>)
  provisioning list [--state pending|complete|failed|abandoned] [--limit <n>]
  provisioning retry <id> | provisioning abandon <id>
  discovery list [--state enrolled|not_enrolled|unenrolled]
  discovery enroll|unenroll <server id> --repository-id <id>
  discovery unenroll <server key> --repository-id <id>   (an enrollment on a server no longer configured)`;

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
}

const defaultIo: Io = { out: t => console.log(t), err: t => console.error(t), env: process.env, fetch: (...a) => fetch(...a) };

class Usage extends Error {}

/** `build configure`'s flags, and the setting each one gives. */
const CONFIGURE: Readonly<Record<string, string>> = {
  "--engine": "engine", "--engine-version": "engineVersion", "--name": "name", "--platform": "platform", "--project-dir": "projectDir",
  "--branch": "branch", "--timeout-minutes": "timeoutMinutes", "--preset": "preset", "--profile": "profile",
};

/** Flags that take no value (their value is "true"). */
const SWITCHES = ["--orphan", "--keep-read", "--automatic"];

/** Splits `--name value` flags and switches (each at most once) from positional arguments. */
function parse(argv: string[], allowed: string[]): { flags: Map<string, string>; rest: string[] } {
  const flags = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    if (SWITCHES.includes(a)) {
      if (flags.has(a)) throw new Usage(`bad option ${a}`);
      flags.set(a, "true");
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
    case "enqueue-revisions":
      if (args.length !== 2) throw new Usage("enqueue-revisions needs <server id> <repository name> --file <path>");
      return { method: "POST", path: "/admin/v1/jobs", body: { server: args[0], repository: args[1] }, flags: ["--file", "--limit"] };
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
      if (sub === "add" && args.length === 2) return { method: "POST", path: "/admin/v1/runners", body: { name }, flags: ["--servers", "--repositories", "--kind"] };
      throw new Usage("runner add <name> --servers <...> | runner list | runner revoke <name>");
    }
    case "build": {
      const [sub, id, repository] = args; // or: automatic, the configuration's id, on or off
      const root = "/admin/v1/builds";
      if (sub === "configure" && args.length === 3) return { method: "POST", path: `${root}/configurations`, body: { server: id, repository }, flags: Object.keys(CONFIGURE) };
      if (sub === "automatic" && args.length === 3 && /^[1-9][0-9]{0,15}$/.test(id!) && (repository === "on" || repository === "off")) {
        return { method: "POST", path: `${root}/configurations/${id}/automatic`, body: { enabled: repository === "on" }, flags: [] };
      }
      if (sub === "allow" && args.length === 3) return { method: "POST", path: `${root}/permissions`, body: { server: id, repository }, flags: ["--platforms", "--branch", "--timeout-minutes", "--automatic"] };
      if (sub === "disallow" && args.length === 3) return { method: "POST", path: `${root}/permissions/remove`, body: { server: id, repository }, flags: [] };
      if (sub === "configurations" && args.length === 1) return { method: "GET", path: `${root}/configurations`, flags: [] };
      if (sub === "list" && args.length === 1) return { method: "GET", path: root, flags: ["--configuration", "--state", "--limit"] };
      if (args.length === 2 && /^[1-9][0-9]{0,15}$/.test(id!)) {
        if (sub === "remove") return { method: "POST", path: `${root}/configurations/${id}/remove`, flags: [] };
        if (sub === "run") return { method: "POST", path: root, body: { configurationId: id }, flags: ["--revision"] };
        if (sub === "show") return { method: "GET", path: `${root}/${id}`, flags: [] };
        if (sub === "log") return { method: "GET", path: `${root}/${id}/log`, flags: [] };
        if (sub === "cancel" || sub === "retry") return { method: "POST", path: `${root}/${id}/${sub}`, flags: [] };
      }
      throw new Usage("build configure <server id> <repository> ... | automatic <configuration id> on|off | allow|disallow <server id> <repository> | configurations | remove <configuration id> | run <configuration id> | list | show | log | cancel | retry <id> (see usage)");
    }
    case "access": {
      const [sub, server, repository, extra] = args;
      const who = ["--subject", "--issuer", "--email"];
      if (sub === "list" && args.length === 1) return { method: "GET", path: "/admin/v1/access", flags: [] };
      if (sub === "grant" && args.length === 3) return { method: "POST", path: "/admin/v1/access/grant", body: { server, repository }, flags: [...who, "--role"] };
      if ((sub === "revoke" || sub === "demote") && (args.length === 2 || args.length === 3)) {
        return {
          method: "POST", path: `/admin/v1/access/${sub}`, body: { server, ...(repository !== undefined && { repository }) },
          flags: [...who, "--repository-id", ...(sub === "revoke" ? ["--orphan"] : [])],
        };
      }
      if (sub === "transfer" && (args.length === 2 || args.length === 3)) {
        return {
          method: "POST", path: "/admin/v1/access/transfer", body: { server, ...(repository !== undefined && { repository }) },
          flags: ["--to-subject", "--to-email", "--from-subject", "--from-email", "--keep-read", "--issuer", "--repository-id"],
        };
      }
      if (sub === "stale" && args.length === 2) return { method: "GET", path: `/admin/v1/access/stale?${new URLSearchParams({ server: server! })}`, flags: [] };
      if (sub === "creators") {
        const [, action, creatorServer] = args;
        if (action === "list" && args.length <= 3) {
          return { method: "GET", path: `/admin/v1/access/creators${creatorServer !== undefined ? `?${new URLSearchParams({ server: creatorServer })}` : ""}`, flags: [] };
        }
        if ((action === "allow" || action === "deny") && args.length === 3) return { method: "POST", path: `/admin/v1/access/creators/${action}`, body: { server: creatorServer }, flags: who };
        throw new Usage("access creators list [<server id>] | access creators allow|deny <server id> (--subject <subject> [--issuer <url>] | --email <email>)");
      }
      if (sub === "unassigned" && args.length === 2) return { method: "GET", path: `/admin/v1/access/unassigned?${new URLSearchParams({ server: server! })}`, flags: [] };
      if (sub === "community" && (args.length === 3 || args.length === 4)) {
        const state = args.length === 4 ? extra : repository;
        if (state !== "on" && state !== "off") throw new Usage("access community <server id> (<repository> | --repository-id <id>) on|off");
        return { method: "POST", path: "/admin/v1/access/community", body: { server, ...(args.length === 4 && { repository }), enabled: state === "on" }, flags: ["--repository-id"] };
      }
      throw new Usage("access list | grant | revoke | demote | transfer | unassigned | community | stale | creators ... (see usage)");
    }
    case "provisioning": {
      const [sub, id] = args;
      if (sub === "list" && args.length === 1) return { method: "GET", path: "/admin/v1/provisioning", flags: ["--state", "--limit"] };
      if ((sub === "retry" || sub === "abandon") && args.length === 2 && /^[0-9a-f]{32}$/.test(id!)) return { method: "POST", path: `/admin/v1/provisioning/${id}/${sub}`, flags: [] };
      throw new Usage("provisioning list [--state <state>] [--limit <n>] | provisioning retry <id> | provisioning abandon <id> (an id is 32 hex)");
    }
    case "discovery": {
      const [sub, server] = args;
      if (sub === "list" && args.length === 1) return { method: "GET", path: "/admin/v1/discovery/enrollments", flags: ["--state"] };
      if ((sub === "enroll" || sub === "unenroll") && args.length === 2) return { method: "POST", path: `/admin/v1/discovery/${sub}`, body: { server }, flags: ["--repository-id"] };
      throw new Usage("discovery list [--state <state>] | discovery enroll|unenroll <server id> --repository-id <id> | discovery unenroll <server key> --repository-id <id>");
    }
    default:
      throw new Usage(command ? `unknown command ${command}` : "no command");
  }
}

function minutes(given: string | undefined): { timeoutMinutes?: number } {
  if (given !== undefined && !/^[1-9][0-9]{0,5}$/.test(given)) throw new Usage("--timeout-minutes takes a positive number");
  return given === undefined ? {} : { timeoutMinutes: Number(given) };
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let url: URL, token: string, req: ReturnType<typeof request>;
  let batch: { revisions: string[]; limit: number } | null = null;
  try {
    const parsed = parse(argv, [
      "--url", "--token-file", "--state", "--limit", "--servers", "--repositories", "--subject", "--issuer", "--email", "--repository-id", "--role",
      "--to-subject", "--to-email", "--from-subject", "--from-email", "--file", "--kind", "--revision", "--configuration", "--platforms", ...Object.keys(CONFIGURE),
    ]);
    const commandFlags = new Map([...parsed.flags].filter(([k]) => k !== "--url" && k !== "--token-file"));
    req = request(parsed.rest);
    for (const k of commandFlags.keys()) if (!req.flags.includes(k)) throw new Usage(`${k} does not apply to ${parsed.rest[0]}`);
    const where = target(parsed.flags, io.env);
    url = where.url;
    token = readFileSync(where.tokenFile, "utf8").trim();
    const tokenFile = where.tokenFile;
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Usage(`${tokenFile} does not hold an admin token`);
    if (parsed.rest[0] === "enqueue-revisions") {
      const file = commandFlags.get("--file");
      if (!file) throw new Usage("enqueue-revisions needs --file <path>");
      const lines = readFileSync(file, "utf8").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const bad = lines.find(l => !/^[0-9a-f]{64}$/.test(l));
      if (bad !== undefined) throw new Usage(`${file} must hold one full revision hash per line (found ${JSON.stringify(bad.slice(0, 80))})`);
      const limit = commandFlags.get("--limit") ?? "50";
      if (!/^[1-9][0-9]{0,5}$/.test(limit)) throw new Usage("--limit takes a positive number");
      batch = { revisions: lines, limit: Number(limit) };
    }
    if ((req.path === "/admin/v1/jobs" || req.path === "/admin/v1/provisioning" || req.path === "/admin/v1/discovery/enrollments" || req.path === "/admin/v1/builds") && req.method === "GET") {
      const q = new URLSearchParams();
      if (commandFlags.has("--configuration")) q.set("configuration", commandFlags.get("--configuration")!);
      if (commandFlags.has("--state")) q.set("state", commandFlags.get("--state")!);
      if (commandFlags.has("--limit")) q.set("limit", commandFlags.get("--limit")!);
      if ([...q].length) req.path += `?${q}`;
    }
    if (req.path.startsWith("/admin/v1/access/") && req.method === "POST") {
      const body = req.body as Record<string, unknown>;
      const transfer = req.path === "/admin/v1/access/transfer";
      for (const [flag, key] of [["--subject", "subject"], ["--issuer", "issuer"], ["--email", "email"], ["--repository-id", "repositoryId"], ["--role", "role"]] as const) {
        if (commandFlags.has(flag) && !(transfer && flag === "--issuer")) body[key] = commandFlags.get(flag);
      }
      if (commandFlags.has("--orphan")) body.orphan = true;
      if (commandFlags.has("--keep-read")) body.keepRead = true;
      const creators = req.path.startsWith("/admin/v1/access/creators/");
      if (body.repository !== undefined && body.repositoryId !== undefined) throw new Usage("give a repository name or --repository-id, not both");
      if (!creators && body.repository === undefined && body.repositoryId === undefined) throw new Usage("name the repository, or give --repository-id");
      if (transfer) {
        // --issuer applies to both principals; each is named by subject or email.
        const issuer = commandFlags.get("--issuer");
        const principal = (side: "to" | "from") => {
          const subject = commandFlags.get(`--${side}-subject`), email = commandFlags.get(`--${side}-email`);
          if (subject !== undefined && email !== undefined) throw new Usage(`give --${side}-subject or --${side}-email, not both`);
          if (subject !== undefined) return { subject, ...(issuer !== undefined && { issuer }) };
          if (email !== undefined) return { email, ...(issuer !== undefined && { issuer }) };
          return undefined;
        };
        body.to = principal("to");
        if (body.to === undefined) throw new Usage("transfer needs --to-subject or --to-email");
        const from = principal("from");
        if (from !== undefined) body.from = from;
        if (body.keepRead && from === undefined) throw new Usage("--keep-read needs --from-subject or --from-email");
      } else if (req.path !== "/admin/v1/access/community" && (body.subject === undefined) === (body.email === undefined)) {
        throw new Usage("give --subject or --email (one of them)");
      }
      if (body.role !== undefined && body.role !== "read" && body.role !== "owner") throw new Usage("--role must be read or owner");
    }
    if (req.path.startsWith("/admin/v1/discovery/") && req.method === "POST") {
      const id = commandFlags.get("--repository-id");
      // Enrollments follow repository ids, never names (a name can later name another repository).
      if (id === undefined || !/^[0-9a-f]{32}$/.test(id)) throw new Usage("give --repository-id <id> (32 hex; lorehub-admin provisioning list shows the ids of repositories created through LoreHub)");
      (req.body as Record<string, unknown>).repositoryId = id;
    }
    if (req.path === "/admin/v1/runners" && req.method === "POST") {
      const servers = commandFlags.get("--servers");
      if (!servers) throw new Usage("runner add needs --servers");
      const repositories = commandFlags.get("--repositories");
      const kind = commandFlags.get("--kind");
      req.body = { ...(req.body as object), servers: servers.split(","), ...(repositories && { repositories: repositories.split(",") }), ...(kind && { kind }) };
    }
    if (req.path === "/admin/v1/builds/configurations" && req.method === "POST") {
      const { preset, profile, timeoutMinutes, ...settings } = Object.fromEntries([...commandFlags].map(([flag, value]) => [CONFIGURE[flag]!, value]));
      if (!settings.engine || !settings.engineVersion) throw new Usage("build configure needs --engine and --engine-version");
      req.body = { ...(req.body as object), ...settings, ...((preset ?? profile) !== undefined && { options: { ...(preset !== undefined && { preset }), ...(profile !== undefined && { profile }) } }), ...minutes(timeoutMinutes) };
    }
    if (req.path === "/admin/v1/builds/permissions") {
      const platforms = commandFlags.get("--platforms"), branch = commandFlags.get("--branch");
      req.body = {
        ...(req.body as object), ...(platforms !== undefined && { platforms: platforms.split(",") }), ...(branch !== undefined && { branch }),
        ...minutes(commandFlags.get("--timeout-minutes")), automatic: commandFlags.has("--automatic"),
      };
    }
    if (req.path === "/admin/v1/builds" && req.method === "POST" && commandFlags.has("--revision")) (req.body as Record<string, unknown>).revision = commandFlags.get("--revision");
  } catch (e) {
    io.err(e instanceof Usage ? `${e.message}\n${USAGE}` : `Error: ${(e as Error).message}`);
    return EXIT.usage;
  }

  if (batch) return enqueueRevisions(url, token, req.body as { server: string; repository: string }, batch, io);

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
    type Target = { server?: unknown; repository?: unknown; repositoryId?: unknown; source?: unknown; skipped?: unknown; branches?: Array<{ branch?: unknown; state?: unknown; code?: unknown }> };
    type Capacity = { notEnrolled?: unknown; overLimit?: unknown; free?: unknown };
    const discovery = (() => { try { return (JSON.parse(text) as { discovery?: { targets?: Target[]; capacity?: Capacity } | null }).discovery ?? null; } catch { return null; } })();
    for (const t of discovery?.targets ?? []) {
      // S3: an enrollment is named by its id as well (its name may change).
      const which = t.source === "enrollment" ? `${String(t.repository)} (${String(t.repositoryId)})` : String(t.repository);
      if (t.skipped === "over_limit") io.err(`Discovery leaves out the enrolled repository ${which}: configured and enrolled repositories exceed the shared target limit; see docs/discovery.md.`);
      for (const b of t.branches ?? []) {
        if (b.state === "stalled") io.err(`Discovery is stalled on ${which}/${String(b.branch)}: its checkpoint is beyond processing.discovery.historyLimit; see docs/discovery.md.`);
        else if (b.state === "failed" && b.code === "unknown_server" && t.source === "enrollment") {
          // F106: it still takes a slot; only the administrator's unenroll (by key and id) frees it.
          io.err(`The enrolled repository ${which} is on a server no longer configured (server key ${String(t.server)}); it still takes a discovery slot: lorehub-admin discovery unenroll ${String(t.server)} --repository-id ${String(t.repositoryId)}.`);
        } else if (b.state === "failed") io.err(`Discovery could not check ${which}/${String(b.branch)} in its last pass (${String(b.code)}); it tries again next pass.`);
      }
    }
    type Automatic = { configurations?: Array<{ id?: unknown; repository?: unknown; branch?: unknown; lastCheck?: { code?: unknown } | null }> };
    const automatic = (() => { try { return (JSON.parse(text) as { builds?: { automatic?: Automatic } | null }).builds?.automatic ?? null; } catch { return null; } })();
    for (const c of automatic?.configurations ?? []) {
      if (c.lastCheck?.code) io.err(`Automatic builds could not check ${String(c.repository)}/${String(c.branch)} for build configuration ${String(c.id)} (${String(c.lastCheck.code)}); nothing is queued for it until they can. See docs/builds.md.`);
    }
    const notEnrolled = discovery?.capacity?.notEnrolled;
    if (typeof notEnrolled === "number" && notEnrolled > 0) {
      io.err(`${notEnrolled} repositor${notEnrolled === 1 ? "y" : "ies"} created through LoreHub ${notEnrolled === 1 ? "is" : "are"} not enrolled in automatic discovery: the shared target limit was reached (lorehub-admin discovery list --state not_enrolled; discovery enroll).`);
    }
  }
  if (response.ok && req.path === "/admin/v1/runners" && req.method === "POST") io.err("The runner's token is shown only once: store it now (a file only the runner's user can read).");
  if (response.ok && req.path === "/admin/v1/builds/configurations" && req.method === "POST" && (req.body as { engine?: unknown }).engine === "unity") {
    io.err(`Unity builds are experimental. Only a builder in development mode runs them: without isolation, with its user's files, network and Unity license. Until one is connected they wait. See "Unity" in docs/builds.md.`);
  }
  return response.ok ? EXIT.ok : EXIT.refused;
}

/**
 * G1 backfill: one enqueue request per listed revision, oldest first, until `limit` jobs were
 * created. A repeated run continues: revisions that already have a job answer 200 and count as
 * existing. Stops at the first refusal, which is printed.
 */
async function enqueueRevisions(url: URL, token: string, where: { server: string; repository: string }, batch: { revisions: string[]; limit: number }, io: Io): Promise<number> {
  let created = 0, existing = 0, done = 0;
  const summary = (extra: Record<string, unknown> = {}) => io.out(JSON.stringify({
    listed: batch.revisions.length, created, existing, notRequested: batch.revisions.length - done, ...extra,
  }, null, 2));
  for (const revision of batch.revisions) {
    if (created >= batch.limit) break;
    let response: Response;
    try {
      response = await io.fetch(new URL("/admin/v1/jobs", url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...where, revision }),
        redirect: "error",
      });
    } catch (e) {
      summary();
      io.err(`Error: the admin listener at ${url.origin} could not be reached: ${(e as Error).message}`);
      return EXIT.unreachable;
    }
    const text = await response.text();
    if (!response.ok) {
      summary({ refusedAt: revision, answer: (() => { try { return JSON.parse(text) as unknown; } catch { return text; } })() });
      return EXIT.refused;
    }
    done++;
    if (response.status === 201) created++;
    else existing++;
  }
  summary();
  if (done < batch.revisions.length) io.err(`Stopped after ${created} new job(s) (--limit ${batch.limit}); run the same command again to continue.`);
  return EXIT.ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
