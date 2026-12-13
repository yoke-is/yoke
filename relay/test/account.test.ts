import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
let settings: Env;
let token: string;
let purge = 204;
let clerk = 200;
const seen: { url: string; headers: Headers }[] = [];
beforeEach(async () => {
  settings = { ...env, CLERK_SECRET_KEY: "sk_test_fake", SPARKLE_PARTNER_KEY: "spk_test_partner", SPARKLE_API_URL: "https://sparkle.test/public/v1", CLERK_API_URL: "https://clerk.test", ROOMS_RL: { limit: async () => ({ success: true }) } } as Env;
  purge = 204; clerk = 200; seen.length = 0;
  token = await new SignJWT({ client_id: env.CLERK_AUDIENCE }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject("user_me").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input); seen.push({ url, headers: new Headers(init?.headers) }); expect(init?.method).toBe("DELETE"); expect(init?.redirect).toBe("error");
    const status = url.startsWith("https://sparkle.test/") ? purge : clerk;
    return new Response(status === 204 ? null : "spk_test_partner sk_test_fake", { status });
  });
});
afterEach(() => vi.restoreAllMocks());
function call(auth = token) { return worker.fetch(new Request("https://relay.test/api/account?user=user_victim", { method: "DELETE", headers: { authorization: `Bearer ${auth}` } }), settings); }
it("purges the verified person's Sparkle member before deleting their Clerk account", async () => {
  const r = await call(); expect(r.status).toBe(204); expect(r.headers.get("cache-control")).toBe("no-store");
  expect(seen.map((r) => r.url)).toEqual(["https://sparkle.test/public/v1/partner/members/user_me", "https://clerk.test/v1/users/user_me"]);
  expect(seen[0].headers.get("x-api-key")).toBe("spk_test_partner"); expect(seen[1].headers.get("authorization")).toBe("Bearer sk_test_fake");
});
it("refuses forged sessions and missing partner configuration", async () => {
  expect((await call("forged")).status).toBe(401); settings.SPARKLE_PARTNER_KEY = undefined; expect((await call()).status).toBe(503); expect(seen).toHaveLength(0);
});
it("does not delete the Clerk identity when Memory purge fails, and redacts upstream errors", async () => {
  purge = 500; const r = await call(); expect(r.status).toBe(502); expect(await r.text()).toBe('{"error":"memory_purge_failed"}'); expect(seen).toHaveLength(1);
});
it("retries a partial deletion safely and accepts a Clerk user already removed", async () => {
  clerk = 500; expect((await call()).status).toBe(502); clerk = 404; expect((await call()).status).toBe(204); expect(seen).toHaveLength(4);
});
