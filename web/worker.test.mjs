import { describe, expect, it, vi } from "vitest";
import worker, { WEB_ORIGINS } from "./worker.mjs";

const origin = "https://app-staging.yoke.is";
const request = (path, init) => new Request(origin + path, init);

function bindings(stage = "staging") {
  const { relay, issuer } = WEB_ORIGINS[stage];
  return {
    RELAY_ORIGIN: relay,
    CLERK_ISSUER: issuer,
    CLERK_CLIENT_ID: "public-client-id",
    ASSETS: { fetch: vi.fn(async () => new Response("asset")) },
  };
}

describe("browser app hosting", () => {
  it("serves only the app's entry paths through the index and strips the callback query from the asset request", async () => {
    const env = bindings();
    await worker.fetch(request("/"), env);
    await worker.fetch(request("/oauth/callback?code=fake-code&state=fake-state"), env);
    await worker.fetch(request("/join/00000000000000000000000000000000"), env);
    await worker.fetch(request("/live/00000000000000000000000000000000/11111111111111111111111111111111"), env);
    env.ASSETS.fetch.mockResolvedValueOnce(new Response("missing", { status: 404 }));
    const missing = await worker.fetch(request("/unrecognized"), env);
    const assetRequests = env.ASSETS.fetch.mock.calls.map(([asset]) => asset.url);
    expect(assetRequests).toEqual([
      origin + "/index.html",
      origin + "/index.html",
      origin + "/index.html",
      origin + "/index.html",
      origin + "/unrecognized",
    ]);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each(["staging", "production"])("uses the %s relay and issuer for both app config and CSP", async stage => {
    const env = bindings(stage);
    const config = await worker.fetch(request("/web-config.json"), env);
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect(await config.json()).toEqual({
      relay: env.RELAY_ORIGIN,
      trustedRelays: [env.RELAY_ORIGIN],
      issuer: env.CLERK_ISSUER,
      clientId: env.CLERK_CLIENT_ID,
    });
    const response = await worker.fetch(request("/", { method: "HEAD" }), env);
    expect(await response.text()).toBe("");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy").split("; ")).toContain(
      `connect-src 'self' ${env.RELAY_ORIGIN} ${env.RELAY_ORIGIN.replace(/^https:/, "wss:")} ${env.CLERK_ISSUER}`,
    );
    // Without it the browser refuses the app's own manifest, and Add to Home Screen opens a plain page.
    expect(response.headers.get("content-security-policy").split("; ")).toContain("manifest-src 'self'");
  });

  it("names the commit it was deployed from, or none when it wasn't told", async () => {
    const env = bindings("production");
    const answer = async (e) => (await worker.fetch(request("/health.json"), e)).json();
    expect(await answer({ ...env, BUILD_COMMIT: "abc123" })).toEqual({ service: "yoke-web", commit: "abc123" });
    expect(await answer(env)).toEqual({ service: "yoke-web", commit: null });
    expect((await worker.fetch(request("/health.json"), env)).headers.get("cache-control")).toBe("no-store");
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it("refuses a relay and issuer from different environments", async () => {
    const env = { ...bindings(), CLERK_ISSUER: WEB_ORIGINS.production.issuer };
    const response = await worker.fetch(request("/web-config.json"), env);
    expect(response.status).toBe(503);
    expect(response.headers.get("content-security-policy").split("; ")).toContain("connect-src 'self'");
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });
});
