/**
 * Repository creation (self-service S2; docs/repository-provisioning.md). Pure: tested with
 * node --test.
 *
 * The name rule is the API's own (apps/api/src/provisioning.ts); checking it here only catches
 * typos before a request. The API decides.
 */
import type { AutomaticReports, ProvisioningSummary } from "@lorehub/api-types";

export const MAX_NAME_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 1000;

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const LOOKS_LIKE_ID = /^[0-9a-fA-F]{32}$/;

/** Why a name can't be used, or null when it can be asked for. */
export function nameProblem(value: string): string | null {
  if (value === "") return "Enter a name.";
  if (value.length > MAX_NAME_LENGTH) return `A name has at most ${MAX_NAME_LENGTH} characters.`;
  if (!NAME.test(value)) return "Use letters, digits, '.', '_' and '-', starting with a letter or digit.";
  // A name that looks like a repository id would be confused with one in addresses and commands.
  if (LOOKS_LIKE_ID.test(value)) return "A name can't be 32 hexadecimal characters.";
  return null;
}

/**
 * Self-service S3 (docs/discovery.md, "Enrolled repositories"): what an owner is told about
 * automatic reports for their repository. Only `on` is not a problem to act on.
 */
export function automaticReportsMessage(state: AutomaticReports): { tone: "success" | "attention"; text: string } {
  switch (state) {
    case "on":
      return { tone: "success", text: "Automatic reports are on: LoreHub makes a report for each new revision pushed to its default branch." };
    case "at_limit":
      return { tone: "attention", text: "Automatic reports are off for this repository, because LoreHub already watches as many as it can. Ask your administrator." };
    case "turned_off":
      return { tone: "attention", text: "Your administrator turned automatic reports off for this repository." };
    case "pending":
      return { tone: "success", text: "Automatic reports are being set up for this repository: LoreHub decides within a few minutes. Check this page again later." };
    case "unavailable":
      return { tone: "attention", text: "Automatic reports are not set up for this repository. Ask your administrator if you need them." };
  }
}

/**
 * What a creation request's state means for the person who asked. A complete request says what
 * happened when it completed (F102): owners and sharing can change afterwards, so it never claims
 * who owns or can view the repository now.
 */
export function provisioningMessage(p: Pick<ProvisioningSummary, "name" | "state" | "failure">): string {
  switch (p.state) {
    case "pending":
      return `LoreHub is still creating ${p.name}. You can leave this page; it is finished in the background and appears under Your repositories.`;
    case "complete":
      return `LoreHub created ${p.name} and made you its owner when it was created. Who can view it in LoreHub now is under Manage access.`;
    case "abandoned":
      return `The administrator stopped the request to create ${p.name}. Nothing was shared with you.`;
    case "failed":
      switch (p.failure) {
        case "name_taken": return `The server already has a repository named ${p.name}. Choose another name.`;
        case "invalid_name": return `The server does not accept the name ${p.name}. Choose another name.`;
        case "refused": return "The server refused LoreHub's request to create the repository. Ask your LoreHub administrator.";
        default: return `${p.name} could not be created. Ask your LoreHub administrator.`;
      }
  }
}
