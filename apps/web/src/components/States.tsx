/** Loading, empty and error states, shared by every page. Error text is chosen by the API's error code. */
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { Button, Spinner } from "@primer/react";
import { ApiFailure, type FailureCode } from "../lib/api.ts";
import { IdentityMismatchError, SupersededError } from "../lib/identity.ts";
import { shortHash } from "../lib/format.ts";
import { routes } from "../lib/routes.ts";
import { sentence } from "../lib/report.ts";
import { visibleName } from "../lib/text.ts";
import { useStartOver } from "../queries.ts";
import { Explained } from "./Explained.tsx";

export function Loading({ label }: { label: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-2 py-6 text-sm text-muted">
      <Spinner size="small" srText={null} />
      {label}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-line px-4 py-6 text-center text-sm text-muted">{children}</p>;
}

const TITLES: Record<FailureCode, string> = {
  bad_request: "This address isn't valid",
  unauthenticated: "You're not signed in",
  identity_unavailable: "Your sign-in can't be checked right now",
  forbidden_host: "LoreHub only answers on its loopback address",
  not_found: "No such page",
  unknown_server: "This Lore server isn't configured",
  repository_not_found: "Repository not found",
  branch_not_found: "Branch not found",
  branch_empty: "This branch has no revisions yet",
  revision_not_found: "Revision not found",
  ambiguous_revision: "This short id fits more than one revision",
  path_not_found: "Path not found in this revision",
  not_a_directory: "This path is a file, not a folder",
  not_a_file: "This path is a folder, not a file",
  too_large: "Too large to show",
  busy: "LoreHub is busy",
  lore_unavailable: "The Lore server can't be reached",
  lore_error: "Lore reported an error",
  timeout: "Lore took too long to answer",
  internal_error: "LoreHub hit an unexpected error",
  forbidden_origin: "This change was refused",
  principal_not_found: "Nobody has signed in with this email yet",
  ambiguous_email: "More than one person uses this email",
  grant_not_found: "This person has no access to remove",
  owner_change_admin_only: "Only the administrator changes owners",
  forbidden: "You can't create repositories on this server",
  invalid_name: "This name can't be used",
  name_taken: "The server already has a repository with this name",
  provisioning_pending: "A repository with this name is already being created",
  quota_exceeded: "You have reached a creation limit",
  build_not_found: "This build or build target is no longer there",
  build_active: "This build has not ended yet",
  revision_not_trusted: "This revision can't be built from here",
  downloads_off: "Downloads are turned off",
  package_unavailable: "This package can't be downloaded any more",
  setup_not_allowed: "You can't set this up",
  setup_changed: "Something changed while you had this open",
  engine_unavailable: "This version can't be used right now",
  report_missing: "No stored report for this revision",
  report_invalid: "The stored report can't be used",
  report_replaced: "The report was replaced",
  graph_view_missing: "No graph view was stored for this",
  network: "The LoreHub API can't be reached",
  invalid_response: "The API sent an unexpected response",
};

const HINTS: Partial<Record<FailureCode, string>> = {
  forbidden_host: "Open LoreHub at http://127.0.0.1 or http://localhost on the port it listens on.",
  unauthenticated: "Open LoreHub through its sign-in address and sign in again.",
  repository_not_found: "It may not exist, or you may not have access to it. Ask a LoreHub administrator for access.",
  too_large: "LoreHub limits how many folder entries and how many file bytes it reads at once. An administrator can change the limits.",
  busy: "Too many Lore operations are waiting. Try again in a moment.",
  name_taken: "Names are shared by everyone on the server. Choose another name.",
  quota_exceeded: "Try again later, or ask your LoreHub administrator.",
  timeout: "The operation may still be finishing on the server. Try again shortly.",
  lore_unavailable: "Check that the Lore server is running and reachable from the LoreHub API.",
  network: "Check that the LoreHub API is running.",
  forbidden_origin: "Changes are accepted only from LoreHub's own pages at its configured address. If this persists, ask the administrator to check auth.publicOrigin.",
  principal_not_found: "Ask them to open LoreHub and sign in once, then add them again.",
  ambiguous_email: "Ask the administrator to add them by their subject.",
  setup_not_allowed: "An administrator decides what a repository's owners can set up.",
  setup_changed: "Nothing was saved. Close these settings and open them again to see the present ones.",
  engine_unavailable: "Nothing was saved. Choose another version, or ask your LoreHub administrator.",
  revision_not_trusted: "Owners can build what is in the history of the target's branch. An administrator can build any other revision.",
};

/** Codes whose message from the API is for whoever runs the servers: shown on request. Any other says what to do or change. */
const TECHNICAL: ReadonlySet<FailureCode> = new Set<FailureCode>([
  "identity_unavailable", "repository_not_found", "revision_not_found", "path_not_found", "busy", "lore_unavailable", "lore_error", "timeout",
  "internal_error", "network", "invalid_response", "report_missing", "report_invalid", "report_replaced", "graph_view_missing",
]);

const RETRYABLE: ReadonlySet<FailureCode> = new Set<FailureCode>(["identity_unavailable", "busy", "timeout", "lore_unavailable", "lore_error", "network", "internal_error", "invalid_response"]);

/** What the revision in an address may be: also said for one too short to look up (FullRevision). */
export const REVISION_FORM = "A revision is written as its full id (64 characters, 0–9 and a–f), or at least the first 12 of them.";

/** A failure detected before any request, e.g. an invalid hash or path in the address. */
export function invalidAddress(message: string): ApiFailure {
  return new ApiFailure("bad_request", message, null);
}

/** An error from a query: its title, the API's message (on request when it is technical), and actions that fit the code. */
export function ErrorView({ error, onRetry, children }: { error: unknown; onRetry?: () => void; children?: ReactNode }) {
  if (error instanceof IdentityMismatchError) return <IdentityMismatch error={error} />;
  if (error instanceof SupersededError) {
    // Normally retried at once; shown only if the retry was superseded too.
    return (
      <div role="alert" className="rounded-md border border-line bg-subtle px-4 py-3 text-sm">
        <p>This response arrived after you started over and was discarded.</p>
        {onRetry && <Button size="small" onClick={onRetry} className="mt-2">Load again</Button>}
      </div>
    );
  }
  const failure = error instanceof ApiFailure ? error : null;
  const code: FailureCode = failure?.code ?? "internal_error";
  const message = failure ? visibleName(sentence(failure.message)) : "";
  const technical = TECHNICAL.has(code);
  // "Revision not found: revision not found" says nothing twice.
  const more = technical && message !== "" && message.toLowerCase() !== `${TITLES[code].toLowerCase()}.`;
  return (
    <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      <p className="font-medium">{TITLES[code]}</p>
      {!technical && message !== "" && <p className="mt-1 text-red-800">{message}</p>}
      {HINTS[code] && <p className="mt-1 text-red-800">{HINTS[code]}</p>}
      {more && <Explained className="mt-1 text-red-800" about="the error" details={message} />}
      {children}
      {onRetry && RETRYABLE.has(code) && (
        <Button size="small" onClick={onRetry} className="mt-2">Try again</Button>
      )}
    </div>
  );
}

/**
 * A response came from a different repository than the one being browsed. Shown in place of
 * every view of that repository (RepoGuard) until the user starts over.
 */
export function IdentityMismatch({ error }: { error: IdentityMismatchError }) {
  const startOver = useStartOver();
  const navigate = useNavigate();
  const startAgain = () => {
    startOver.repository(error.server, error.repo);
    navigate(routes.files(error.server, error.repo));
  };
  const backToList = () => {
    startOver.server(error.server);
    navigate(routes.home());
  };
  return (
    <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
      <p className="font-medium">The repository changed while you were browsing</p>
      <Explained
        className="mt-1" about="the change"
        details={(
          <>
            “{visibleName(error.repo)}” on server “{visibleName(error.server)}” now has Lore repository id{" "}
            <code className="font-mono">{shortHash(error.actual)}</code>, not <code className="font-mono">{shortHash(error.expected)}</code>.
          </>
        )}
      >
        “{visibleName(error.repo)}” may have been deleted and made again under the same name. Its new content is not mixed with what you browsed before.
      </Explained>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="small" variant="primary" onClick={startAgain}>Start over with the current repository</Button>
        <Button size="small" onClick={backToList}>Back to the repository list</Button>
      </div>
    </div>
  );
}
