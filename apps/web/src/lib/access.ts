/**
 * Owned and shared repositories (self-service S1; docs/access-control.md). Pure: tested with
 * node --test.
 *
 * The API says, per repository and only when people sign in, why it is readable: `owner`,
 * `read` (shared with them) or `community`. Without that (development mode) there is one list.
 */
import type { RepositorySummary } from "@lorehub/api-types";

/**
 * What LoreHub's privacy and sharing mean on the current deployment (design section 5, SS-2):
 * under Lore's Tier 1, every Lore CLI token reaches every repository, so LoreHub must not claim more.
 */
export const PRIVACY_NOTICE =
  "Private and sharing control who can view this repository in LoreHub. Lore CLI access is managed by your administrator.";

export interface GroupedRepositories {
  /** False in development mode: the API gave no access, so there is one list (`shared` is empty). */
  annotated: boolean;
  /** "Your repositories": the ones the person owns in LoreHub. */
  owned: RepositorySummary[];
  /** "Shared with you": read grants and community repositories (development mode: everything). */
  shared: RepositorySummary[];
}

/** Splits a server's repository list into owned and shared, keeping the API's order. */
export function groupRepositories(list: readonly RepositorySummary[]): GroupedRepositories {
  const annotated = list.some(r => r.access !== undefined);
  if (!annotated) return { annotated, owned: [], shared: [...list] };
  return { annotated, owned: list.filter(r => r.access === "owner"), shared: list.filter(r => r.access !== "owner") };
}

/**
 * What removing a read grant did (F098): it removes that person's explicit grant. When the
 * repository is a community repository, they can still view it, like every signed-in person.
 */
export function removalMessage(who: string, community: boolean): string {
  return community
    ? `Removed ${who}'s explicit access. This is a community repository, so they can still view it in LoreHub, like every signed-in person.`
    : `Removed ${who}'s explicit access. They can no longer view this repository in LoreHub.`;
}

/** Whether an email looks like one a person could have signed in with (the API decides; this only catches typos). */
export function plausibleEmail(value: string): boolean {
  const v = value.trim();
  return v.length >= 3 && v.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(v);
}
