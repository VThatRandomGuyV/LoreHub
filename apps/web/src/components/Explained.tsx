/**
 * A short message in plain words, and what it leaves out only when the reader asks for it ("Show
 * details"): the exact reason, the notes behind it, sizes and codes. The short message must be true
 * without its details. For a message with nothing more to say, use plain text instead.
 */
import { useId, useState, type ReactNode } from "react";

export function Explained({ children, actions, details, about, className = "" }: {
  /** The short message. Without one, the line is only the way to the details. */
  children?: ReactNode;
  /** Buttons or links beside the message, before "Show details". */
  actions?: ReactNode;
  /** Drawn only while open. */
  details: ReactNode;
  /** What the details are about, for screen readers: a page can have many of these. */
  about?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={className}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        {children && <div className="min-w-0">{children}</div>}
        {actions}
        <button type="button" aria-expanded={open} {...(open && { "aria-controls": id })} onClick={() => setOpen(!open)} className="rounded text-link hover:underline">
          {open ? "Hide details" : "Show details"}{about !== undefined && <span className="sr-only"> of {about}</span>}
        </button>
      </div>
      {open && <div id={id} className="mt-1 mb-1 min-w-0 break-words">{details}</div>}
    </div>
  );
}
