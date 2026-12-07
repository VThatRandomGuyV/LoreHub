// Test fixtures for identity and authorization (item 4): development access for route tests that
// are not about access, and a synthetic Cloudflare Access issuer (its own RS256 keys, never a
// real team's) that signs application tokens.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { Access } from "../src/access.ts";

/** Development mode: no identity, everything readable. For route tests that are not about access. */
export const DEV_ACCESS = new Access({ mode: "development" }, {
  serverKeys: new Map(),
  store: () => { throw new Error("development access reads no store"); },
});

export const TEAM_DOMAIN = "https://lorehub-test.cloudflareaccess.com";
export const AUDIENCE = "f".repeat(64);

/** An Access-like issuer with its own key pair; `keys` is what the API verifies with. */
export interface TestIssuer {
  keys: JWTVerifyGetKey;
  /** A token for `subject` (default claims: this issuer, audience, an hour of validity, the email). */
  token(subject: string, claims?: JWTPayload & { email?: string }, options?: { expiresIn?: string | number; issuedAt?: number }): Promise<string>;
}

export async function testIssuer(kid = "test-key-1"): Promise<TestIssuer> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return {
    keys: createLocalJWKSet({ keys: [jwk] }),
    token: async (subject, claims = {}, options = {}) => {
      const jwt = new SignJWT({ email: `${subject}@example.com`, type: "app", ...claims })
        .setProtectedHeader({ alg: "RS256", kid })
        .setIssuer(TEAM_DOMAIN).setAudience(AUDIENCE).setSubject(subject)
        .setIssuedAt(options.issuedAt).setExpirationTime(options.expiresIn ?? "1h");
      if (claims.iss !== undefined) jwt.setIssuer(claims.iss);
      if (claims.aud !== undefined) jwt.setAudience(claims.aud);
      return jwt.sign(privateKey);
    },
  };
}
