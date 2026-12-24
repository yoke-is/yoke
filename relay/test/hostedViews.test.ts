import { afterEach, describe, expect, it, vi } from "vitest";
import dispatcher, { type HostingEnv } from "../../hosting/src/dispatcher";

const page = "ydp-" + "a".repeat(20);
const url = `https://secret-plan--${page}.users.example.test/board/42?token=abc`;
const browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const opened = { accept: "text/html,application/xhtml+xml", "sec-fetch-dest": "document", "user-agent": browser, "cf-connecting-ip": "203.0.113.7", referer: "https://mail.example.test/inbox" };

interface Setup { headers?: Record<string, string | null>; method?: string; env?: Partial<HostingEnv>; answer?: () => Response; access?: number; visitors?: unknown; posthog?: () => Promise<Response>; onAnswer?: () => void }
const secret = "5".repeat(64);
/** Opens the page as a browser does; the answer, and what PostHog was sent. */
async function open({ headers = {}, method = "GET", env = {}, answer = () => new Response("<h1>Plan</h1>", { headers: { "content-type": "text/html; charset=utf-8" } }), access = 200, visitors = { day: "2026-12-24", secret }, posthog = async () => Response.json({ status: 1 }), onAnswer }: Setup = {}) {
  const asked: string[] = [];
  const sent: { url: string; body: any; signal?: AbortSignal | null }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (to, init) => {
    if (typeof to === "string") { sent.push({ url: to, body: JSON.parse(String(init?.body)), signal: init?.signal }); return posthog(); }
    asked.push(new URL((to as Request).url).search);
    return Response.json({ script: `${page}-v${"b".repeat(20)}`, tenant: "c".repeat(20), visitors }, { status: access });
  });
  const all = Object.entries({ ...opened, ...headers }).filter((h): h is [string, string] => h[1] !== null);
  const work: Promise<unknown>[] = [];
  const allow = { limit: async () => ({ success: true }) };
  const full = {
    CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: "local-only-test-key-not-a-real-secret",
    DISPATCHER: { get: () => ({ fetch: async () => answer() }) }, POSTHOG_PROJECT_TOKEN: "phc_test", SENDER_VIEWS_RL: allow, PAGE_VIEWS_RL: allow, ALL_VIEWS_RL: allow, ...env,
  } as unknown as HostingEnv;
  const response = await dispatcher.fetch(new Request(url, { method, headers: all }), full, { waitUntil: (p: Promise<unknown>) => { work.push(p); } } as unknown as ExecutionContext);
  onAnswer?.();
  await Promise.all(work);
  return { response, sent, asked };
}
afterEach(() => vi.restoreAllMocks());

describe("hosted page views", () => {
  it("sends the preview's id and the visitor's id for the day, and nothing else about the visit", async () => {
    const { response, sent } = await open();
    expect(response.status).toBe(200);
    expect(sent).toEqual([{ url: "https://us.i.posthog.com/i/v0/e/", signal: expect.any(AbortSignal), body: {
      api_key: "phc_test", event: "hosted_page_viewed", distinct_id: expect.stringMatching(/^day-[0-9a-f]{32}$/), timestamp: "2026-12-24T08:00:00Z",
      properties: { page: "ydp-aaaaaaaaaaaaaaaaaaaa", $process_person_profile: false, $geoip_disable: true },
    } }]);
  });

  it("never hands the page's own code the secret or the day", async () => {
    const got: unknown[] = [];
    const DISPATCHER = { get: (...args: unknown[]) => { got.push(args); return { fetch: async (request: Request) => {
      got.push(request.url, [...request.headers], await request.text());
      return new Response("<h1>Plan</h1>", { headers: { "content-type": "text/html" } });
    } }; } } as unknown as HostingEnv["DISPATCHER"];
    const { sent } = await open({ env: { DISPATCHER } });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(got)).toContain("/board/42");
    expect(JSON.stringify(got)).not.toContain(secret);
    expect(JSON.stringify(got)).not.toContain("2026-12-24");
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
    ["a prefetch by an older browser", { headers: { purpose: "prefetch" } }],
    ["a missing page", { answer: () => new Response("no", { status: 404, headers: { "content-type": "text/html" } }) }],
    ["a form", { method: "POST" }],
    ["someone refused", { access: 403 }],
    ["Do Not Track", { headers: { dnt: "1" } }],
    ["Global Privacy Control", { headers: { "sec-gpc": "1" } }],
    ["a search engine", { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } }],
    ["a chat app fetching a link's card", { headers: { "user-agent": "WhatsApp/2.23.20.0" } }],
    ["Yoke's own screenshot", { headers: { "user-agent": browser.replace("Version/26.0", "HeadlessChrome/149.0.0.0") } }],
    ["no browser named", { headers: { "user-agent": null } }],
    ["no address", { headers: { "cf-connecting-ip": null } }],
    ["no PostHog token", { env: { POSTHOG_PROJECT_TOKEN: undefined } }],
    ["no secret from the relay, as an older one answers", { visitors: null }],
    ["a secret too short", { visitors: { day: "2026-12-24", secret: "5".repeat(63) } }],
    ["a day that isn't one", { visitors: { day: "today", secret } }],
    ["no address limit", { env: { SENDER_VIEWS_RL: undefined } }],
    ["no page limit", { env: { PAGE_VIEWS_RL: undefined } }],
    ["no limit in all", { env: { ALL_VIEWS_RL: undefined } }],
    ["an address past the limit", { env: { SENDER_VIEWS_RL: { limit: async () => ({ success: false }) } } }],
    ["a page past the limit", { env: { PAGE_VIEWS_RL: { limit: async () => ({ success: false }) } } }],
    ["any page past the limit in all", { env: { ALL_VIEWS_RL: { limit: async () => ({ success: false }) } } }],
    ["a limit that fails", { env: { PAGE_VIEWS_RL: { limit: async () => { throw new Error("down"); } } } }],
  ])("doesn't count %s", async (_what, setup) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await open(setup)).sent).toEqual([]);
  });

  it("limits each address whatever browser it names, each page, and all of them together", async () => {
    const keys: string[] = [];
    const seen = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } };
    const env = { SENDER_VIEWS_RL: seen, PAGE_VIEWS_RL: seen, ALL_VIEWS_RL: seen };
    await open({ env });
    await open({ env, headers: { "user-agent": "Another" } });
    expect(keys).toEqual(["203.0.113.7", page, "all", "203.0.113.7", page, "all"]);
    keys.length = 0;
    for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2:aaaa::9"]) await open({ env, headers: { "cf-connecting-ip": ip } });
    expect(keys[3]).toBe(keys[0]);
  });

  it("counts a Cubot phone, which isn't a bot", async () => {
    expect((await open({ headers: { "user-agent": "Mozilla/5.0 (Linux; Android 13; CUBOT P80) AppleWebKit/537.36 Chrome/149.0.0.0 Mobile Safari/537.36" } })).sent).toHaveLength(1);
  });

  it("answers the page while PostHog is still being asked, and gives up on it after 5 seconds", async () => {
    const made: AbortSignal[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => { const signal = real(ms); if (ms === 5000) made.push(signal); return signal; });
    let answer!: (r: Response) => void;
    let answered = false;
    const opening = open({ posthog: () => new Promise(r => { answer = r; }), onAnswer: () => { answered = true; } });
    await vi.waitFor(() => { if (!answer) throw new Error("PostHog not asked yet"); });
    await vi.waitFor(() => expect(answered).toBe(true));
    answer(Response.json({ status: 1 }));
    const { sent } = await opening;
    expect(sent).toHaveLength(1);
    expect(made).toContain(sent[0]!.signal);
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

  it("gives a visitor one id for a page and day, apart from other secrets, addresses and browsers", async () => {
    const id = async (setup: Setup = {}) => (await open(setup)).sent[0]!.body.distinct_id as string;
    const mine = await id();
    expect(await id()).toBe(mine);
    expect(await id({ visitors: { day: "2026-12-25", secret: "6".repeat(64) } })).not.toBe(mine);
    expect(await id({ headers: { "cf-connecting-ip": "203.0.113.8" } })).not.toBe(mine);
    expect(await id({ headers: { "user-agent": "Another" } })).not.toBe(mine);
    expect(await id({ headers: { "cf-connecting-ip": "2001:db8:1:2::1" } })).toBe(await id({ headers: { "cf-connecting-ip": "2001:db8:1:2:aaaa::9" } }));
  });

  it("asks the relay for the day's secret only when it may count", async () => {
    expect((await open()).asked).toEqual(["?visitors=1"]);
    const setups: Setup[] = [{ headers: { "sec-fetch-dest": "script" } }, { headers: { dnt: "1" } }, { headers: { "sec-gpc": "1" } }, { env: { POSTHOG_PROJECT_TOKEN: undefined } }];
    for (const setup of setups) expect((await open(setup)).asked).toEqual([""]);
  });
});
