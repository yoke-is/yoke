import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs script without type declarations
import { authorizeUrl, checkTarget, claims, SCOPES } from "./clerk-sign-in-e2e.mjs";

describe("clerk sign-in e2e harness", () => {
  it("builds the authorize URL the way auth.rs does", () => {
    const url = new URL(authorizeUrl("https://x.clerk.accounts.dev", "cid", "http://127.0.0.1:5/callback", "ch", "st"));
    expect(url.origin + url.pathname).toBe("https://x.clerk.accounts.dev/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "cid",
      redirect_uri: "http://127.0.0.1:5/callback",
      scope: SCOPES,
      code_challenge: "ch",
      code_challenge_method: "S256",
      state: "st",
    });
  });

  const ok = { relay: "https://relay-staging.yoke.is", issuer: "https://x.clerk.accounts.dev", email: "a+clerk_test@example.com" };

  it("accepts staging, a dev Clerk instance and a test-mode address", () => {
    expect(() => checkTarget(ok)).not.toThrow();
    expect(() => checkTarget({ ...ok, relay: "http://127.0.0.1:8787" })).not.toThrow();
  });

  it("refuses any other relay, a production Clerk issuer and a real address", () => {
    expect(() => checkTarget({ ...ok, relay: "https://relay.yoke.is" })).toThrow(/refusing relay/);
    expect(() => checkTarget({ ...ok, issuer: "https://clerk.yoke.is" })).toThrow(/development instance/);
    expect(() => checkTarget({ ...ok, email: "someone@example.com" })).toThrow(/test-mode/);
  });

  it("reads JWT claims and leaves an opaque token alone", () => {
    const jwt = ["h", Buffer.from(JSON.stringify({ org_id: "org_1" })).toString("base64url"), "s"].join(".");
    expect(claims(jwt)).toEqual({ org_id: "org_1" });
    expect(claims("opaque")).toBeNull();
  });
});
