/** Repository file content shown as text: always text nodes, never HTML. */
import { useEffect, useMemo, useState } from "react";
import { Banner, LinkButton } from "@primer/react";
import { DownloadIcon } from "@primer/octicons-react";
import { createDownloadLink, linkFor, revokeDownloadLink, type DownloadLink } from "../lib/download.ts";
import { hasBidiControls, splitLines } from "../lib/text.ts";

/** A notice for text containing bidirectional control characters, which can make code read differently than it runs. */
export function BidiWarning({ text }: { text: string }) {
  if (!hasBidiControls(text)) return null;
  return (
    <Banner variant="warning" layout="compact" hideTitle title="Bidirectional text" className="mb-2" role="note"
      description="This file contains bidirectional Unicode control characters. The text may be displayed in a different order than it is stored." />
  );
}

/** Line numbers beside the text, in two preformatted blocks (cheap even for large files; numbers aren't copied). */
export function LineNumberedText({ text }: { text: string }) {
  const lines = useMemo(() => splitLines(text), [text]);
  const numbers = useMemo(() => lines.map((_, i) => i + 1).join("\n"), [lines]);
  return (
    <div className="flex overflow-x-auto rounded-b-md font-mono text-xs leading-5">
      <pre aria-hidden="true" className="sticky left-0 shrink-0 bg-canvas px-4 py-2 text-right text-muted/70 select-none">{numbers}</pre>
      <pre className="grow px-3 py-2 whitespace-pre">{lines.join("\n")}</pre>
    </div>
  );
}

/**
 * A download link for bytes already fetched (and identity-checked), through a blob: URL.
 * The link is shown only while it was made for exactly these bytes and this name (F013;
 * lib/download.ts); it is revoked when the file changes or the page unmounts.
 */
export function DownloadBytes({ bytes, fileName }: { bytes: Uint8Array; fileName: string }) {
  const [link, setLink] = useState<DownloadLink | null>(null);
  useEffect(() => {
    const created = createDownloadLink(bytes, fileName);
    setLink(created);
    return () => revokeDownloadLink(created);
  }, [bytes, fileName]);
  const current = linkFor(link, bytes, fileName);
  if (!current) return null;
  return <LinkButton href={current.url} download={current.fileName} size="small" leadingVisual={DownloadIcon}>Download</LinkButton>;
}
