import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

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
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject("user_owner").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === "https://api.clerk.test") return Response.json({ id: "user_owner" });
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
  it("advertises provisioning only when the required server-side keys are configured", async () => {
    const health = () => worker.fetch(new Request("https://relay.test/api/health"), settings).then((r) => r.json() as Promise<{ memory_provisioning: boolean }>);
    expect((await health()).memory_provisioning).toBe(true);
    settings.SPARKLE_PARTNER_KEY = undefined;
    expect((await health()).memory_provisioning).toBe(false);
    settings.SPARKLE_PARTNER_KEY = partner;
    settings.CLERK_SECRET_KEY = undefined;
    expect((await health()).memory_provisioning).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it("refuses to recreate Memory for a deleted Clerk user whose JWT has not expired", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
    expect((await call("/keys", "POST", { device: "device_a" })).status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(0);
  });

  it("provisions only the authenticated member, caps minutes, and returns only the device key without caching", async () => {
    const response = await call("/keys", "POST", { device: "device_a", user: "user_victim", monthly_minutes: null, revoke_others: true });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ raw_key: raw, key_id: "key_device" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(seen.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: "PUT", path: "/public/v1/partner/members/user_owner", body: { monthly_minutes: 300 } },
      { method: "POST", path: "/public/v1/partner/members/user_owner/keys", body: {} },
    ]);
    for (const request of seen) expect(request.headers.get("x-api-key")).toBe(partner);
  });

  it("retries the same member/device idempotently while another device has its own key", async () => {
    await call("/keys", "POST", { device: "device_a" });
    await call("/keys", "POST", { device: "device_a" });
    await call("/keys", "POST", { device: "device_b" });
    const ids = seen.filter((r) => r.method === "POST").map((r) => r.headers.get("idempotency-key"));
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).not.toBe(ids[2]);
  });

  it("takes the minute budget only from relay config and refuses invalid config", async () => {
    Object.assign(settings, { SPARKLE_MONTHLY_MINUTES: "45" });
    expect((await call("/keys", "POST", { device: "device_a" })).status).toBe(201);
    expect(seen[0].body).toEqual({ monthly_minutes: 45 });
    for (const value of ["-1", "NaN", "", "1.5"]) {
      Object.assign(settings, { SPARKLE_MONTHLY_MINUTES: value });
      expect((await call("/keys", "POST", { device: "device_a" })).status).toBe(503);
    }
    expect(seen).toHaveLength(2);
  });

  it("refuses unsigned callers, invalid devices and missing partner configuration before contacting Sparkle", async () => {
    expect((await call("/keys", "POST", { device: "device_a" }, "forged")).status).toBe(401);
    for (const device of [null, "", "../other", "x".repeat(129)]) {
      expect((await call("/keys", "POST", { device })).status).toBe(400);
    }
    Object.assign(settings, { SPARKLE_PARTNER_KEY: undefined });
    expect((await call("/keys", "POST", { device: "device_a" })).status).toBe(503);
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

  it("does not forward redirects, garbled mint responses or thrown errors", async () => {
    for (const answer of [
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } }),
      () => Response.json({ raw_key: raw, api_key: {} }),
      () => new Response("not JSON"),
      () => { throw new Error(`${partner} ${raw}`); },
    ]) {
      vi.mocked(fetch).mockImplementation(async (_input, init) => init?.method !== "POST" ? Response.json({}) : answer());
      const response = await call("/keys", "POST", { device: "device_a" });
      expect(response.status).toBe(502);
      expect(await response.text()).toBe('{"error":"memory_unavailable"}');
    }
  });

  it("treats a revoked device as removed and refuses other upstream deletion failures", async () => {
    upstreamStatus = 404;
    expect((await call("/keys/key_device", "DELETE")).status).toBe(204);
    upstreamStatus = 500;
    expect((await call("/keys/key_device", "DELETE")).status).toBe(502);
  });

  it("redacts upstream failures and never mints after a failed member PUT", async () => {
    upstreamStatus = 403;
    const response = await call("/keys", "POST", { device: "device_a" });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"memory_unavailable"}');
    expect(seen).toHaveLength(1);
  });
});
