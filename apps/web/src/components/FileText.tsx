/** Repository file content shown as text: always text nodes, never HTML. */
import { useEffect, useMemo, useState } from "react";
import { hasBidiControls, splitLines } from "../lib/text.ts";

/** A notice for text containing bidirectional control characters, which can make code read differently than it runs. */
export function BidiWarning({ text }: { text: string }) {
  if (!hasBidiControls(text)) return null;
  return (
    <p role="note" className="mb-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
      This file contains bidirectional Unicode control characters. The text may be displayed in a different order than it is stored.
    </p>
  );
}

/** Line numbers beside the text, in two preformatted blocks (cheap even for large files; numbers aren't copied). */
export function LineNumberedText({ text }: { text: string }) {
  const lines = useMemo(() => splitLines(text), [text]);
  const numbers = useMemo(() => lines.map((_, i) => i + 1).join("\n"), [lines]);
  return (
    <div className="flex overflow-x-auto rounded-md border border-neutral-200 font-mono text-[13px] leading-5">
      <pre aria-hidden="true" className="sticky left-0 shrink-0 bg-neutral-50 px-3 py-2 text-right text-neutral-400 select-none">{numbers}</pre>
      <pre className="grow px-3 py-2 whitespace-pre">{lines.join("\n")}</pre>
    </div>
  );
}

/** A download link for bytes already fetched (and identity-checked), through a blob: URL revoked on unmount. */
export function DownloadBytes({ bytes, fileName, className }: { bytes: Uint8Array; fileName: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [bytes]);
  if (!url) return null;
  return <a href={url} download={fileName} className={className ?? "text-blue-700 hover:underline"}>Download</a>;
}
