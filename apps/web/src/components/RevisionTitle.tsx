/** A revision's title: the first line of its message, or a stand-in in italics, which no one wrote. */
import type { RevisionSummary } from "@lorehub/api-types";
import { mergeTitle, type Merged } from "../lib/merge.ts";
import { firstLine, visibleMessage } from "../lib/text.ts";

const StandIn = ({ text, title }: { text: string; title?: string }) => <span className="font-normal text-muted italic" title={title}>{text}</span>;

/** `merged`: what a merge brought in, when the page has looked it up (issue #79). */
export function RevisionTitle({ revision: r, merged }: { revision: RevisionSummary; merged?: Merged }) {
  const merge = mergeTitle(r, merged);
  if (merge !== null) return <StandIn text={merge} title="This merge has no message" />;
  if (r.message === null) return <StandIn text="No message" />;
  return visibleMessage(firstLine(r.message)) || <StandIn text="Empty message" />;
}
