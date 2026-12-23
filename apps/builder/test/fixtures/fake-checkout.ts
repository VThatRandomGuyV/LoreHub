// Stands in for checkout-main.ts: writes one file named after the revision it was asked for.
// Revision "e…" can't be checked out, "d…" never ends, and "f…" breaks off without an answer.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckoutAnswer, CheckoutJob } from "../../src/checkout.ts";

process.once("message", (message: unknown) => {
  const { request: { directory, revision, repositoryId }, accessToken } = message as CheckoutJob;
  const answer = (a: CheckoutAnswer) => process.send!(a, () => process.exit(0));
  if (revision.startsWith("d")) return void setInterval(() => {}, 1000);
  if (revision.startsWith("f")) {
    console.error("the SDK crashed");
    process.exit(7);
  }
  if (revision.startsWith("e")) return answer({ ok: false, code: "unsupported_content", message: "\"lib\" is a link to another repository, which a build can't check out" });
  writeFileSync(join(directory, "revision.txt"), `${repositoryId} ${revision} ${accessToken}`);
  answer({ ok: true, files: 1, bytes: 100 });
});
