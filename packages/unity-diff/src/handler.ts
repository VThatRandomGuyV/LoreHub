/**
 * The Unity differ as a LoreHub file handler. Type-only dependency on @lorehub/core: the
 * differ itself needs neither core, nor the Unity editor, nor any version control system.
 *
 * The result follows the shared engine-handler contract (docs/report-api.md, "Engine
 * handlers"): `changes` has one element per leading summary line, `identical` is set for every
 * comparison, and `before.class` / `after.class` label the asset.
 */
import type { FileHandler, HandlerOutput } from "@lorehub/core";
import { acceptsPath, diffBytes, formatText } from "./files.ts";

export const unityHandler: FileHandler = {
  id: "unity-diff",
  accepts: acceptsPath,
  diff(before, after, path): HandlerOutput {
    const { limitations, records, ...result } = diffBytes(before, after, { path });
    // Typed codes and candidate records go beside the result (processor version 7), never in it.
    return {
      status: result.status, summary: formatText(result), warnings: result.warnings, result,
      ...(limitations && { limitations }), ...(records && { records }),
    };
  },
};
