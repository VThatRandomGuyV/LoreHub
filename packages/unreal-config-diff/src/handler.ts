/**
 * The Unreal config differ as a LoreHub file handler. Type-only dependency on @lorehub/core:
 * the differ itself does not need core (or any VCS) to run.
 *
 * Typed limitations and one candidate record per change go beside the result (processor
 * version 7 contract), never in it; the report generator validates and bounds them.
 */
import type { FileHandler, HandlerOutput } from "@lorehub/core";
import { acceptsPath, diffBytes, formatText } from "./files.ts";

export const configHandler: FileHandler = {
  id: "unreal-config-diff",
  accepts: acceptsPath,
  diff(before, after): HandlerOutput {
    const { limitations, records, ...result } = diffBytes(before, after);
    return {
      status: result.status, summary: formatText(result), warnings: result.warnings, result,
      ...(limitations && { limitations }), ...(records && { records }),
    };
  },
};
