/** A33.9: the stage 2 JobStore contract tests (store.test.ts), unchanged, on the SQLite store. */
import { after } from "node:test";
import { useHarness } from "../../jobs/test/harness.ts";
import { closeAll, sqliteHarness } from "./sqlite-harness.ts";

useHarness(sqliteHarness);
await import("../../jobs/test/store.test.ts");
after(closeAll);
