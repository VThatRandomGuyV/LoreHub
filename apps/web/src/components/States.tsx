/** Loading, empty and error states, shared by every page. Error text is chosen by the API's error code. */
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { ApiFailure, type FailureCode } from "../lib/api.ts";
import { IdentityMismatchError, SupersededError } from "../lib/identity.ts";
import { shortHash } from "../lib/format.ts";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useStartOver } from "../queries.ts";

export function Loading({ label }: { label: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-2 py-6 text-sm text-neutral-500">
      <span className="inline-block size-3 animate-pulse rounded-full bg-neutral-300" aria-hidden="true" />
      {label}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-neutral-300 px-4 py-6 text-center text-sm text-neutral-500">{children}</p>;
}

const TITLES: Record<FailureCode, string> = {
  bad_request: "This address isn't valid",
  forbidden_host: "LoreHub only answers on its loopback address",
  not_found: "No such page",
  unknown_server: "This Lore server isn't configured",
  repository_not_found: "Repository not found",
  branch_not_found: "Branch not found",
  branch_empty: "This branch has no revisions yet",
  revision_not_found: "Revision not found",
  path_not_found: "Path not found in this revision",
  not_a_directory: "This path is a file, not a folder",
  not_a_file: "This path is a folder, not a file",
  too_large: "Too large to show",
  busy: "LoreHub is busy",
  lore_unavailable: "The Lore server can't be reached",
  lore_error: "Lore reported an error",
  timeout: "Lore took too long to answer",
  internal_error: "LoreHub hit an unexpected error",
  network: "The LoreHub API can't be reached",
  invalid_response: "The API sent an unexpected response",
};

const HINTS: Partial<Record<FailureCode, string>> = {
  forbidden_host: "Open LoreHub at http://127.0.0.1 or http://localhost on the port it listens on.",
  too_large: "LoreHub limits how many folder entries and how many file bytes it reads at once.",
  busy: "Too many Lore operations are waiting. Try again in a moment.",
  timeout: "The operation may still be finishing on the server. Try again shortly.",
  lore_unavailable: "Check that the Lore server is running and reachable from the LoreHub API.",
  network: "Check that the LoreHub API is running.",
};

const RETRYABLE: ReadonlySet<FailureCode> = new Set<FailureCode>(["busy", "timeout", "lore_unavailable", "lore_error", "network", "internal_error", "invalid_response"]);

/** A failure detected before any request, e.g. an invalid hash or path in the address. */
export function invalidAddress(message: string): ApiFailure {
  return new ApiFailure("bad_request", message, null);
}

/** An error from a query: its title, the API's message, and actions that fit the code. */
export function ErrorView({ error, onRetry, children }: { error: unknown; onRetry?: () => void; children?: ReactNode }) {
  if (error instanceof IdentityMismatchError) return <IdentityMismatch error={error} />;
  if (error instanceof SupersededError) {
    // Normally retried at once; shown only if the retry was superseded too.
    return (
      <div role="alert" className="rounded-md border border-neutral-200 bg-neutral-50 px-4 py-3 text-sm">
        <p>This response arrived after you started over and was discarded.</p>
        {onRetry && <button type="button" onClick={onRetry} className="mt-2 rounded border border-neutral-300 bg-white px-2 py-1 hover:bg-neutral-100">Load again</button>}
      </div>
    );
  }
  const failure = error instanceof ApiFailure ? error : null;
  const code: FailureCode = failure?.code ?? "internal_error";
  return (
    <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      <p className="font-medium">{TITLES[code]}</p>
      {failure && <p className="mt-1 text-red-800">{failure.message}</p>}
      {HINTS[code] && <p className="mt-1 text-red-800">{HINTS[code]}</p>}
      {children}
      {onRetry && RETRYABLE.has(code) && (
        <button type="button" onClick={onRetry} className="mt-2 rounded border border-red-300 bg-white px-2 py-1 text-red-900 hover:bg-red-100">
          Try again
        </button>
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
      <p className="mt-1">
        “{visibleName(error.repo)}” on server “{visibleName(error.server)}” now has Lore repository id{" "}
        <code className="font-mono">{shortHash(error.actual)}</code>, not <code className="font-mono">{shortHash(error.expected)}</code>.
        It may have been deleted and recreated under the same name. Its new content is not shown next to what you browsed before.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" onClick={startAgain} className="rounded border border-amber-400 bg-white px-2 py-1 hover:bg-amber-100">
          Start over with the current repository
        </button>
        <button type="button" onClick={backToList} className="rounded border border-amber-400 bg-white px-2 py-1 hover:bg-amber-100">
          Back to the repository list
        </button>
      </div>
    </div>
  );
}
