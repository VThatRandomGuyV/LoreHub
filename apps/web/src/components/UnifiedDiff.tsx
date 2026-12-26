/**
 * The parts of a unified semantic diff (PR #62), drawn as GitHub draws a unified diff: a gutter
 * with − or +, a light red or green line, the changed part of a value on a stronger background,
 * and context lines on the hunk colour. Colours are Primer's own diff tokens (index.css), so they
 * follow the theme. The marker and a screen-reader word say what each line is; colour never does
 * on its own.
 *
 * Every string comes from the repository: text nodes only, with invisible characters made visible.
 * Lines wrap at spaces only; a token too long for the line (a hash, a path) scrolls inside the
 * file's box instead of breaking.
 */
import type { ReactNode } from "react";
import { opMarker } from "../lib/report.ts";
import { showSpaces, visibleMessage, visibleName } from "../lib/text.ts";
import { swatchFill, type ShownValue } from "../lib/valueformat.ts";
import { toneOf, type PathPart, type Tone, type ValueLine } from "../lib/unified.ts";

const LINE: Record<Tone, { row: string; gutter: string; word: string }> = {
  add: { row: "bg-add-soft", gutter: "bg-add-num text-fg", word: "bg-add-word" },
  del: { row: "bg-del-soft", gutter: "bg-del-num text-fg", word: "bg-del-word" },
  neutral: { row: "bg-canvas", gutter: "bg-subtle text-muted", word: "" },
};

/**
 * The text of a line: wraps at spaces at the visible width of the diff (a size container), never
 * inside a number or a name; a token wider than that widens only the scrollable area (min-content).
 */
export const TEXT_CELL = "min-w-min max-w-[calc(100cqw-1.5rem)] px-2 whitespace-pre-wrap break-normal";

/** A part of a text its place on the page already says: not drawn or copied, still read by a screen reader. */
const Implied = ({ text }: { text: string }) => (text === "" ? null : <span className="sr-only select-none">{visibleMessage(text)}</span>);

/**
 * Diff lines, full width. Rows rather than a table: a table gives every row the width of its widest
 * line, so one long hash would push every other line's end out of view on a narrow screen.
 */
export function DiffRegion({ label, compact = false, children }: { label: string; compact?: boolean; children: ReactNode }) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="@container overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2">
      <div className={`w-max min-w-full font-mono ${compact ? "text-xs leading-[18px]" : "text-xs leading-5"}`}>{children}</div>
    </div>
  );
}

function Gutter({ tone, marker, word }: { tone: Tone; marker: string; word: string }) {
  return (
    <span className={`w-6 shrink-0 text-center select-none ${LINE[tone].gutter}`}>
      <span aria-hidden="true">{marker}</span><span className="sr-only">{word}</span>
    </span>
  );
}

function Swatch({ value }: { value: ShownValue }) {
  if (!value.rgba) return null;
  return (
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" className="mr-1 inline-block align-[-1px]">
      {/* A see-through colour lies on its own chequered ground, so that it looks the same on a light and a dark page. */}
      {value.rgba[3] < 1 && <><rect x="1" y="1" width="10" height="10" fill="#fff" /><path d="M1 1h5v10h5V6H1z" fill="#ccc" /></>}
      <rect x="0.5" y="0.5" width="11" height="11" rx="2" fill={swatchFill(value.rgba)} stroke="currentColor" strokeOpacity="0.3" />
    </svg>
  );
}

/** What a line leaves out or unsaid, after it: `(shortened; there may be more differences)`. */
function Remarks({ of }: { of: Array<string | false | null | undefined> }) {
  const said = of.filter(Boolean);
  return said.length > 0 && <span className="ml-1 font-sans text-xs text-muted">({said.join("; ")})</span>;
}

/** A value line: `− Label: previous` or `+ Label: new`, the differing part marked. */
export function ValueRow({ line, paired, trailing }: { line: ValueLine; paired: boolean; trailing?: ReactNode }) {
  const tone: Tone = line.side === "before" ? "del" : "add";
  const word = paired ? (line.side === "before" ? "before:" : "after:") : (line.side === "before" ? "removed:" : "added:");
  return (
    <div className={`flex ${LINE[tone].row}`} data-line={tone}>
      <Gutter tone={tone} marker={tone === "del" ? "−" : "+"} word={word} />
      <div className={TEXT_CELL}>
        <span title={line.field === line.label ? undefined : visibleName(line.field)}>{visibleName(line.label)}</span>
        <span className="text-muted">: </span>
        {line.placeholder
          ? <span className="font-sans text-muted italic" title="The file does not save this value on this side, so it is the engine's default there. LoreHub does not know that default.">{line.value.text}</span>
          : (
            <span title={line.display ? `${visibleName(line.value.exact)} (as shown by the reader: not an exact value)` : visibleName(line.value.exact)}>
              <Swatch value={line.value} />
              {line.pieces.map((p, i) => p.changed
                ? <span key={i} className={`rounded-sm ${LINE[tone].word}`}>{showSpaces(visibleName(p.text))}</span>
                : <span key={i}>{showSpaces(visibleName(p.text))}</span>)}
            </span>
          )}
        <Remarks of={[line.value.cut && !line.placeholder && "shortened", line.remark]} />
        {line.note !== undefined && <span className="ml-2 font-sans text-xs text-muted">({line.note})</span>}
        {trailing}
      </div>
    </div>
  );
}

/**
 * A row in its original wording, as sent: coloured by its op (added, removed, otherwise neutral). In
 * a tree, `indent` is its step's padding class and `shown` the part of the text (from, to) that is
 * drawn; the whole text is then its title. `remark`: what its values leave unsaid.
 */
export function TextRow({ op, text, cut, remark = null, trailing, below, indent = "", shown = [0, text.length] }: {
  op: string; text: string; cut: boolean; remark?: string | null; trailing?: ReactNode; below?: ReactNode; indent?: string; shown?: [number, number];
}) {
  const tone = toneOf(op);
  const { marker, word } = opMarker(op);
  const [from, to] = shown;
  const whole = from === 0 && to === text.length;
  return (
    <div className={`flex ${LINE[tone].row}`} data-line={tone}>
      <Gutter tone={tone} marker={marker} word={`${visibleName(word)}:`} />
      <div className={`${TEXT_CELL} ${indent}`}>
        <Implied text={text.slice(0, from)} />
        <span title={whole ? undefined : visibleMessage(text)}>{showSpaces(visibleMessage(text.slice(from, to)))}</span>
        <Implied text={text.slice(to)} />
        <Remarks of={[cut && "text shortened", remark]} />
        {trailing}
        {below}
      </div>
    </div>
  );
}

/**
 * Changes that can't be shown as values (data LoreHub can't read): an amber note line, marked `!`,
 * never a pair of red and green lines. The text itself says "not supported".
 */
export function NoteRow({ text, trailing }: { text: string; trailing?: ReactNode }) {
  return (
    <div className="flex bg-chg-soft" data-line="note">
      <span className="w-6 shrink-0 bg-chg-soft text-center text-chg select-none">
        <span aria-hidden="true">!</span>
      </span>
      <div className={`${TEXT_CELL} font-sans`}>
        {showSpaces(visibleMessage(text))}
        {trailing}
      </div>
    </div>
  );
}

/** The object the lines below belong to: its whole path, like a hunk header. */
export function ContextRow({ path, id }: { path: PathPart[]; id?: string }) {
  return (
    <div className="border-y border-line-muted bg-hunk" data-line="context">
      <div className="max-w-[100cqw] px-2 py-0.5 break-words text-muted">
        {path.map((p, i) => (
          <span key={i}>
            {i > 0 && <span aria-hidden="true"> › </span>}
            {i > 0 && <span className="sr-only">, </span>}
            <span className={i === path.length - 1 ? "font-semibold text-fg" : ""}>{visibleName(p.label)}</span>
            {p.cut && <span className="font-sans text-[11px]"> (name shortened)</span>}
          </span>
        ))}
        {id !== undefined && <span className="ml-2 font-sans text-[11px]" title="Another object in this file has the same name">id {visibleName(id)}</span>}
      </div>
    </div>
  );
}

/** A gap between lines of different places in a file (GitHub's hunk separator): nothing above applies below. */
export function GapRow() {
  return (
    <div className="border-y border-line-muted bg-hunk px-2 leading-4 text-muted" data-line="gap">
      <span aria-hidden="true">⋯</span><span className="sr-only">Elsewhere in this file:</span>
    </div>
  );
}

/** A heading of a group of lines (Nodes, Settings, Repeated changes …), with the changes it holds. */
export function CategoryRow({ text, count, title }: { text: string; count: number; title?: string }) {
  return (
    <div className="border-y border-line bg-subtle" data-line="category" title={title === undefined ? undefined : visibleName(title)}>
      <div className="max-w-[100cqw] px-2 py-1 font-sans text-xs font-semibold break-words text-fg">
        {visibleName(text)} <span className="font-normal text-muted">· {count.toLocaleString("en-US")}</span>
      </div>
    </div>
  );
}

/** A plain line under a change (a fold's objects, a note), with no marker. */
export function PlainRow({ children }: { children: ReactNode }) {
  return (
    <div className="flex bg-canvas">
      <span className="w-6 shrink-0 bg-subtle" />
      <div className={`${TEXT_CELL} py-0.5`}>{children}</div>
    </div>
  );
}
