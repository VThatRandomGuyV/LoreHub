/** Package-internal: the connection of each open store, for `testing.ts` only (never exported from index.ts). */
import type { Database } from "./driver.ts";

export const connections = new WeakMap<object, Database>();
