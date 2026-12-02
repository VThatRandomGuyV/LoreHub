/** Page frame, repository header with Files/History tabs, the revision pin notice and path breadcrumbs. */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { shortHash } from "../lib/format.ts";
import { pathSegments, routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";

export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen">
      <header className="border-b border-neutral-200 bg-neutral-50">
        <div className="mx-auto flex max-w-6xl items-baseline gap-3 px-4 py-3">
          <Link to={routes.home()} className="font-semibold tracking-tight">LoreHub</Link>
          <span className="text-xs text-neutral-500">Read-only Lore repository browser · private, loopback only</span>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">{children}</main>
    </div>
  );
}

const tab = (active: boolean) =>
  `border-b-2 px-3 py-2 text-sm ${active ? "border-neutral-900 font-medium" : "border-transparent text-neutral-600 hover:text-neutral-900"}`;

/**
 * Server / repository title and tabs. Tabs link to the pinned revision when the page has
 * one, so switching between files and history keeps the same snapshot.
 */
export function RepoHeader({ server, repo, active, rev, branch, repositoryId }: {
  server: string; repo: string; active: "files" | "history" | "revision" | "file"; rev?: string; branch?: string | null; repositoryId?: string;
}) {
  return (
    <div className="mb-4">
      <h1 className="text-xl break-all">
        <span className="text-neutral-500">{visibleName(server)} /</span>{" "}
        <Link to={routes.files(server, repo)} className="font-semibold hover:underline">{visibleName(repo)}</Link>
      </h1>
      {repositoryId && <p className="mt-0.5 text-xs text-neutral-500">Lore repository id <code className="font-mono">{repositoryId}</code></p>}
      <nav className="mt-3 flex gap-1 border-b border-neutral-200" aria-label="Repository">
        <Link to={rev ? routes.tree(server, repo, rev, "", branch) : routes.files(server, repo, branch)} className={tab(active === "files" || active === "file")}>
          Files
        </Link>
        {rev ? (
          <Link to={routes.history(server, repo, rev, null, branch)} className={tab(active === "history" || active === "revision")}>History</Link>
        ) : (
          <span className={`${tab(false)} cursor-default text-neutral-400`}>History</span>
        )}
      </nav>
    </div>
  );
}

/** Says which revision a page shows, and the branch it was reached from (context only, never what is read). */
export function PinNotice({ server, repo, rev, branch, latest }: { server: string; repo: string; rev: string; branch?: string | null; latest?: boolean }) {
  return (
    <p className="mb-3 text-xs text-neutral-600">
      Revision <Link to={routes.revision(server, repo, rev, branch)} className="font-mono hover:underline" title={rev}>{shortHash(rev)}</Link>
      {branch && <> · reached from branch <span className="font-medium">{visibleName(branch)}</span></>}
      {latest && <> (its head when you opened this view)</>}
      {branch && !latest && <> · <Link to={routes.files(server, repo, branch)} className="hover:underline">latest on {visibleName(branch)}</Link></>}
    </p>
  );
}

/** Repository root and folders of `path`, each pinned to `rev`. The last segment is plain text. */
export function Breadcrumbs({ server, repo, rev, path, branch }: { server: string; repo: string; rev: string; path: string; branch?: string | null }) {
  const segments = pathSegments(path);
  return (
    <nav aria-label="Path" className="mb-3 flex flex-wrap items-baseline gap-1 font-mono text-sm break-all">
      {segments.length === 0 ? (
        <span className="font-semibold">{visibleName(repo)}</span>
      ) : (
        <Link to={routes.tree(server, repo, rev, "", branch)} className="text-blue-700 hover:underline">{visibleName(repo)}</Link>
      )}
      {segments.map((s, i) => (
        <span key={s.path} className="flex items-baseline gap-1">
          <span className="text-neutral-400">/</span>
          {i === segments.length - 1 ? (
            <span className="font-semibold">{visibleName(s.name)}</span>
          ) : (
            <Link to={routes.tree(server, repo, rev, s.path, branch)} className="text-blue-700 hover:underline">{visibleName(s.name)}</Link>
          )}
        </span>
      ))}
    </nav>
  );
}

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="mb-6">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-neutral-700">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
