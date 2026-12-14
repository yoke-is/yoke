import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const partner = "spk_test_fake_partner";
const secret = "sk_test_fake_clerk_secret";
let settings: Env;
let bearer: string;
let sparkleStatus = 204;
let clerkStatus = 200;
const seen: { url: string; method: string; headers: Headers }[] = [];

beforeEach(async () => {
  settings = { ...env, SPARKLE_PARTNER_KEY: partner, CLERK_SECRET_KEY: secret, CLERK_API_URL: "https://api.clerk.test", ROOMS_RL: { limit: async () => ({ success: true }) } } as Env;
  sparkleStatus = 204;
  clerkStatus = 200;
  seen.length = 0;
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject("user_me").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    seen.push({ url: url.href, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    expect(init?.redirect).toBe("error");
    const status = url.origin === "https://sparkle.test" ? sparkleStatus : url.origin === "https://api.clerk.test" ? clerkStatus : 599;
    // Upstream bodies carry both secrets, so a leak shows up in the response text.
    return new Response(status === 204 ? null : `${partner} ${secret}`, { status });
  });
});
afterEach(() => vi.restoreAllMocks());

function call(auth = bearer, method = "DELETE") {
  // The query names someone else: the route must ignore it and act on the token's subject.
  return worker.fetch(new Request("https://relay.test/api/account?user=user_victim", { method, headers: { authorization: `Bearer ${auth}` } }), settings);
}

describe("DELETE /api/account", () => {
  it("purges the verified person's Memory before deleting their Clerk user", async () => {
    const response = await call();
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(seen.map((r) => [r.method, r.url])).toEqual([
      ["DELETE", "https://sparkle.test/public/v1/partner/members/user_me"],
      ["DELETE", "https://api.clerk.test/v1/users/user_me"],
    ]);
    expect(seen[0].headers.get("x-api-key")).toBe(partner);
    expect(seen[1].headers.get("authorization")).toBe(`Bearer ${secret}`);
  });

  it("refuses forged tokens, other methods and exhausted quotas without calling anyone", async () => {
    expect((await call("forged")).status).toBe(401);
    expect((await call(bearer, "POST")).status).toBe(405);
    settings.ROOMS_RL = { limit: async () => ({ success: false }) };
    expect((await call()).status).toBe(429);
    expect(seen).toHaveLength(0);
  });

  it("is unavailable without the Clerk secret or the Sparkle partner key", async () => {
    settings.CLERK_SECRET_KEY = undefined;
    expect((await call()).status).toBe(503);
    settings.CLERK_SECRET_KEY = secret;
    settings.SPARKLE_PARTNER_KEY = undefined;
    const response = await call();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":"account_deletion_unavailable"}');
    expect(seen).toHaveLength(0);
  });

  it("leaves the Clerk user alone when the Memory purge fails, and redacts the upstream body", async () => {
    sparkleStatus = 500;
    const response = await call();
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"memory_purge_failed"}');
    expect(seen.some((r) => r.url.startsWith("https://api.clerk.test"))).toBe(false);
  });

  it("can be retried after a partial failure, and treats an already deleted Clerk user as done", async () => {
    clerkStatus = 500;
    const first = await call();
    expect(first.status).toBe(502);
    expect(await first.text()).toBe('{"error":"account_deletion_failed"}');
    clerkStatus = 404;
    expect((await call()).status).toBe(204);
    expect(seen.map((r) => new URL(r.url).origin)).toEqual([
      "https://sparkle.test", "https://api.clerk.test", "https://sparkle.test", "https://api.clerk.test",
    ]);
  });

  it("treats a Sparkle member that is already gone as purged, first time or on a retry", async () => {
    sparkleStatus = 404;
    expect((await call()).status).toBe(204);
    expect(seen.map((r) => new URL(r.url).origin)).toEqual(["https://sparkle.test", "https://api.clerk.test"]);
    // A retry after Clerk failed finds the member it already removed.
    seen.length = 0;
    sparkleStatus = 204;
    clerkStatus = 500;
    expect((await call()).status).toBe(502);
    sparkleStatus = 404;
    clerkStatus = 200;
    expect((await call()).status).toBe(204);
    expect(seen.map((r) => new URL(r.url).origin)).toEqual([
      "https://sparkle.test", "https://api.clerk.test", "https://sparkle.test", "https://api.clerk.test",
    ]);
  });

  it("retries a failed purge before touching Clerk", async () => {
    sparkleStatus = 503;
    expect((await call()).status).toBe(502);
    sparkleStatus = 204;
    expect((await call()).status).toBe(204);
    expect(seen.filter((r) => r.url.startsWith("https://api.clerk.test"))).toHaveLength(1);
  });
});
