/** The file handlers reports are built with. Their ids are recorded in stored reports. */
import type { FileHandler } from "@lorehub/core";
import { uassetHandler } from "@lorehub/uasset-diff";

export const HANDLERS: FileHandler[] = [uassetHandler];
