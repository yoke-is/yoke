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
  const page = async (body: string, path = "/", headers = {}) => {
    const f = fixture();
    f.fetch.mockImplementation(async () => html(body));
    return (await dispatcher.fetch(at(path, headers), f.env)).text();
  };
  const manifest = async (body: string) => {
    const f = fixture();
    f.fetch.mockImplementation(async () => html(body));
    const r = await dispatcher.fetch(at("/__yoke/app.webmanifest"), f.env);
    expect(r.headers.get("content-type")).toBe("application/manifest+json");
    expect(new URL((f.fetch.mock.calls[0]![0] as Request).url).pathname).toBe("/");
    return r.json<Record<string, unknown>>();
  };
  const LINK = '<link rel="manifest" href="https://' + host + '/__yoke/app.webmanifest" crossorigin="use-credentials">';

  it("links a manifest that is asked for with the page's cookie, first in the head", async () => {
    expect(await page("<html><head><title>Words</title></head><body><p>hi</p></body></html>")).toContain(`<head>${LINK}<title>`);
    // The page's own comes after it, and browsers use the first.
    expect(await page('<head><link rel="manifest" href="/own.json"></head>')).toContain(`<head>${LINK}<link rel="manifest" href="/own.json">`);
    // Browsers read one only from the head, which a page may leave out, or not close.
    expect(await page("<!doctype html><title>Words</title>Loading<p>hi</p>")).toContain(`${LINK}<title>Words</title>Loading<p>hi</p>`);
    expect(await page("<html><title>Words</title><script src=/app.js></script></html>")).toContain(`<html>${LINK}<title>`);
    expect((await page("<head><title>Words</title><body><p>hi</p>")).split(LINK)).toHaveLength(2);
    expect(await page("<head></head>", "/deck?n=2")).toContain('<head><link rel="manifest" href="https://' + host + '/__yoke/app.webmanifest?page=%2Fdeck%3Fn%3D2" crossorigin="use-credentials">');
  });

  it("leaves a piece of a page that a script asks for as it is", async () => {
    expect(await page("<li>row</li>", "/rows", { "sec-fetch-dest": "empty" })).toMatch(/^<li>row<\/li><p>Hosted/);
    expect(await page("<p>hi</p>", "/", { "sec-fetch-dest": "document" })).toContain(LINK);
    // A page that works offline asks for itself this way, to keep.
    for (const start of ["<!doctype html><title>A</title>", "<html><title>A</title>", "<head><title>A</title></head>"]) expect(await page(start, "/", { "sec-fetch-dest": "empty" })).toContain(LINK);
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

  it("opens at the page it was installed from, under that page's name", async () => {
    const f = fixture();
    // Answers a page only to a browser opening one, as a site of one page does.
    f.fetch.mockImplementation(async (r: Request) => r.headers.get("sec-fetch-dest") === "document" && r.headers.get("sec-fetch-mode") === "navigate" && r.headers.get("accept") === "text/html" ? html(`<title>${new URL(r.url).pathname}</title><link rel="apple-touch-icon" href="i.png?a=1&amp;b=2">`) : new Response(null, { status: 404 }));
    const r = await dispatcher.fetch(at("/__yoke/app.webmanifest?page=%2Fapp%2Fdeck%3Fn%3D2", { "sec-fetch-dest": "manifest", "sec-fetch-mode": "cors", accept: "*/*" }), f.env);
    expect(await r.json()).toEqual({ id: "/app/deck?n=2", name: "/app/deck", start_url: "/__yoke/open?to=%2Fapp%2Fdeck%3Fn%3D2", scope: "/", display: "standalone", icons: [{ src: "/app/i.png?a=1&b=2", sizes: "180x180" }] });
  });

  it("reads a page's addresses from where the page says they start", async () => {
    const f = fixture(), asked: string[] = [];
    let link = "";
    f.fetch.mockImplementation(async (r: Request) => {
      asked.push(new URL(r.url).pathname);
      return asked.length % 2 ? html(`<base href="/assets/"><base href="/no/"><title>Words</title><link rel="icon" sizes="192x192" href="icon.png">${link}`) : html('{"name":"Own"}');
    });
    const read = async () => (await dispatcher.fetch(at("/__yoke/app.webmanifest?page=%2Fapp%2Fdeck"), f.env)).json<Record<string, unknown>>();
    expect(await read()).toMatchObject({ id: "/app/deck", start_url: "/__yoke/open?to=%2Fapp%2Fdeck", icons: [{ src: "/assets/icon.png" }] });
    asked.length = 0;
    link = '<link rel="manifest" href="own.json">';
    expect(await read()).toMatchObject({ name: "Own", start_url: "/__yoke/open" });
    expect(asked).toEqual(["/app/deck", "/assets/own.json"]);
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

  it("is the page's own manifest when it has one, opening through Yoke at the address it starts at", async () => {
    const read = async (own: string, { href = "/site.webmanifest", from = "/__yoke/app.webmanifest" } = {}) => {
      const f = fixture(), asked: string[] = [];
      f.fetch.mockImplementation(async (r: Request) => {
        const { pathname, search } = new URL(r.url);
        asked.push(pathname + search);
        return pathname.endsWith("manifest") || pathname.endsWith(".json") ? html(own, "application/json") : html(`<title>Page</title><link rel=manifest href="${href}">`);
      });
      return { asked, own: await (await dispatcher.fetch(at(from), f.env)).json<Record<string, unknown>>() };
    };
    expect(await read('{"name":"Words","start_url":"/?from=home","display":"minimal-ui"}')).toEqual({
      asked: ["/", "/site.webmanifest"],
      own: { name: "Words", display: "minimal-ui", id: "/?from=home", start_url: "/__yoke/open?to=%2F%3Ffrom%3Dhome", scope: "/" },
    });
    expect((await read('{"id":"words"}')).own).toEqual({ id: "words", start_url: "/__yoke/open", scope: "/" });
    // Its addresses are read from where it is, and it from where its page is.
    const deep = await read('{"start_url":"index.html","scope":"/app/","icons":[{"src":"i.png","sizes":"192x192"}],"shortcuts":[{"name":"New","url":"new"}]}', { href: "m/own.json", from: "/__yoke/app.webmanifest?page=%2Fapp%2F" });
    expect(deep).toEqual({ asked: ["/app/", "/app/m/own.json"], own: {
      id: "/app/m/index.html", start_url: "/__yoke/open?to=%2Fapp%2Fm%2Findex.html", scope: "/",
      icons: [{ src: `https://${host}/app/m/i.png`, sizes: "192x192" }], shortcuts: [{ name: "New", url: `https://${host}/app/m/new` }],
    } });
    // What is shared to it goes in fields it names, which aren't addresses.
    expect((await read('{"share_target":{"action":"share","params":{"url":"url"}}}', { href: "/app/own.json" })).own.share_target).toEqual({ action: `https://${host}/app/share`, params: { url: "url" } });
    // Written in the page itself, or linked with an address of two parts.
    for (const href of ["data:application/manifest+json,%7B%22name%22%3A%22In%C3%A9%22%7D", `data:application/json;base64,${btoa('{"name":"In\\u00e9"}')}`]) expect(await read("", { href })).toEqual({ asked: ["/"], own: { name: "Iné", id: "/", start_url: "/__yoke/open", scope: "/" } });
    expect((await read("", { href: "data:application/json,{&quot;name&quot;:&quot;100% Words&quot;}" })).own.name).toBe("100% Words");
    expect((await read("{}", { href: "/own.json?a=1&amp;b=2" })).asked).toEqual(["/", "/own.json?a=1&b=2"]);
    const opens = async (start: string) => (await read(JSON.stringify({ start_url: start }))).own.start_url;
    // One on another site isn't this page's, as browsers have it too.
    expect([await opens(""), await opens(`https://${host}/deck`), await opens("https://elsewhere.example/x")]).toEqual(["/__yoke/open", "/__yoke/open?to=%2Fdeck", "/__yoke/open"]);
    // One that can't be read, or is on another site, leaves the page's title.
    for (const bad of ["not json", "[]", "null"]) expect((await read(bad)).own.name).toBe("Page");
    const elsewhere = await read("{}", { href: "https://cdn.example/site.webmanifest" });
    expect([elsewhere.asked, elsewhere.own.name]).toEqual([["/"], "Page"]);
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
