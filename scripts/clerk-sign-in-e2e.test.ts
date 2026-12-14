import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs script without type declarations
import { authorizeUrl, checkTarget, claims, SCOPES, signInStart, verdict } from "./clerk-sign-in-e2e.mjs";

const jwt = (body: string) => ["h", Buffer.from(body).toString("base64url"), "s"].join(".");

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

  it("asks for the scopes auth.rs asks for", () => {
    const rs = readFileSync(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
    expect(rs).toMatch(/const SCOPES: &str = "([^"]*)";/);
    expect(rs.match(/const SCOPES: &str = "([^"]*)";/)?.[1]).toBe(SCOPES);
  });

  const ok = { relay: "https://relay-staging.yoke.is", issuer: "https://x.clerk.accounts.dev", email: "a+clerk_test@example.com" };

  it("accepts staging, a dev Clerk instance and a test-mode address", () => {
    expect(() => checkTarget(ok)).not.toThrow();
    expect(() => checkTarget({ ...ok, relay: "http://127.0.0.1:8787" })).not.toThrow();
    expect(() => checkTarget({ ...ok, email: "qa1+clerk_test_s1@example.com" })).not.toThrow();
  });

  it("refuses any other relay, including lookalikes", () => {
    for (const relay of ["https://relay.yoke.is", "https://relay-staging.yoke.is.evil.com", "http://relay-staging.yoke.is", "http://localhost:8787"])
      expect(() => checkTarget({ ...ok, relay })).toThrow(/refusing relay/);
  });

  it("refuses a production Clerk issuer and addresses that are not test-mode", () => {
    expect(() => checkTarget({ ...ok, issuer: "https://clerk.yoke.is" })).toThrow(/development instance/);
    for (const email of ["someone@example.com", "a@x+clerk_test.com", "foo@x.com+clerk_test"])
      expect(() => checkTarget({ ...ok, email })).toThrow(/test-mode/);
  });

  it("reads JWT claims and leaves opaque or broken tokens alone", () => {
    expect(claims(jwt('{"org_id":"org_1"}'))).toEqual({ org_id: "org_1" });
    expect(claims("opaque")).toBeNull();
    expect(claims(jwt("not json"))).toBeNull();
  });

  it("verdict passes only a token that names an organization", () => {
    expect(verdict(claims(jwt('{"org_id":"org_1"}'))).pass).toBe(true);
    expect(verdict(claims(jwt('{"sub":"user_1"}')))).toEqual({ pass: false, why: expect.stringMatching(/Project access is not ready yet/) });
    expect(verdict(null).pass).toBe(false);
  });

  it("starts a sharing sign-in at the relay's page with resume=, as auth.rs does, and a join directly", () => {
    const authorize = authorizeUrl("https://x.clerk.accounts.dev", "cid", "http://127.0.0.1:5/callback", "ch", "st");
    const start = new URL(signInStart("app", "https://relay-staging.yoke.is/", authorize));
    expect(start.origin + start.pathname).toBe("https://relay-staging.yoke.is/sign-in");
    expect([...start.searchParams.keys()]).toEqual(["resume"]);
    expect(start.searchParams.get("resume")).toBe(authorize);
    expect(start.search).not.toMatch(/resume=.*[&?=]/);
    expect(signInStart("join", "https://relay-staging.yoke.is", authorize)).toBe(authorize);
    const rs = readFileSync(new URL("../src-tauri/src/auth.rs", import.meta.url), "utf8");
    expect(rs).toContain('"{}/sign-in?resume={}"');
  });
});
