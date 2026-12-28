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

describe("a hosted page installed as an app", () => {
  const html = (body: string, type = "text/html; charset=utf-8") => new Response(body, { headers: { "content-type": type } });
  const at = (path: string, headers: Record<string, string> = {}) => new Request(`https://${host}${path}`, { headers: { cookie: `__Host-yoke-preview=${grant}`, ...headers } });
  const page = async (body: string) => {
    const f = fixture();
    f.fetch.mockImplementation(async () => html(body));
    return (await dispatcher.fetch(at("/"), f.env)).text();
  };
  const manifest = async (body: string) => {
    const f = fixture();
    f.fetch.mockImplementation(async () => html(body));
    const r = await dispatcher.fetch(at("/__yoke/app.webmanifest"), f.env);
    expect(r.headers.get("content-type")).toBe("application/manifest+json");
    expect(new URL((f.fetch.mock.calls[0]![0] as Request).url).pathname).toBe("/");
    return r.json<Record<string, unknown>>();
  };
  const LINK = '<link rel="manifest" href="/__yoke/app.webmanifest" crossorigin="use-credentials">';

  it("links a manifest that is asked for with the page's cookie, once, in the head", async () => {
    expect(await page("<html><head><title>Words</title></head><body><p>hi</p></body></html>")).toContain(`<title>Words</title>${LINK}</head>`);
    // Browsers read one only from the head, which a page may leave out.
    expect(await page("<!doctype html><title>Words</title><p>hi</p>")).toContain(`<title>Words</title>${LINK}<p>hi</p>`);
    expect(await page("<head><title>Words</title><body><p>hi</p>")).toContain(`<title>Words</title>${LINK}<body>`);
    expect(await page("<title>Words</title><script src=/app.js></script>")).toContain(`</script>${LINK}`);
    expect(await page("<html><title>Words</title><script src=/app.js></script></html>")).toContain(`</script>${LINK}</html>`);
    expect(await page("<title>Words</title><noscript><img src=/x.gif></noscript><template><b>x</b></template><p>hi</p>")).toContain(`<b>x</b></template>${LINK}<p>hi</p>`);
    expect((await page('<head><title>A</title></head><body><svg><title>Close</title></svg></body>')).split(LINK)).toHaveLength(2);
  });

  it("leaves a page's own manifest in place, asked for with the cookie too, unless it is on another site", async () => {
    const own = await page('<head><link rel="manifest" href="/site.webmanifest"></head>');
    expect(own).toContain('<link rel="manifest" href="/site.webmanifest" crossorigin="use-credentials">');
    expect(own).not.toContain("/__yoke/app.webmanifest");
    expect(await page("<title>Words</title><link rel=manifest href=/own.json><script src=/app.js></script>")).not.toContain("/__yoke/app.webmanifest");
    for (const start of ["<title>Words</title>", "<head><title>Words</title>"]) expect(await page(`${start}<link rel=manifest href=/own.json><p>hi</p>`)).not.toContain("/__yoke/app.webmanifest");
    const elsewhere = await page('<head><link rel="manifest" href="https://cdn.example/site.webmanifest"></head>');
    expect(elsewhere).toContain('<link rel="manifest" href="https://cdn.example/site.webmanifest">');
    expect(elsewhere).not.toContain("/__yoke/app.webmanifest");
  });

  it("installs under the page's title and its own icons, opening through Yoke", async () => {
    expect(await manifest('<head><title>\n Words &amp; Verbs &#8212; daily </title><link rel="apple-touch-icon" href="touch.png"><link rel="icon" sizes="16x16" href="/small.png"><link rel="icon" type="image/png" sizes="192x192" href="/big.png?v=2"><link rel="shortcut icon" href="/logo.svg"></head><body><svg><title>Close</title></svg></body>')).toEqual({
      id: "/", name: "Words & Verbs — daily", start_url: "/__yoke/open", scope: "/", display: "standalone",
      icons: [
        { src: "/touch.png", sizes: "180x180" },
        { src: "/big.png?v=2", sizes: "192x192", type: "image/png" },
        { src: "/logo.svg", sizes: "any", type: "image/svg+xml" },
      ],
    });
  });

  it("names a page with no title by its project, with its first letter for an icon", async () => {
    expect(await manifest("<head></head><body><svg><title>Close</title></svg></body>")).toMatchObject({
      name: "Project", icons: [{ src: "/__yoke/icon.svg?letter=P", sizes: "any", type: "image/svg+xml" }],
    });
    const f = fixture();
    const icon = async (letter: string) => (await dispatcher.fetch(at(`/__yoke/icon.svg?letter=${encodeURIComponent(letter)}`), f.env)).text();
    expect(await icon("é")).toContain(">É</text>");
    for (const bad of ["<", "ab", ""]) expect(await icon(bad)).toContain(">Y</text>");
    expect(f.get).not.toHaveBeenCalled();
  });

  it("opens a page's own manifest through Yoke, at the address it starts at", async () => {
    const f = fixture();
    const read = async (body: string, path = "/site.webmanifest", type = "application/manifest+json", headers = {}) => {
      f.fetch.mockImplementation(async () => html(body, type));
      return (await dispatcher.fetch(at(path, headers), f.env)).text();
    };
    expect(JSON.parse(await read('{"name":"Words","start_url":"/?from=home","display":"minimal-ui"}'))).toEqual({ name: "Words", display: "minimal-ui", id: "/?from=home", start_url: "/__yoke/open?to=%2F%3Ffrom%3Dhome", scope: "/" });
    expect(JSON.parse(await read('{"id":"words"}'))).toEqual({ id: "words", start_url: "/__yoke/open", scope: "/" });
    // A folder of its own as scope would leave out where it opens.
    expect(JSON.parse(await read('{"start_url":"/app/","scope":"/app/"}'))).toMatchObject({ start_url: "/__yoke/open?to=%2Fapp%2F", scope: "/" });
    // Its start address is read from where the manifest is.
    const opens = async (start: string) => JSON.parse(await read(JSON.stringify({ start_url: start }), "/app/site.webmanifest")).start_url;
    expect(await opens("")).toBe("/__yoke/open");
    expect([await opens("."), await opens("index.html"), await opens(`https://${host}/deck`)]).toEqual(["/__yoke/open?to=%2Fapp%2F", "/__yoke/open?to=%2Fapp%2Findex.html", "/__yoke/open?to=%2Fdeck"]);
    // Many are served as plain JSON: then it is one only when asked for as one.
    const json = '{"name":"Words"}';
    expect(JSON.parse(await read(json, "/manifest.json", "application/json", { "sec-fetch-dest": "manifest" }))).toMatchObject({ start_url: "/__yoke/open" });
    expect(await read(json, "/manifest.json", "application/json", { "sec-fetch-dest": "empty" })).toBe(json);
    for (const as of ["not json", "[]", '{"start_url":"https://elsewhere.example/"}']) expect(await read(as)).toBe(as);
  });

  it("stays signed in from each time it is opened, and goes on to the page", async () => {
    const f = fixture();
    f.access.mockImplementation(async () => Response.json({ script, tenant, kept: 2592000 }));
    const r = await dispatcher.fetch(at("/__yoke/open?to=%2Fdeck%3Fn%3D2"), f.env);
    expect([r.status, r.headers.get("location")]).toEqual([303, "/deck?n=2"]);
    expect(r.headers.get("set-cookie")).toBe(`__Host-yoke-preview=${grant}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000`);
    expect(new URL((f.access.mock.calls[0] as unknown as [Request])[0].url).search).toBe("?keep=1");
    expect(f.get).not.toHaveBeenCalled();
    // Public, or a relay that doesn't keep sessions yet: it only opens.
    f.access.mockImplementation(async () => Response.json({ script, tenant }));
    expect((await dispatcher.fetch(at("/__yoke/open"), f.env)).headers.get("set-cookie")).toBeNull();
    for (const bad of ["https://evil.example/", "//evil.example", "/__yoke/open", "/__yoke/access?grant=x"]) {
      expect((await dispatcher.fetch(at(`/__yoke/open?to=${encodeURIComponent(bad)}`), f.env)).headers.get("location")).toBe("/");
    }
  });

  it("goes straight to signing in when it isn't, and stops there the second time", async () => {
    const f = fixture(403);
    const first = await dispatcher.fetch(at("/__yoke/open?to=%2Fdeck"), f.env);
    const back = "%2F__yoke%2Fopen%3Fsigned%3D1%26to%3D%252Fdeck";
    expect([first.status, first.headers.get("location")]).toEqual([303, `https://relay.example.test/preview/${name}#return=${back}`]);
    const again = await dispatcher.fetch(at("/__yoke/open?signed=1&to=%2Fdeck"), f.env);
    expect(again.status).toBe(403);
    expect(await again.text()).toContain(`href="https://relay.example.test/preview/${name}#return=${back}"`);
    // Its manifest and icon are as private as it is.
    for (const path of ["/__yoke/app.webmanifest", "/__yoke/icon.svg"]) expect((await dispatcher.fetch(at(path), f.env)).status).toBe(403);
    expect(f.get).not.toHaveBeenCalled();
  });
});
