/**
 * Who and when, for a revision (docs/design/replay-findings-bulk-plan.md, section 9): the recorded
 * author and committer names (claims, not verified accounts) and the Git times when valid, else
 * Lore's timestamp. Nothing else from the revision's metadata is shown.
 */
import type { RevisionSummary } from "@lorehub/api-types";
import { AUTHOR_UNKNOWN, NAME_NOTE, peopleOf, timesOf, type Times } from "../lib/authors.ts";
import { formatTime } from "../lib/format.ts";
import { visibleName } from "../lib/text.ts";

type GitTime = Extract<Times, { kind: "git" }>["authored"];

/** A Git time: its original offset on the page, local time beside it (`full`) or in the title. */
function When({ t, full }: { t: GitTime; full: boolean }) {
  const iso = new Date(t.ms).toISOString();
  return full
    ? <time dateTime={iso}>{t.original} <span className="text-muted/80">({t.local} local time)</span></time>
    : <time dateTime={iso} title={`${t.original} (in Git)`}>{t.local}</time>;
}

export function Byline({ revision, full = false }: { revision: RevisionSummary; full?: boolean }) {
  const people = peopleOf(revision);
  const times = timesOf(revision);
  return (
    <>
      <span title={NAME_NOTE}>
        {people.author === null ? AUTHOR_UNKNOWN : <>Authored by <span className="font-medium text-fg">{visibleName(people.author)}</span></>}
        {people.committer !== null && <> · committed by <span className="font-medium text-fg">{visibleName(people.committer)}</span></>}
      </span>
      {" · "}
      {times.kind === "git" ? (
        <>
          authored <When t={times.authored} full={full} />
          {times.committed && <> · committed <When t={times.committed} full={full} /> (in Git)</>}
        </>
      ) : (
        <>dated {formatTime(times.dated)}</>
      )}
    </>
  );
}
