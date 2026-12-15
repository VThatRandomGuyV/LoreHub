/**
 * The Godot differ as a LoreHub file handler. Type-only dependency on @lorehub/core: the
 * differ itself needs neither core nor any version control system to run.
 *
 * The result follows the shared engine-handler contract (docs/report-api.md, "Engine
 * handlers"): `changes` has one element per leading summary line, `identical` is set for every
 * comparison, and `before.class` / `after.class` label the asset.
 */
import type { FileHandler, HandlerOutput } from "@lorehub/core";
import { acceptsPath, diffPath, formatText } from "./files.ts";

export const godotHandler: FileHandler = {
  id: "godot-diff",
  accepts: acceptsPath,
  diff(before, after, path): HandlerOutput {
    // Scenes and resources (diff.ts), or project.godot (project.ts), by path.
    const { limitations, records, ...result } = diffPath(path, before, after);
    // Typed codes and candidate records go beside the result (processor version 7), never in it.
    return {
      status: result.status, summary: formatText(result), warnings: result.warnings, result,
      ...(limitations && { limitations }), ...(records && { records }),
    };
  },
};
