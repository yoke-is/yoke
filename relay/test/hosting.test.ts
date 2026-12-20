import { afterEach, describe, expect, it, vi } from "vitest";
import dispatcher, { previewName, type HostingEnv } from "../../hosting/src/dispatcher";
import outbound, { blockedHost } from "../../hosting/src/outbound";

const name = "ydp-" + "a".repeat(20);
const script = name + "-v" + "b".repeat(20);
const tenant = "c".repeat(20);
const host = `project--${name}.users.example.test`;
const grant = "a".repeat(64) + "." + "b".repeat(64);
const session = "c".repeat(64) + "." + "d".repeat(64);
function fixture(status = 200) {
  const fetch = vi.fn(async (_request: Request) => new Response("asset", { headers: { "content-type": "text/javascript" } }));
  const get = vi.fn(() => ({ fetch }));
  const access = vi.fn(async () => Response.json({ script, tenant, session }, { status }));
  vi.spyOn(globalThis, "fetch").mockImplementation(access);
  const env = { CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: "local-only-test-key-not-a-real-secret", DISPATCHER: { get } } as unknown as HostingEnv;
  return { env, fetch, get, access };
}
afterEach(() => vi.restoreAllMocks());

describe("hosting dispatcher", () => {
  it("fails closed when a production authority is paired with a staging selector", async () => {
    const f = fixture(); f.env.CONTENT_DOMAIN = "yoke-site.com"; f.env.HOST_SUFFIX = "--staging"; f.env.LOGIN_ORIGIN = "https://yoke.is";
    expect((await dispatcher.fetch(new Request(`https://project--${name}--staging.yoke-site.com/`), f.env)).status).toBe(503);
    expect(f.access).not.toHaveBeenCalled(); expect(f.get).not.toHaveBeenCalled();
  });
  it("refuses a staging hostname even if it falls through to the production route", async () => {
    const f = fixture();
    f.env.CONTENT_DOMAIN = "yoke-site.com";
    const response = await dispatcher.fetch(new Request(`https://project--${name}--staging.yoke-site.com/`), f.env);
    expect(response.status).toBe(404);
    expect(f.access).not.toHaveBeenCalled();
    expect(f.get).not.toHaveBeenCalled();
  });
  it("routes flat staging labels only with the staging suffix configured", async () => {
    const f = fixture(); f.env.CONTENT_DOMAIN = "yoke-site.com"; f.env.HOST_SUFFIX = "--staging"; f.env.LOGIN_ORIGIN = "https://relay-staging.yoke.is";
    expect((await dispatcher.fetch(new Request(`https://project--${name}--staging.yoke-site.com/`), f.env)).status).toBe(200);
    f.get.mockClear(); f.access.mockClear();
    expect((await dispatcher.fetch(new Request(`https://project--${name}.yoke-site.com/`), f.env)).status).toBe(404);
    expect(f.get).not.toHaveBeenCalled(); expect(f.access).not.toHaveBeenCalled();
  });
  it("uses one flat hostname label and never selects a client-supplied script", () => {
    expect(previewName(host, "users.example.test")).toBe(name);
    for (const bad of [host + ".evil.test", "x." + host, "users.example.test", `project--${name}.yoke.is`, "../../yoke-relay.users.example.test"]) expect(previewName(bad, "users.example.test")).toBeNull();
  });

  it("checks access ahead of dispatch, sets CPU/subrequest limits and strips platform credentials", async () => {
    const f = fixture();
    const r = await dispatcher.fetch(new Request(`https://${host}/app.js`, { headers: { cookie: `own=ok; __Host-yoke-preview=${grant}`, authorization: "Bearer never-forward", "x-yoke-preview-grant": "never-forward" } }), f.env);
    expect(r.status).toBe(200);
    expect(f.get).toHaveBeenCalledWith(script, {}, { limits: { cpuMs: 50, subRequests: 50 }, outbound: { tenant: { id: tenant, domain: "users.example.test" } } });
    const sent = f.fetch.mock.calls[0]![0] as Request;
    expect(sent.headers.get("authorization")).toBeNull();
    expect(sent.headers.get("x-yoke-preview-grant")).toBeNull();
    expect(sent.headers.get("cookie")?.trim()).toBe("own=ok");
    expect(r.headers.get("cache-control")).toBe("private, no-store");
  });

  it("never invokes user code for a denied, unavailable or paused preview", async () => {
    for (const status of [403, 503, 402, 429, 400, 401]) {
      const f = fixture(status);
      expect((await dispatcher.fetch(new Request(`https://${host}/app.js`), f.env)).status).toBe(status === 403 ? 403 : 503);
      expect(f.get).not.toHaveBeenCalled();
    }
    const f = fixture(); f.access.mockRejectedValue(new Error("outage"));
    expect((await dispatcher.fetch(new Request(`https://${host}/`), f.env)).status).toBe(503);
    expect(f.get).not.toHaveBeenCalled();
  });

  it("bootstraps secure cookies and refuses a resolved script from another project", async () => {
    const f = fixture();
    const r = await dispatcher.fetch(new Request(`https://${host}/__yoke/access?grant=${grant}&return=${encodeURIComponent('/settings?view=2')}`), f.env);
    expect(r.status).toBe(303); expect(r.headers.get("set-cookie")).toContain("Secure; HttpOnly; SameSite=Lax");
    expect(r.headers.get("set-cookie")).toContain(session); expect(r.headers.get("set-cookie")).not.toContain(grant);
    expect(r.headers.get("set-cookie")).toContain("Max-Age=28800"); expect(r.headers.get("location")).toBe("/settings?view=2");
    expect(new URL((f.access.mock.calls[0] as unknown as [Request])[0].url).search).toBe("?exchange=1");
    expect(f.get).not.toHaveBeenCalled();
    f.access.mockResolvedValue(Response.json({ script: "ydp-" + "f".repeat(20) + "-v" + "a".repeat(20), tenant }));
    expect((await dispatcher.fetch(new Request(`https://${host}/`), f.env)).status).toBe(503);
    expect(f.get).not.toHaveBeenCalled();
  });
  it.each(["/.//evil.example", "/a/..//evil.example", "//evil.example"])("rejects external bootstrap destination %s", async path => {
    const f = fixture();
    const r = await dispatcher.fetch(new Request(`https://${host}/__yoke/access?grant=${grant}&return=${encodeURIComponent(path)}`), f.env);
    expect(r.status).toBe(303); expect(r.headers.get("location")).toBe("/");
  });
});

describe("hosting egress", () => {
  it("blocks Yoke APIs, sibling endpoints, identity hosts and numeric/private destinations", () => {
    for (const host of ["yoke.is", "relay-staging.yoke.is", "YOKE.IS..", "yoke-relay.yoke-is.workers.dev", "127.0.0.1", "169.254.169.254", "[::1]", "metadata.google.internal", "localhost.", "foo.local", "x.clerk.accounts.dev"]) expect(blockedHost(host)).toBe(true);
    expect(blockedHost("yoke.is.evil.example")).toBe(false);
    expect(blockedHost("example.org")).toBe(false);
  });

  it("does not follow redirects around the destination check", async () => {
    const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://relay-staging.yoke.is/api/health" } }));
    const r = await outbound.fetch(new Request("https://example.org/", { redirect: "follow" }), {});
    expect(r.status).toBe(302);
    expect((sent.mock.calls[0]![0] as Request).redirect).toBe("manual");
    expect((await outbound.fetch(new Request("https://relay-staging.yoke.is/api/health"), {})).status).toBe(403);
    expect((await outbound.fetch(new Request(`https://${host}/`), { tenant: { domain: "users.example.test" } })).status).toBe(403);
    expect(sent).toHaveBeenCalledOnce();
  });
});
