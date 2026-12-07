/**
 * A stateful fake of the LoreHub API (docs/browser-api.md) at the fetch level, for component
 * tests. Tests change it as a Lore server would change: push to a branch, recreate a repository
 * under the same name (a new repository id). Requests can be held and released later, answered
 * with the state at release time, to script slow and out-of-order responses. Semantic reports
 * can be published, replaced and removed. As in the real API, a report lookup resolves the
 * repository's name afresh (`listedId`), while other responses may still come from the old one.
 *
 * The branch list can be frozen to an earlier state, as a Lore 0.15 server answers it from a
 * shared read up to about a second old; `/resolve` always answers the current head (F051).
 *
 * Stage 5: a report can have a job (`setProcessing`). Its state goes with the report lookup, as
 * the API's `processing` field, and answers the status endpoint, which, like the real one, makes
 * no listing: it answers for the repository id it is asked about, and has a job only for the id
 * the job was made for.
 *
 * Only the subset of the API the pages use; responses have the shapes in @lorehub/api-types.
 */
import type {
  BranchList, ChangedPath, HistoryPage, InvalidReason, ProcessingLookup, ReportLookup, ReportProcessing, RepositoryDetail, RepositorySummary, ResolvedBranch,
  RevisionDetail, RevisionReport, RevisionSummary, TreeEntry, TreeListing,
} from "@lorehub/api-types";

export const SERVER = "s";
export const OLD_ID = "01a22fa2fca773059f7dec58cbf7d177";
export const NEW_ID = "ffffffffffffffffffffffffffffffff";

type Content = string | Uint8Array;
interface Revision { hash: string; number: number; parents: string[]; message: string; files: Map<string, Uint8Array> }
interface Repository {
  id: string;
  /** The id a fresh listing gives the name, when it differs: recreated, but the name map still has the old id. */
  listedId: string | null;
  name: string;
  defaultBranch: string;
  /** Name → head; "" for a branch without revisions. */
  branches: Map<string, string>;
  /** What `/branches` answers while frozen: an earlier copy of `branches`. */
  listed: Map<string, string> | null;
  revisions: Map<string, Revision>;
  /** By revision; none is "missing". */
  reports: Map<string, RevisionReport | { invalid: InvalidReason } | { otherProcessorVersions: string[] } | { error: [number, string] }>;
  /** Replaces fields of a revision's details. */
  details: Map<string, Partial<RevisionDetail>>;
  /** By revision: the report's job, for the repository id it was made for; or what the status endpoint fails with. */
  jobs: Map<string, { id: string; processing: ReportProcessing } | { error: [number, string] }>;
}
interface Hold { match: (url: URL) => boolean; atRequest: boolean; pending: Array<() => void> }

let nextHash = 1;
/** Distinct 64-character revision hashes. */
const newHash = () => (nextHash++).toString(16).padStart(64, "c");

const encode = (c: Content) => (typeof c === "string" ? new TextEncoder().encode(c) : c);
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export class FakeLoreHub {
  readonly repos = new Map<string, Repository>();
  /** Every request, as path and query. */
  readonly calls: string[] = [];
  readonly #holds: Hold[] = [];

  addRepository(name: string, id = OLD_ID): void {
    this.repos.set(name, { id, listedId: null, name, defaultBranch: "main", branches: new Map(), listed: null, revisions: new Map(), reports: new Map(), details: new Map(), jobs: new Map() });
  }

  /** Commits `files` (the whole tree) on `branch`, on top of its head or of `from`; returns the new hash. */
  commit(repo: string, branch: string, files: Record<string, Content>, message = "commit", from?: string): string {
    const r = this.#repo(repo);
    const parent = from ?? r.branches.get(branch);
    const number = parent ? r.revisions.get(parent)!.number + 1 : 1;
    const hash = newHash();
    r.revisions.set(hash, { hash, number, parents: parent ? [parent] : [], message, files: new Map(Object.entries(files).map(([p, c]) => [p, encode(c)])) });
    r.branches.set(branch, hash);
    return hash;
  }

  /** Creates a branch with no revisions. */
  createEmptyBranch(repo: string, branch: string): void {
    this.#repo(repo).branches.set(branch, "");
  }

  /** From now on `/branches` answers the current state as it is now, until thawed: a stale shared read. */
  freezeBranchList(repo: string): void {
    const r = this.#repo(repo);
    r.listed = new Map(r.branches);
  }

  thawBranchList(repo: string): void {
    this.#repo(repo).listed = null;
  }

  /** The repository is deleted and recreated under the same name: same content, new Lore repository id. */
  recreate(repo: string, id = NEW_ID): void {
    this.#repo(repo).id = id;
  }

  /** Publishes (or replaces) the semantic report of a revision, or makes its lookup answer something else; null removes it. */
  setReport(repo: string, rev: string, report: RevisionReport | { invalid: InvalidReason } | { otherProcessorVersions: string[] } | { error: [number, string] } | null): void {
    const { reports } = this.#repo(repo);
    if (report) reports.set(rev, report);
    else reports.delete(rev);
  }

  /**
   * The revision's report job (for the repository's id now), or what the status endpoint fails
   * with (the report lookup then has no `processing`); null: no job.
   */
  setProcessing(repo: string, rev: string, processing: ReportProcessing | { error: [number, string] } | null): void {
    const r = this.#repo(repo);
    if (processing === null) r.jobs.delete(rev);
    else r.jobs.set(rev, "error" in processing ? processing : { id: r.id, processing });
  }

  /** What the revision's details say, for what commits can't express (moves, warnings, another base). */
  setDetail(repo: string, rev: string, detail: Partial<RevisionDetail>): void {
    this.#repo(repo).details.set(rev, detail);
  }

  /** Recreated under the same name, seen by fresh listings only: everything else still answers from the old repository. */
  recreateListed(repo: string, id = NEW_ID): void {
    this.#repo(repo).listedId = id;
  }

  /**
   * Holds every request whose URL matches until `release`. The answer reflects the state at
   * release time, or with `atRequest` the state when the request arrived (a response that was
   * produced, then delayed in transit). `releaseOldest` answers only the request held longest
   * and keeps holding the others.
   */
  hold(match: (url: URL) => boolean, { atRequest = false } = {}): { release: () => void; releaseOldest: () => void; readonly waiting: number } {
    const hold: Hold = { match, atRequest, pending: [] };
    this.#holds.push(hold);
    return {
      release: () => {
        this.#holds.splice(this.#holds.indexOf(hold), 1);
        for (const answer of hold.pending.splice(0)) answer();
      },
      releaseOldest: () => {
        const answer = hold.pending.shift();
        if (!answer) throw new Error("no request is held");
        answer();
      },
      get waiting() { return hold.pending.length; },
    };
  }

  /** How many requests had a path starting with `prefix` (and, if given, contained `search`). */
  count(prefix: string, search = ""): number {
    return this.calls.filter(c => c.startsWith(prefix) && c.includes(search)).length;
  }

  readonly fetch = (input: string): Promise<Response> => {
    const url = new URL(input, "http://127.0.0.1:4300");
    this.calls.push(url.pathname + url.search);
    const hold = this.#holds.find(h => h.match(url));
    if (hold) {
      const early = hold.atRequest ? this.#answer(url) : null;
      return new Promise(resolve => hold.pending.push(() => resolve(early ?? this.#answer(url))));
    }
    return Promise.resolve(this.#answer(url));
  };

  #repo(name: string): Repository {
    const r = this.repos.get(name);
    if (!r) throw new Error(`no repository ${name}`);
    return r;
  }

  #answer(url: URL): Response {
    const path = url.pathname;
    if (path === "/api/servers") return json([{ id: SERVER, label: "Sandbox" }]);
    if (path === `/api/servers/${SERVER}/repositories`) {
      const list: RepositorySummary[] = [...this.repos.values()].map(r => ({ server: SERVER, name: r.name, id: r.id }))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      return json(list);
    }
    const m = /^\/api\/repos\/([^/]+)\/([^/]+)(\/[a-z]+)?(?:\/([0-9a-f]{64}))?(\/report|\/processing)?$/.exec(path);
    if (!m || decodeURIComponent(m[1]!) !== SERVER) return error(404, "not_found", "no such API endpoint");
    const r = this.repos.get(decodeURIComponent(m[2]!));
    if (!r) return error(404, "repository_not_found", "repository not found");
    const [what, hash] = [m[3] ?? "", m[4]];
    if (what === "") {
      const d: RepositoryDetail = { server: SERVER, name: r.name, id: r.id, description: "", defaultBranch: r.defaultBranch, createdAt: null };
      return json(d);
    }
    if (what === "/resolve") {
      const asked = url.searchParams.get("branch") ?? "";
      const found = [...r.branches].find(([name]) => name.toLowerCase() === asked.toLowerCase());
      if (!found) return error(404, "branch_not_found", "branch not found");
      if (found[1] === "") return error(404, "branch_empty", "the branch has no revisions yet");
      const resolved: ResolvedBranch = { repositoryId: r.id, branch: found[0], revision: found[1] };
      return json(resolved);
    }
    if (what === "/branches") {
      const branches = [...(r.listed ?? r.branches)].filter(([, head]) => head !== "").map(([name, head]) => ({ name, id: `branch-${name}`, latestRevision: head, createdAt: null, isDefault: name === r.defaultBranch }))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (a.name < b.name ? -1 : 1));
      const list: BranchList = { repositoryId: r.id, branches };
      return json(list);
    }
    if (m[5] === "/report") return this.#report(r, hash!);
    if (m[5] === "/processing") return this.#processing(r, hash!, url.searchParams.get("repositoryId") ?? "");
    const rev = hash && r.revisions.get(hash);
    if (!rev) return error(404, "revision_not_found", "revision not found");
    const p = url.searchParams.get("path") ?? "";
    switch (what) {
      case "/tree": {
        if (rev.files.has(p)) return error(409, "not_a_directory", "not a directory");
        const entries = new Map<string, TreeEntry>();
        for (const [file, bytes] of rev.files) {
          if (p !== "" && !file.startsWith(`${p}/`)) continue;
          const [name, ...rest] = (p === "" ? file : file.slice(p.length + 1)).split("/");
          const at = p === "" ? name! : `${p}/${name}`;
          entries.set(at, rest.length ? { name: name!, path: at, kind: "directory", size: 0, contentId: "" } : { name: name!, path: at, kind: "file", size: bytes.length, contentId: `content-${at}` });
        }
        if (p !== "" && entries.size === 0) return error(404, "path_not_found", "path not found");
        const listing: TreeListing = {
          repositoryId: r.id, revision: rev.hash, path: p,
          entries: [...entries.values()].sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || (a.name < b.name ? -1 : 1)),
        };
        return json(listing);
      }
      case "/blob": {
        const bytes = rev.files.get(p);
        if (!bytes) return error(404, "path_not_found", "path not found");
        return new Response(bytes as BodyInit, { headers: { "content-type": "application/octet-stream", "x-lorehub-repository-id": r.id } });
      }
      case "/history": {
        const limit = Number(url.searchParams.get("limit") ?? 30);
        const revisions: RevisionSummary[] = [];
        let at: string | undefined = url.searchParams.get("cursor") ?? rev.hash;
        while (at && revisions.length < limit + 1) {
          const x = r.revisions.get(at);
          if (!x) return error(404, "revision_not_found", "revision not found");
          revisions.push(summary(x));
          at = x.parents[0];
        }
        const page: HistoryPage = { repositoryId: r.id, anchor: rev.hash, revisions: revisions.slice(0, limit), nextCursor: revisions[limit]?.revision ?? null };
        return json(page);
      }
      case "/revisions": {
        const base = rev.parents[0] ?? null;
        const before = base ? r.revisions.get(base)!.files : new Map<string, Uint8Array>();
        const changes: ChangedPath[] = [];
        for (const [file, bytes] of rev.files) {
          const old = before.get(file);
          if (!old) changes.push({ path: file, kind: "added", contentChanged: true });
          else if (!sameBytes(old, bytes)) changes.push({ path: file, kind: "modified", contentChanged: true });
        }
        for (const file of before.keys()) if (!rev.files.has(file)) changes.push({ path: file, kind: "removed", contentChanged: true });
        changes.sort((a, b) => (a.path < b.path ? -1 : 1));
        const d: RevisionDetail = { ...summary(rev), repositoryId: r.id, base, changes, warnings: [], incomplete: false, ...r.details.get(rev.hash) };
        return json(d);
      }
    }
    return error(404, "not_found", "no such API endpoint");
  }

  /** The job of a key, if the job was made for `id`. */
  #job(r: Repository, revision: string, id: string): ReportProcessing | null {
    const job = r.jobs.get(revision);
    return job && "processing" in job && job.id === id ? job.processing : null;
  }

  #processing(r: Repository, revision: string, repositoryId: string): Response {
    const job = r.jobs.get(revision);
    if (job && "error" in job) return error(job.error[0], job.error[1], "the status could not be read");
    const lookup: ProcessingLookup = { repositoryId, revision, processing: this.#job(r, revision, repositoryId) };
    return json(lookup);
  }

  #report(r: Repository, revision: string): Response {
    const stored = r.reports.get(revision);
    const id = r.listedId ?? r.id;
    const processing = this.#job(r, revision, id);
    const common = { repositoryId: id, revision, ...(processing && { processing }) };
    let lookup: ReportLookup;
    if (!stored) lookup = { state: "missing", ...common, otherProcessorVersions: [] };
    else if ("error" in stored) return error(stored.error[0], stored.error[1], "the lookup failed");
    else if ("invalid" in stored) lookup = { state: "invalid", ...common, reason: stored.invalid };
    else if ("otherProcessorVersions" in stored) lookup = { state: "missing", ...common, otherProcessorVersions: stored.otherProcessorVersions };
    else lookup = { state: "available", ...common, report: stored };
    return json(lookup);
  }
}

function summary(r: Revision): RevisionSummary {
  return { revision: r.hash, number: r.number, parents: r.parents, message: r.message, timestamp: null, author: null };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8" } });
}

function error(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
