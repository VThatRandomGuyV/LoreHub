/**
 * What the app says about a file whose changes it can't all show: "Partly supported" or "Not
 * supported", with the exact reasons only when the reader asks for them ("Show details",
 * components/Explained.tsx). Pure: no DOM, no React.
 *
 * The state comes from typed evidence only (report.ts `fileSignals`, the records' own kinds), never
 * from text. The short words must stay true without the details: they never say that nothing changed,
 * and always say that something may be missing.
 */
import type { ReportFile } from "@lorehub/api-types";
import { isEngineHandler, recordsOf, wording } from "./changeview.ts";
import { changesFound, fileSignals } from "./report.ts";

export type Support =
  /** Some of its changes are shown; others can't be. */
  | "partly"
  /** None of its changes can be shown: LoreHub does not read the file, or only data it can't read changed. */
  | "none"
  /** Supported, but it has more changes than the report keeps. */
  | "cut";

export const SUPPORT: Record<Support, { label: string; line: string }> = {
  partly: { label: "Partly supported", line: "Some changes in this file are not supported, so they may be missing here." },
  none: { label: "Not supported", line: "The changes in this file are not supported." },
  cut: { label: "Not all listed", line: "This file has more changes than LoreHub lists." },
};

/** Whether every change found is one whose values LoreHub can't read. Unknown rows count as readable. */
function onlyUndecoded(file: ReportFile): boolean {
  const s = file.semantic!;
  if (changesFound(s) === 0) return true;
  if (!isEngineHandler(file.handler) || s.eventsNotStored > 0 || s.eventsShown !== s.eventCount) return false;
  const handler = file.handler;
  const { state, items } = recordsOf(file);
  return state === "stored" && items.length === s.eventCount && items.every(r => wording(handler, r)?.undecoded !== undefined);
}

/**
 * How far LoreHub supports a file's changes, or null when nothing is known to be missing because of
 * that (complete, compared generically, or not compared for another reason such as a limit).
 */
export function supportOf(file: ReportFile): Support | null {
  if (file.code === "handler_unsupported") return "none";
  const c = fileSignals(file).completeness;
  if (c?.state !== "incomplete") return null;
  // Without typed reasons (an older report) only the status says that parts were left out.
  const reasons = c.codes?.filter(code => code !== "unverified_class" && code !== "changes_truncated");
  if (file.semantic!.status !== "partial" || reasons?.length === 0) return "cut";
  return onlyUndecoded(file) ? "none" : "partly";
}
