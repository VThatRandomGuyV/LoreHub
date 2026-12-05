/**
 * Lease tokens (sections 5, 7.1 and 12). A token is 256 random bits handed to the runner once
 * at claim time; the job keeps only its SHA-256. A presented token is hashed and compared with
 * the stored hash in constant time (`crypto.timingSafeEqual`), never with `===`.
 *
 * `node:crypto` is the only Node module this package uses: hashing and the constant-time
 * comparison; no filesystem, network or database.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const HASH_HEX = /^[0-9a-f]{64}$/;

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isTokenHash(value: unknown): value is string {
  return typeof value === "string" && HASH_HEX.test(value);
}

/**
 * Whether `token` hashes to `tokenHash`, compared in constant time over the 32-byte digests.
 * A malformed stored hash never matches (it is still compared, against itself, so the time
 * spent does not depend on where the inputs differ).
 */
export function tokenMatches(token: unknown, tokenHash: string): boolean {
  const presented = createHash("sha256").update(typeof token === "string" ? token : "", "utf8").digest();
  if (!isTokenHash(tokenHash)) {
    timingSafeEqual(presented, presented);
    return false;
  }
  const equal = timingSafeEqual(presented, Buffer.from(tokenHash, "hex"));
  return equal && typeof token === "string";
}
