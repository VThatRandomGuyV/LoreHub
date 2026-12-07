/** Page frame, repository header with Code/Commits tabs, the revision pin notice, path breadcrumbs and boxes. */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { shortHash } from "../lib/format.ts";
import { pathSegments, routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { CodeIcon, CommitIcon, LogoMark, RepoIcon } from "./Icons.tsx";

/** Shared control styles. */
export const btn = "inline-flex items-center gap-1.5 rounded-md border border-line bg-subtle px-3 py-1 text-sm font-medium text-fg hover:bg-hover aria-disabled:cursor-default aria-disabled:text-muted disabled:cursor-default disabled:text-muted";
export const linkText = "text-link hover:underline";

export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen text-fg">
      <header className="bg-topbar text-white">
        <div className="mx-auto flex max-w-[1280px] items-center gap-3 px-6 py-3">
          <Link to={routes.home()} className="flex items-center gap-2 text-base font-semibold hover:text-white/80">
            <LogoMark className="text-white" />
            LoreHub
          </Link>
          <span className="text-xs text-white/60">Read-only Lore repository browser · private, loopback only</span>
        </div>
      </header>
      <main className="mx-auto max-w-[1280px] px-6 py-6">{children}</main>
    </div>
  );
}

const tab = (active: boolean) =>
  `-mb-px flex items-center gap-2 border-b-2 px-2 pt-1.5 pb-2.5 text-sm ${active ? "border-tab font-semibold text-fg" : "border-transparent text-fg hover:border-line"}`;

/**
 * Server / repository title and tabs. Tabs link to the pinned revision when the page has
 * one, so switching between code and commits keeps the same snapshot.
 */
export function RepoHeader({ server, repo, active, rev, branch, repositoryId }: {
  server: string; repo: string; active: "files" | "history" | "revision" | "file"; rev?: string; branch?: string | null; repositoryId?: string;
}) {
  return (
    <div className="-mt-6 mb-6 border-b border-line bg-subtle/60 [margin-inline:calc(50%-50vw)] [padding-inline:calc(50vw-50%)] pt-4">
      <h1 className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xl break-all">
        <RepoIcon className="mr-1 text-muted" />
        <Link to={routes.home()} className={linkText}>{visibleName(server)}</Link>
        <span className="text-muted">/</span>
        <Link to={routes.files(server, repo)} className="font-semibold text-link hover:underline">{visibleName(repo)}</Link>
        <span className="ml-2 rounded-full border border-line px-2 py-0.5 text-xs font-medium text-muted">Lore</span>
      </h1>
      {repositoryId && <p className="mt-1 text-xs text-muted">Repository id <code className="font-mono">{repositoryId}</code></p>}
      <nav className="mt-3 flex gap-2" aria-label="Repository">
        <Link to={rev ? routes.tree(server, repo, rev, "", branch) : routes.files(server, repo, branch)} className={tab(active === "files" || active === "file")}>
          <CodeIcon className="text-muted" />Code
        </Link>
        {rev ? (
          <Link to={routes.history(server, repo, rev, null, branch)} className={tab(active === "history" || active === "revision")}>
            <CommitIcon className="text-muted" />Commits
          </Link>
        ) : (
          <span className={`${tab(false)} cursor-default text-muted`}><CommitIcon />Commits</span>
        )}
      </nav>
    </div>
  );
}

/** Says which revision a page shows, and the branch it was reached from (context only, never what is read). */
export function PinNotice({ server, repo, rev, branch, latest }: { server: string; repo: string; rev: string; branch?: string | null; latest?: boolean }) {
  return (
    <p className="text-sm text-muted">
      Revision <Link to={routes.revision(server, repo, rev, branch)} className="font-mono text-fg hover:text-link hover:underline" title={rev}>{shortHash(rev)}</Link>
      {branch && <> · reached from branch <span className="font-medium text-fg">{visibleName(branch)}</span></>}
      {latest && <> (its head when you opened this view)</>}
      {branch && !latest && <> · <Link to={routes.files(server, repo, branch)} className={linkText}>latest on {visibleName(branch)}</Link></>}
    </p>
  );
}

/** Repository root and folders of `path`, each pinned to `rev`. The last segment is plain text. */
export function Breadcrumbs({ server, repo, rev, path, branch }: { server: string; repo: string; rev: string; path: string; branch?: string | null }) {
  const segments = pathSegments(path);
  return (
    <nav aria-label="Path" className="flex flex-wrap items-baseline gap-1 text-base break-all">
      {segments.length === 0 ? (
        <span className="font-semibold">{visibleName(repo)}</span>
      ) : (
        <Link to={routes.tree(server, repo, rev, "", branch)} className={`font-semibold ${linkText}`}>{visibleName(repo)}</Link>
      )}
      {segments.map((s, i) => (
        <span key={s.path} className="flex items-baseline gap-1">
          <span className="text-muted">/</span>
          {i === segments.length - 1 ? (
            <span className="font-semibold">{visibleName(s.name)}</span>
          ) : (
            <Link to={routes.tree(server, repo, rev, s.path, branch)} className={linkText}>{visibleName(s.name)}</Link>
          )}
        </span>
      ))}
    </nav>
  );
}

/** A plain titled section. */
export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="mb-6">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** A bordered box with a grey header bar, the basic GitHub-style container. */
export function Box({ title, header, actions, children, className = "" }: {
  title?: ReactNode; header?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string;
}) {
  return (
    <section className={`mb-6 rounded-md border border-line ${className}`}>
      {(title !== undefined || header !== undefined) && (
        <div className={`flex flex-wrap items-center justify-between gap-2 rounded-t-md bg-subtle px-4 py-2.5 ${children ? "border-b border-line" : "rounded-b-md"}`}>
          {title !== undefined ? <h2 className="text-sm font-semibold">{title}</h2> : header}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}
