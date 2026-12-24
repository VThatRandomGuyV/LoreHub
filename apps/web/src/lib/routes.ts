/**
 * The web app's own URLs (docs/web-app.md, Routes). Only the files page and the branch
 * commits page take a branch name; every other page is pinned to a full revision hash. `branch` on a pinned page
 * is context (where the user came from), never what is read.
 */
import { withQuery } from "./api.ts";

const seg = encodeURIComponent;
const base = (server: string, repo: string) => `/${seg(server)}/${seg(repo)}`;
const opt = (v: string | null | undefined) => (v ? v : undefined);

export const routes = {
  home: () => "/",
  /** Create a repository (self-service S2), on `server` when given. */
  newRepository: (server?: string) => withQuery("/new", { server: opt(server) }),
  /** Files of a branch (the default branch when null): resolved to a hash (`/resolve`) once per visit. */
  files: (server: string, repo: string, branch?: string | null, path?: string) =>
    withQuery(base(server, repo), { branch: opt(branch), path: opt(path) }),
  tree: (server: string, repo: string, rev: string, path: string, branch?: string | null) =>
    withQuery(`${base(server, repo)}/tree/${rev}`, { path: opt(path), branch: opt(branch) }),
  blob: (server: string, repo: string, rev: string, path: string, branch?: string | null) =>
    withQuery(`${base(server, repo)}/blob/${rev}`, { path, branch: opt(branch) }),
  /** Commits of a branch (the default branch when null): resolved to its current head (`/resolve`) on every visit. */
  commits: (server: string, repo: string, branch?: string | null) =>
    withQuery(`${base(server, repo)}/history`, { branch: opt(branch) }),
  history: (server: string, repo: string, rev: string, cursor?: string | null, branch?: string | null) =>
    withQuery(`${base(server, repo)}/history/${rev}`, { cursor: opt(cursor), branch: opt(branch) }),
  /** `file`: a path the revision changed, to open and bring into view. */
  revision: (server: string, repo: string, rev: string, branch?: string | null, file?: string | null) =>
    withQuery(`${base(server, repo)}/revision/${rev}`, { file: opt(file), branch: opt(branch) }),
  /** The revisions up to `rev` that changed the file at `path` (W6). `older`: where an older page starts (the API's `next`). */
  fileHistory: (server: string, repo: string, rev: string, path: string, branch?: string | null, older?: { revision: string; path: string } | null) =>
    withQuery(`${base(server, repo)}/file-history/${rev}`, { path, from: older?.revision, at: older?.path, branch: opt(branch) }),
  /**
   * Blueprint graph views of one report entry (Stage 3). `entry` is the entry's index in the report
   * and `path` its path, which the page checks against the report it looks up; `graph` a graph
   * GUID (the first stored view when absent).
   */
  graph: (server: string, repo: string, rev: string, entry: number, path: string, graph?: string | null, branch?: string | null) =>
    withQuery(`${base(server, repo)}/revision/${rev}/graph`, { entry, path, graph: opt(graph), branch: opt(branch) }),
  /** Game builds: what can be downloaded, and all builds. `before`: where a page of older ones starts (the API's `next`). */
  builds: (server: string, repo: string, before?: string | null) => withQuery(`${base(server, repo)}/builds`, { before: opt(before) }),
  /** Who can view a repository in LoreHub (its owners only; self-service S1). The page finds the id in the server's list. */
  collaborators: (server: string, repo: string) => `${base(server, repo)}/collaborators`,
};

/**
 * The API's path rules (docs/design/repository-browser.md, section 4): relative, `/`-separated,
 * no `.` or `..` segment, no empty segment, no `\` or NUL. The root is "" where allowed.
 * Checked before a request, so an invalid URL shows a clear error without calling the API.
 */
export function isValidPath(path: string, allowRoot: boolean): boolean {
  if (path === "") return allowRoot;
  if (path.includes("\\") || path.includes("\u0000")) return false;
  return path.split("/").every(s => s !== "" && s !== "." && s !== "..");
}

/** Breadcrumb segments of a path: each folder name with the path up to it. */
export function pathSegments(path: string): Array<{ name: string; path: string }> {
  if (path === "") return [];
  const parts = path.split("/");
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }));
}

/** The folder containing `path` ("" for a top-level entry). */
export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** The last segment of a path. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
