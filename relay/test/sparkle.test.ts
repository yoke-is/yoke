import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { signedUp } from "./signedUp";

const partner = "spk_test_fake_partner";
const raw = "spk_test_fake_device";
const seen: { path: string; method: string; headers: Headers; body: unknown }[] = [];
let upstreamStatus = 200;
let settings: Env;
let bearer: string;

beforeEach(async () => {
  settings = { ...env, SPARKLE_PARTNER_KEY: partner, SPARKLE_API_URL: "https://sparkle.test/public/v1", ROOMS_RL: { limit: async () => ({ success: true }) } } as Env;
  seen.length = 0;
  upstreamStatus = 200;
  await signedUp("user_owner");
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject("user_owner").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new Request(input, init).redirect).toBe("manual");
    const url = new URL(String(input));
    expect(url.origin).toBe("https://sparkle.test");
    seen.push({ path: url.pathname, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (upstreamStatus !== 200) return new Response(`${partner} ${raw}`, { status: upstreamStatus });
    if (init?.method === "POST") return Response.json({ raw_key: raw, api_key: { id: "key_device" } }, { status: 201 });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ organization_id: "org_member", monthly_minutes: 300 });
  });
});
afterEach(() => vi.restoreAllMocks());

function call(path: string, method: string, body?: unknown, auth = bearer) {
  return worker.fetch(new Request(`https://relay.test/api/memory${path}`, {
    method, headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), settings);
}

describe("Sparkle provisioning through the relay", () => {
  it("revokes keys and purges Memory for a person whose credits never started, without starting them", async () => {
    // The fetch stub refuses any host but Sparkle's, so this also shows Clerk isn't asked.
    const fresh = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
      .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setSubject("user_unstarted").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
      .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
    expect((await call("/keys", "DELETE", undefined, fresh)).status).toBe(204);
    expect((await call("/member", "DELETE", undefined, fresh)).status).toBe(204);
    expect(await env.CREDITS.get(env.CREDITS.idFromName("user_unstarted")).started()).toBe(false);
  });

  it("refuses legacy unmetered key minting and unsigned callers without an upstream call", async () => {
    expect((await call("/keys", "POST", { device: "device_a" })).status).toBe(410);
    expect((await call("/authorize", "POST", { operation: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }, "forged")).status).toBe(401);
    expect((await call("/authorize", "POST", { operation: "../bad" })).status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it("funds only the signed-in subject and ignores client prices, scopes and payer ids", async () => {
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      seen.push({ path: new URL(String(input)).pathname, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
      if (init?.method === "PUT") return Response.json({ organization_id: "org_member", total_seconds: body.total_seconds, used_seconds: 0 });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (String(input).includes("/moments")) return new Response(partner, { status: 503 });
      return Response.json({ raw_key: raw, api_key: { id: "key_device" } });
    });
    const operation = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const response = await call("/authorize", "POST", { operation, user: "user_victim", seconds: 2000, price: 0, scopes: ["*:*"], total_seconds: null });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ raw_key: raw, operation, seconds: 2000 });
    // Setting up the person's moments comes after the funded key, and failing it doesn't fail the read.
    expect(seen.filter((r) => !r.path.startsWith("/public/v1/partner/members/user_owner")).map((r) => [r.method, r.path])).toEqual([["GET", "/public/v1/moments"]]);
    expect(seen.filter((r) => r.path.endsWith("/keys") && r.method === "POST").map((r) => (r.body as { scopes: string[] }).scopes)).toEqual([
      ["conversation:view", "conversation:create", "conversation:edit", "custom_moment:view"],
      ["custom_moment:view", "custom_moment:create", "custom_moment:edit"],
    ]);
    expect(seen.filter((r) => r.method === "PUT").map((r) => r.body)).toEqual([
      { total_seconds: 0 }, { total_seconds: 2000 },
    ]);
    expect((await call("/settle", "POST", { operation, seconds: 999999 })).status).toBe(200);
  });

  it("refuses unbounded or fractional demand before contacting Sparkle", async () => {
    for (const seconds of [null, 0, -1, 1.5, 2001]) {
      expect((await call("/authorize", "POST", { operation: "01ARZ3NDEKTSV4RRFFQ69G5FAV", seconds })).status).toBe(400);
    }
    expect(seen).toHaveLength(0);
  });

  it("revokes a single key or the member, always under the authenticated user", async () => {
    expect((await call("/keys/key_device", "DELETE")).status).toBe(204);
    expect((await call("/member", "DELETE")).status).toBe(204);
    expect(seen.map((r) => [r.method, r.path])).toEqual([
      ["DELETE", "/public/v1/partner/members/user_owner/keys/key_device"],
      ["DELETE", "/public/v1/partner/members/user_owner"],
    ]);
  });

  it("refuses unsupported methods and exhausted quotas without contacting Sparkle", async () => {
    expect((await call("/keys", "GET")).status).toBe(405);
    settings.ROOMS_RL = { limit: async () => ({ success: false }) };
    expect((await call("/keys", "POST", { device: "device_a" })).status).toBe(429);
    expect(seen).toHaveLength(0);
  });

  it.each([500, 307])("treats a revoked device as removed and refuses upstream HTTP %i", async (status) => {
    upstreamStatus = 404;
    expect((await call("/keys/key_device", "DELETE")).status).toBe(204);
    upstreamStatus = status;
    expect((await call("/keys/key_device", "DELETE")).status).toBe(502);
  });

  it("redacts upstream deletion failures", async () => {
    upstreamStatus = 403;
    const response = await call("/member", "DELETE");
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"memory_unavailable"}');
  });
});
