import { afterEach, describe, expect, it, vi } from "vitest";
import dispatcher, { type HostingEnv } from "../../hosting/src/dispatcher";
import { visitorId } from "../../hosting/src/views";

const page = "ydp-" + "a".repeat(20);
const url = `https://secret-plan--${page}.users.example.test/board/42?token=abc`;
const browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const opened = { accept: "text/html,application/xhtml+xml", "sec-fetch-dest": "document", "user-agent": browser, "cf-connecting-ip": "203.0.113.7", referer: "https://mail.example.test/inbox" };

interface Setup { headers?: Record<string, string | null>; method?: string; env?: Partial<HostingEnv>; answer?: () => Response; access?: number; posthog?: () => Promise<Response> }
/** Opens the page as a browser does; the answer, and what PostHog was sent. */
async function open({ headers = {}, method = "GET", env = {}, answer = () => new Response("<h1>Plan</h1>", { headers: { "content-type": "text/html; charset=utf-8" } }), access = 200, posthog = async () => Response.json({ status: 1 }) }: Setup = {}) {
  const sent: { url: string; body: any }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (to, init) => {
    if (typeof to === "string") { sent.push({ url: to, body: JSON.parse(String(init?.body)) }); return posthog(); }
    return Response.json({ script: `${page}-v${"b".repeat(20)}`, tenant: "c".repeat(20) }, { status: access });
  });
  const all = Object.entries({ ...opened, ...headers }).filter((h): h is [string, string] => h[1] !== null);
  const work: Promise<unknown>[] = [];
  const allow = { limit: async () => ({ success: true }) };
  const full = {
    CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: "local-only-test-key-not-a-real-secret",
    DISPATCHER: { get: () => ({ fetch: async () => answer() }) }, POSTHOG_PROJECT_TOKEN: "phc_test", VISITOR_SALT: "s".repeat(32), VISITOR_VIEWS_RL: allow, PAGE_VIEWS_RL: allow, ...env,
  } as unknown as HostingEnv;
  const response = await dispatcher.fetch(new Request(url, { method, headers: all }), full, { waitUntil: (p: Promise<unknown>) => { work.push(p); } } as unknown as ExecutionContext);
  await Promise.all(work);
  return { response, sent };
}
afterEach(() => vi.restoreAllMocks());

describe("hosted page views", () => {
  it("sends the preview's id and the visitor's id for the day, and nothing else about the visit", async () => {
    const { response, sent } = await open();
    expect(response.status).toBe(200);
    expect(sent).toEqual([{ url: "https://us.i.posthog.com/i/v0/e/", body: {
      api_key: "phc_test", event: "hosted_page_viewed", distinct_id: expect.stringMatching(/^day_[0-9a-f]{32}$/),
      properties: { page: "ydp-aaaaaaaaaaaaaaaaaaaa", $process_person_profile: false, $geoip_disable: true },
    } }]);
  });

  it("counts a browser that doesn't say what it is loading", async () => {
    expect((await open({ headers: { "sec-fetch-dest": null } })).sent).toHaveLength(1);
  });

  it.each<[string, Setup]>([
    ["a file of the page", { headers: { accept: "*/*", "sec-fetch-dest": "script" }, answer: () => new Response("x", { headers: { "content-type": "text/javascript" } }) }],
    ["a page's own request for HTML", { headers: { accept: "*/*", "sec-fetch-dest": null } }],
    ["a file opened by itself", { answer: () => new Response("x", { headers: { "content-type": "image/png" } }) }],
    ["a frame, such as a Use card's live preview", { headers: { "sec-fetch-dest": "iframe" } }],
    ["a prefetch", { headers: { "sec-purpose": "prefetch;prerender" } }],
    ["a missing page", { answer: () => new Response("no", { status: 404, headers: { "content-type": "text/html" } }) }],
    ["a form", { method: "POST" }],
    ["someone refused", { access: 403 }],
    ["Do Not Track", { headers: { dnt: "1" } }],
    ["Global Privacy Control", { headers: { "sec-gpc": "1" } }],
    ["a search engine", { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } }],
    ["Yoke's own screenshot", { headers: { "user-agent": browser.replace("Version/26.0", "HeadlessChrome/149.0.0.0") } }],
    ["no browser named", { headers: { "user-agent": null } }],
    ["no address", { headers: { "cf-connecting-ip": null } }],
    ["no PostHog token", { env: { POSTHOG_PROJECT_TOKEN: undefined } }],
    ["no key for the visitors' ids", { env: { VISITOR_SALT: undefined } }],
    ["a key short enough to guess", { env: { VISITOR_SALT: "s".repeat(31) } }],
    ["no visitor limit", { env: { VISITOR_VIEWS_RL: undefined } }],
    ["no page limit", { env: { PAGE_VIEWS_RL: undefined } }],
    ["a visitor past the limit", { env: { VISITOR_VIEWS_RL: { limit: async () => ({ success: false }) } } }],
    ["a page past the limit", { env: { PAGE_VIEWS_RL: { limit: async () => ({ success: false }) } } }],
    ["a limit that fails", { env: { PAGE_VIEWS_RL: { limit: async () => { throw new Error("down"); } } } }],
  ])("doesn't count %s", async (_what, setup) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await open(setup)).sent).toEqual([]);
  });

  it("limits each visitor on each page, and each page as a whole", async () => {
    const keys: string[] = [];
    const seen = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } };
    const { sent } = await open({ env: { VISITOR_VIEWS_RL: seen, PAGE_VIEWS_RL: seen } });
    expect(keys).toEqual([`${page}:${sent[0]!.body.distinct_id}`, page]);
  });

  it("shows the page as usual when PostHog fails, and logs nothing about the visit", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const posthog of [async () => new Response("no", { status: 500 }), async () => { throw new Error("secret-plan 203.0.113.7"); }]) {
      const { response } = await open({ posthog });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("<h1>Plan</h1>");
    }
    expect(log.mock.calls).toEqual([["hosted page view not counted: HTTP", 500], ["hosted page view not counted:", "Error"]]);
  });

  it("gives a visitor one id for a Pacific day, apart from other addresses, browsers and keys", async () => {
    const from = (ip: string, agent = browser) => new Request(url, { headers: { "cf-connecting-ip": ip, "user-agent": agent } });
    const at = (iso: string) => visitorId(from("203.0.113.7"), "salt", new Date(iso));
    const id = await at("2026-12-24T20:00:00Z");
    expect(await at("2026-12-25T07:59:00Z")).toBe(id);
    expect(await at("2026-12-25T08:01:00Z")).not.toBe(id);
    const noon = new Date("2026-12-24T20:00:00Z");
    for (const [request, salt] of [[from("203.0.113.8"), "salt"], [from("203.0.113.7", "Other"), "salt"], [from("203.0.113.7"), "other"]] as const) expect(await visitorId(request, salt, noon)).not.toBe(id);
    expect(await visitorId(from("2001:db8:1:2::1"), "salt", noon)).toBe(await visitorId(from("2001:db8:1:2:aaaa::9"), "salt", noon));
  });
});
