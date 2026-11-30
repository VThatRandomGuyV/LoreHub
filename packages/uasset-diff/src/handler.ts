/**
 * The uasset differ as a LoreHub file handler. Type-only dependency on
 * @lorehub/core: the differ itself does not need core (or any VCS) to run.
 */
import type { FileHandler } from "@lorehub/core";
import { diffBytes, formatText } from "./files.ts";

export const uassetHandler: FileHandler = {
  id: "uasset-diff",
  accepts: path => /\.(uasset|umap)$/i.test(path),
  diff(before, after) {
    const result = diffBytes(before, after);
    return { status: result.status, summary: formatText(result), warnings: result.warnings, result };
  },
};
