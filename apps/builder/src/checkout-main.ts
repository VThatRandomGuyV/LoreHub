/** The checkout child (checkout.ts): one job over IPC, one answer, and it ends. */
import { CheckoutError, checkoutRevision, redactLoreToken, useLoreAccessToken } from "@lorehub/lore-client";
import type { CheckoutAnswer, CheckoutJob } from "./checkout.ts";

process.once("message", async (message: unknown) => {
  const job = message as CheckoutJob;
  let answer: CheckoutAnswer;
  try {
    useLoreAccessToken(job.accessToken);
    answer = { ok: true, ...await checkoutRevision(job.request) };
  } catch (e) {
    answer = { ok: false, code: e instanceof CheckoutError ? e.code : "failed", message: redactLoreToken((e as Error).message) };
  }
  process.send!(answer, () => process.exit(0));
});
process.once("disconnect", () => process.exit(1)); // the builder is gone
