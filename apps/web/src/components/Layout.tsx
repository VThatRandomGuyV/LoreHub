/** Page frame, repository header with Code/Commits tabs, the revision pin notice, path breadcrumbs and boxes, built on Primer. */
import { useEffect, type ReactNode } from "react";
import { Link } from "react-router";
import { shortHash } from "../lib/format.ts";
import { commitsTab } from "../lib/refstate.ts";
import { pathSegments, routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { pageTitle } from "../lib/title.ts";
import { Breadcrumbs as PrimerBreadcrumbs, Header, Label, UnderlineNav } from "@primer/react";
import { useHasBuilds } from "../queries.ts";
import { BuildIcon, CodeIcon, CommitIcon, LogoMark, RepoIcon } from "./Icons.tsx";

export const linkText = "text-link hover:underline";

/** Names the browser tab (lib/title.ts). Every page calls it once, a repository's through RepoHeader. */
export function useTitle(...parts: string[]): void {
  const title = pageTitle(parts);
  useEffect(() => { document.title = title; }, [title]);
}

/** GitHub's dark top bar (Primer Header). */
export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen text-fg">
      <Header>
        <Header.Item>
          <Header.Link as={Link} to={routes.home()} className="gap-2 text-base">
            <LogoMark />
            LoreHub
          </Header.Link>
        </Header.Item>
        <Header.Item full className="text-xs opacity-70">Read-only Lore repository browser · private, loopback only</Header.Item>
      </Header>
      <main className="mx-auto max-w-[1280px] px-6 py-6">{children}</main>
    </div>
  );
}

/**
 * Server / repository title and tabs (Primer UnderlineNav). Code links to the pinned revision
 * when the page has one, so it keeps the same snapshot. Commits follows the branch the page
 * was reached from (its current head, resolved on arrival), even from an older snapshot; a
 * page without branch context links to the pinned revision's history (lib/refstate.ts). Builds is
 * there only for a repository that has any, or whose owner may set some up (docs/builds.md).
 */
export function RepoHeader({ server, repo, active, rev, branch, branchRoute, repositoryId, title = [] }: {
  /** `access`: the collaborators page (S1), which is neither tab. */
  server: string; repo: string; active: "files" | "history" | "revision" | "file" | "builds" | "access"; rev?: string; branch?: string | null;
  /** A branch route: a null `branch` means the default branch. */
  branchRoute?: boolean;
  repositoryId?: string;
  /** What the page shows, for the browser tab, the most specific first; the repository follows. */
  title?: string[];
}) {
  useTitle(...title, visibleName(repo));
  const current = (on: boolean) => (on ? "page" as const : undefined);
  const commits = commitsTab(server, repo, rev, branch, branchRoute);
  const builds = useHasBuilds(server, repo, repositoryId) || active === "builds";
  return (
    <div className="-mt-6 mb-6 bg-subtle [margin-inline:calc(50%-50vw)] [padding-inline:calc(50vw-50%)] pt-4">
      <h1 className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xl break-all">
        <RepoIcon className="mr-1 text-muted" />
        <Link to={routes.home()} className={linkText}>{visibleName(server)}</Link>
        <span className="text-muted">/</span>
        <Link to={routes.files(server, repo)} className="font-semibold text-link hover:underline">{visibleName(repo)}</Link>
        <Label variant="secondary" className="ml-2">Lore</Label>
      </h1>
      {repositoryId && <p className="mt-1 text-xs text-muted">Repository id <code className="font-mono">{repositoryId}</code></p>}
      <UnderlineNav aria-label="Repository" className="mt-2">
        <UnderlineNav.Item as={Link} to={rev ? routes.tree(server, repo, rev, "", branch) : routes.files(server, repo, branch)} icon={CodeIcon} aria-current={current(active === "files" || active === "file")}>
          Code
        </UnderlineNav.Item>
        {commits ? (
          <UnderlineNav.Item as={Link} to={commits} icon={CommitIcon} aria-current={current(active === "history" || active === "revision")}>
            Commits
          </UnderlineNav.Item>
        ) : (
          <UnderlineNav.Item as="span" icon={CommitIcon} aria-disabled="true" className="cursor-default opacity-60">Commits</UnderlineNav.Item>
        )}
        {builds && <UnderlineNav.Item as={Link} to={routes.builds(server, repo)} icon={BuildIcon} aria-current={current(active === "builds")}>Builds</UnderlineNav.Item>}
      </UnderlineNav>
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

/** Repository root and folders of `path`, each pinned to `rev` (Primer Breadcrumbs). The last segment is plain text. */
export function Breadcrumbs({ server, repo, rev, path, branch }: { server: string; repo: string; rev: string; path: string; branch?: string | null }) {
  const segments = pathSegments(path);
  return (
    <PrimerBreadcrumbs aria-label="Path" className="text-base break-all">
      {segments.length === 0 ? (
        <PrimerBreadcrumbs.Item as="span" selected className="font-semibold">{visibleName(repo)}</PrimerBreadcrumbs.Item>
      ) : (
        <PrimerBreadcrumbs.Item as={Link} to={routes.tree(server, repo, rev, "", branch)} className="font-semibold">{visibleName(repo)}</PrimerBreadcrumbs.Item>
      )}
      {segments.map((s, i) => i === segments.length - 1 ? (
        <PrimerBreadcrumbs.Item key={s.path} as="span" selected className="font-semibold">{visibleName(s.name)}</PrimerBreadcrumbs.Item>
      ) : (
        <PrimerBreadcrumbs.Item key={s.path} as={Link} to={routes.tree(server, repo, rev, s.path, branch)}>{visibleName(s.name)}</PrimerBreadcrumbs.Item>
      ))}
    </PrimerBreadcrumbs>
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
