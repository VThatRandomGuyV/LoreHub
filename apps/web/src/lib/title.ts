/**
 * What the browser tab is called (#83): the most specific part first, because a tab cuts the end,
 * so that several open files, revisions or repositories can be told apart. Pure: no DOM.
 */

/** Longest part of a title: the first line of a commit message can be a whole paragraph. */
const MAX_PART = 100;

const cut = (part: string): string => {
  const chars = [...part.slice(0, 2 * MAX_PART + 2)]; // whole characters, never half of one
  return chars.length > MAX_PART ? `${chars.slice(0, MAX_PART - 1).join("").trimEnd()}…` : part;
};

/** `parts` as the page shows them (visibleName, visibleMessage); empty ones are left out. */
export const pageTitle = (parts: readonly string[]): string => [...parts.filter(p => p !== "").map(cut), "LoreHub"].join(" · ");

/** A file or folder and where it is read: a branch's name or a short revision id, which alone stands for the repository's root. */
export const atTitle = (name: string, ref: string): string => (name === "" ? ref : `${name} at ${ref}`);
