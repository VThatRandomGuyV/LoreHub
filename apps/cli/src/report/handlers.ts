/** The file handlers reports are built with. Their ids are recorded in stored reports. */
import type { FileHandler } from "@lorehub/core";
import { godotHandler } from "@lorehub/godot-diff";
import { createUassetHandler, uassetHandler } from "@lorehub/uasset-diff";
import { unityHandler } from "@lorehub/unity-diff";

export const HANDLERS: FileHandler[] = [uassetHandler, godotHandler, unityHandler];

/** HANDLERS with or without graph views (a runner's `graphViews`): the same ids, so the same reports otherwise. */
export const reportHandlers = (graphViews: boolean): FileHandler[] => (graphViews ? HANDLERS : [createUassetHandler({ graphViews: false }), godotHandler, unityHandler]);
