/**
 * A33.9: the stage 2 property tests (A33.2, A33.3, the 14-claim bound), unchanged, on the SQLite
 * store. Every A33.2 sequence is also run on the in-memory store and must give the same answers,
 * final states, histories and attempt records (property.test.ts).
 */
import { after } from "node:test";
import { useHarness } from "../../jobs/test/harness.ts";
import { closeAll, sqliteHarness } from "./sqlite-harness.ts";

useHarness(sqliteHarness);
await import("../../jobs/test/property.test.ts");
after(closeAll);
