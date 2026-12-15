/**
 * Authors and times of a revision (docs/design/replay-findings-bulk-plan.md, section 9; G1.5 PR 3).
 *
 * The names are what whoever pushed the revision recorded in `created-by` and `committed-by`:
 * claims, not verified accounts. The API already applies the section 9 rules; they are applied
 * here again, so a name shaped like an email address, or with control or bidirectional characters,
 * is never shown even by an older or misbehaving server. No other metadata is read.
 *
 * Times: the Git author and committer times when both are present and valid, in their original
 * offset and in local time; otherwise Lore's own timestamp ("dated").
 */
import type { GitDate, RevisionSummary } from "@lorehub/api-types";

export const AUTHOR_UNKNOWN = "Author unknown";
export const NAME_NOTE = "Recorded in the revision; not a verified account";

const MAX_NAME = 256;
/** C0 and C1 controls, and the bidirectional embeddings, overrides and isolates. */
const FORBIDDEN = new RegExp(`[${[[0x00, 0x1f], [0x7f, 0x9f], [0x202a, 0x202e], [0x2066, 0x2069]].map(([a, b]) => `${String.fromCharCode(a!)}-${String.fromCharCode(b!)}`).join("")}]`);
/** `x@y.z` anywhere, or `<…@…>`: an email address is never shown (section 9). */
const EMAIL = /\S@\S+\.\S|<[^>]*@[^>]*>/;

/** A recorded name as it may be shown, or null ("Author unknown"). */
export function recordedName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.trim();
  if (name.length === 0 || name.length > MAX_NAME || FORBIDDEN.test(name) || EMAIL.test(name)) return null;
  return name;
}

export interface People {
  /** null: "Author unknown". */
  author: string | null;
  /** Shown only when recorded, valid and different from the author. */
  committer: string | null;
}

export function peopleOf(r: Pick<RevisionSummary, "author" | "committer">): People {
  const author = recordedName(r.author);
  const committer = recordedName(r.committer ?? null);
  return { author, committer: committer !== null && committer !== author ? committer : null };
}

const OFFSET = /^([+-])(\d{2})(\d{2})$/;
/** Git offsets are at most 14 hours from UTC in practice; anything else is not trusted. */
const MAX_OFFSET_MINUTES = 14 * 60;
/** JavaScript's Date range, in milliseconds either side of the epoch. */
const MAX_MS = 8.64e15;

/** The offset of a Git time in minutes east of UTC, or null when it is not a valid `±hhmm`. */
export function offsetMinutes(offset: string): number | null {
  const m = OFFSET.exec(offset);
  if (!m) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  if (Number(m[3]) >= 60 || minutes > MAX_OFFSET_MINUTES) return null;
  return m[1] === "-" ? -minutes : minutes;
}

/**
 * A Git time that can be shown: whole seconds and a valid offset, with both the instant and the
 * instant shifted by its offset inside the Date range (F176: a time at the edge of the range,
 * shifted past it, would make the date formatter throw).
 */
export function validGitDate(d: GitDate | undefined | null): d is GitDate {
  if (!d || !Number.isSafeInteger(d.seconds)) return false;
  const offset = offsetMinutes(d.offset);
  if (offset === null) return false;
  const ms = d.seconds * 1000, shifted = ms + offset * 60_000;
  return Math.abs(ms) <= MAX_MS && Math.abs(shifted) <= MAX_MS;
}

const ORIGINAL = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export interface GitTime { original: string; local: string; ms: number }

/** A Git time in its own offset, `13 Dec 2026, 14:05 +0100`, and in local time; null when it can't be shown. */
export function gitTime(d: GitDate): GitTime | null {
  if (!validGitDate(d)) return null;
  const ms = d.seconds * 1000;
  try {
    return { original: `${ORIGINAL.format(new Date(ms + offsetMinutes(d.offset)! * 60_000))} ${d.offset}`, local: new Date(ms).toLocaleString(), ms };
  } catch {
    return null; // A formatter that still refuses the date: the Lore timestamp stands.
  }
}

export type Times =
  | { kind: "git"; authored: GitTime; committed: GitTime | null }
  | { kind: "lore"; dated: number | null };

/** Git times when both can be shown (committed only when it differs), else Lore's timestamp. */
export function timesOf(r: Pick<RevisionSummary, "timestamp" | "gitDates">): Times {
  const g = r.gitDates;
  const authored = g ? gitTime(g.authored) : null, committed = g ? gitTime(g.committed) : null;
  if (g && authored && committed) {
    const same = g.authored.seconds === g.committed.seconds && g.authored.offset === g.committed.offset;
    return { kind: "git", authored, committed: same ? null : committed };
  }
  return { kind: "lore", dated: r.timestamp };
}
