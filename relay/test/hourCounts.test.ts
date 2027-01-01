import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import dispatcher, { HostingCounts, outcome, type HostingEnv } from "../../hosting/src/dispatcher";
import worker, { type Env } from "../src/index";
import { countRequest, routeOf, tally } from "../src/hourCounts";
import type { Room } from "../src/room";
import { mockClerk, project, socket } from "./projectFixture";

type Msg = Record<string, any>;
const TOKEN = "phc_test";
const HOUR = 3_600_000;
// Far ahead: the platform goes by the real clock, and runs an alarm set in its past at once.
const START = Date.parse("2037-12-26T10:20:00Z");
const at = (time: string) => vi.setSystemTime(Date.parse(`2037-12-26T${time}Z`));

let n = 0;
let sent: Msg[];
let answer: () => Response;
const real = globalThis.fetch;
const later = globalThis.setTimeout;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  sent = [];
  answer = () => Response.json({ status: 1 });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) !== "https://us.i.posthog.com/batch/") return real(input, init);
    sent.push(JSON.parse(String(init?.body)));
    return answer();
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const fresh = () => env.COUNTS.get(env.COUNTS.idFromName(`t${++n}`));
type Stub = ReturnType<typeof fresh>;
/** Gives a Durable Object the setting, as a deploy with the secret does. */
const withToken = (stub: unknown, more: Msg = {}): Promise<void> =>
  (runInDurableObject as any)(stub, (o: any) => { o.env = { ...o.env, POSTHOG_HOURLY_TOKEN: TOKEN, ...more }; });
const rows = (stub: Stub) => runInDurableObject(stub, (_, s) =>
  Object.fromEntries(["hours", "counts", "rooms"].map((t) => [t, s.storage.sql.exec(`SELECT * FROM ${t}`).toArray()])) as Record<string, Msg[]>);
const hash = (c: string) => c.repeat(64);
const nowHour = () => Math.floor(Date.now() / HOUR);

describe("an hour's totals", () => {
  it("go to PostHog once the hour is over, and only as counts", async () => {
    const stub = fresh();
    await withToken(stub);
    await stub.add({ "rooms:requests": 5, "rooms:4xx": 2, "rooms:5xx": 1, "hosting:deploys": 1 });
    await stub.add({ "rooms:requests": 1 });
    await stub.room(nowHour(), hash("a"), 2);
    await stub.room(nowHour(), hash("b"), 3);
    await stub.room(nowHour(), hash("a"), 0);
    expect(sent).toEqual([]);
    at("11:00:00");
    await runDurableObjectAlarm(stub);
    const common = { source: "relay", whole_hour: false, $process_person_profile: false, $geoip_disable: true };
    const event = (name: string, properties: Msg) => ({ event: name, uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/), distinct_id: "relay", timestamp: "2037-12-26T10:00:00.000Z", properties: { ...properties, ...common } });
    expect(sent).toEqual([{ api_key: TOKEN, batch: [
      event("relay_hour", { route: "rooms", requests: 6, errors_4xx: 2, errors_5xx: 1 }),
      event("rooms_hour", { rooms: 2, people_at_busiest: 5 }),
      event("hosting_hour", { deploys: 1 }),
    ] }]);
    expect(await rows(stub)).toEqual({ hours: [], counts: [], rooms: [] });
  });

  it("say when they cover a whole hour, a quiet one before it or not", async () => {
    const stub = fresh();
    await withToken(stub);
    await stub.add({ "health:requests": 1 });
    at("11:00:00");
    await runDurableObjectAlarm(stub);
    at("14:30:00");
    await stub.add({ "health:requests": 1 });
    at("15:00:00");
    await runDurableObjectAlarm(stub);
    expect(sent.map((s) => s.batch[0].properties.whole_hour)).toEqual([false, true]);
  });

  it("are kept when PostHog fails, sent again under the same ids, and dropped after a day", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = fresh();
    await withToken(stub);
    await stub.add({ "health:requests": 1 });
    await stub.room(nowHour(), hash("a"), 1);
    answer = () => new Response("no", { status: 500 });
    at("11:00:00");
    await runDurableObjectAlarm(stub);
    const kept = await rows(stub);
    expect(kept.counts).toHaveLength(2);
    expect(kept.rooms, "a room's hash goes when its hour ends, sent or not").toEqual([]);
    expect(await runInDurableObject(stub, (_, s) => s.storage.getAlarm())).toBe(Date.now() + 10 * 60_000);
    answer = () => Response.json({ status: 1 });
    at("11:10:00");
    await runDurableObjectAlarm(stub);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);

    answer = () => new Response("no", { status: 500 });
    await stub.add({ "health:requests": 1 });
    vi.setSystemTime(START + 30 * HOUR);
    await runDurableObjectAlarm(stub);
    expect(sent).toHaveLength(2);
    expect(await rows(stub)).toEqual({ hours: [], counts: [], rooms: [] });
  });

  it("let a room's hash go as its hour ends, though a send failed just before", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = fresh();
    await withToken(stub);
    answer = () => new Response("no", { status: 500 });
    await stub.add({ "health:requests": 1 });
    at("11:55:00");
    await stub.room(nowHour(), hash("a"), 1);
    await runDurableObjectAlarm(stub);
    expect(sent).toHaveLength(1);
    expect((await rows(stub)).rooms).toHaveLength(1);
    expect(await runInDurableObject(stub, (_, s) => s.storage.getAlarm())).toBe(Date.parse("2037-12-26T12:00:00Z"));
    at("12:00:00");
    await runDurableObjectAlarm(stub);
    expect((await rows(stub)).rooms).toEqual([]);
  });

  it("take no name that isn't on the list, and no room but by its hash in its own hour", async () => {
    const stub = fresh();
    await withToken(stub);
    await stub.add({ "/api/rooms/abc": 1, "rooms:secret": 1, "rooms:requests": -1, "health:requests": 1.5 });
    await stub.room(nowHour(), "the-room-itself", 1);
    await stub.room(nowHour() - 1, hash("a"), 1);
    const held = await rows(stub);
    expect([held.counts, held.rooms]).toEqual([[], []]);
  });

  it("are dropped, not sent, once the setting is gone", async () => {
    const stub = fresh();
    await stub.add({ "health:requests": 1 });
    at("11:00:00");
    await runDurableObjectAlarm(stub);
    expect(sent).toEqual([]);
    expect(await rows(stub)).toEqual({ hours: [], counts: [], rooms: [] });
  });
});

/** Only the counts' own wait is skipped: the test tools have timeouts of theirs. */
function gatherAtOnce() {
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((go: () => void, ms: number) => later(go, ms === 10_000 ? 0 : ms)) as any);
}

describe("a request", () => {
  /** What one request adds, through the real gathering. */
  async function counted(method: string, url: string, status: number, token: string | undefined = TOKEN) {
    gatherAtOnce();
    const add = vi.fn(async () => {});
    const ctx = createExecutionContext();
    const given = new Response(null, { status });
    const got = await countRequest(new Request(url, { method }), Promise.resolve(given), { POSTHOG_HOURLY_TOKEN: token, COUNTS: { idFromName: () => "id", get: () => ({ add }) } as any }, ctx);
    expect(got).toBe(given);
    await waitOnExecutionContext(ctx);
    return add.mock.calls.map((c: unknown[]) => c[0]);
  }

  it("counts under its group, with its kind of failure", async () => {
    const room = "a".repeat(32);
    expect(await counted("GET", `https://yoke.is/api/rooms/${room}/ws?x=secret`, 200)).toEqual([{ "rooms:requests": 1 }]);
    expect(await counted("GET", "https://yoke.is/api/credits", 401)).toEqual([{ "credits:requests": 1, "credits:4xx": 1 }]);
    expect(await counted("GET", "https://yoke.is/wp-login.php", 503)).toEqual([{ "other:requests": 1, "other:5xx": 1 }]);
    expect(await counted("POST", "https://yoke.is/api/deploys/plan", 200)).toEqual([{ "deploys:requests": 1, "hosting:deploys": 1 }]);
    expect(await counted("DELETE", "https://yoke.is/api/deploys/plan", 200)).toEqual([{ "deploys:requests": 1, "hosting:takedowns": 1 }]);
    expect(await counted("POST", "https://yoke.is/api/deploys/plan/rollback", 200)).toEqual([{ "deploys:requests": 1 }]);
  });

  it("counts nothing without the setting, or for a preview's own question to the relay", async () => {
    expect(await counted("GET", "https://yoke.is/api/health", 200, "")).toEqual([]);
    expect(await counted("GET", `https://relay.internal/api/preview-access/ydp-${"a".repeat(20)}`, 200)).toEqual([]);
  });

  it("is counted, and still fails, when the relay throws", async () => {
    const names: unknown[] = [];
    gatherAtOnce();
    const ctx = createExecutionContext();
    const counts = { idFromName: () => "id", get: () => ({ add: async (c: unknown) => { names.push(c); } }) } as any;
    await expect(countRequest(new Request("https://yoke.is/api/mail/x"), Promise.reject(new Error("boom")), { POSTHOG_HOURLY_TOKEN: TOKEN, COUNTS: counts }, ctx)).rejects.toThrow("boom");
    await waitOnExecutionContext(ctx);
    expect(names).toEqual([{ "mail:requests": 1, "mail:5xx": 1 }]);
  });

  it("passes several on in one call, and starts again when the work that would have was cancelled", async () => {
    const go: (() => void)[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void) => { go.push(f); return 0; }) as any);
    const add = vi.fn(async () => {});
    const work: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void work.push(p) } as any;
    const hourly = { POSTHOG_HOURLY_TOKEN: TOKEN, COUNTS: { idFromName: () => "id", get: () => ({ add }) } as any };
    tally(hourly, ctx, ["health:requests"]);
    tally(hourly, ctx, ["health:requests"]);
    expect(go).toHaveLength(1);
    at("10:21:00"); // the first never ran
    tally(hourly, ctx, ["health:requests"]);
    expect(go).toHaveLength(2);
    go[1]();
    await work[1];
    expect(add.mock.calls).toEqual([[{ "health:requests": 3 }]]);
  });

  it("reaches the hour's totals through the relay itself", async () => {
    gatherAtOnce();
    const ctx = createExecutionContext();
    const relay = { ...env, POSTHOG_HOURLY_TOKEN: TOKEN } as unknown as Env;
    expect((await worker.fetch(new Request("https://relay.test/api/health"), relay, ctx)).status).toBe(200);
    expect((await worker.fetch(new Request("https://relay.test/nothing-here"), relay, ctx)).status).toBe(404);
    await waitOnExecutionContext(ctx);
    const { counts } = await rows(env.COUNTS.get(env.COUNTS.idFromName("hours")));
    expect(Object.fromEntries(counts.map((c) => [c.name, c.n]))).toEqual({ "health:requests": 1, "other:requests": 1, "other:4xx": 1 });
  });

  it("groups by the start of its path only at a slash", () => {
    expect(["/api/rooms", "/api/rooms/x", "/api/roomsx", "/s/a/b", "/support", "/preview-open/x", "/api/preview-data/x/words", "/sign-in", "/auth-logo.svg", "/.well-known/apple-app-site-association", "/"].map(routeOf))
      .toEqual(["rooms", "rooms", "other", "shared", "other", "previews", "previews", "sign_in", "sign_in", "sign_in", "other"]);
  });
});

describe("a hosted page's answer", () => {
  const html = (status = 200) => new Response("x", { status, headers: { "content-type": "text/html" } });
  const get = new Request("https://plan.example/");
  it.each([
    ["a page served", html(), "page", "hosting:pages"],
    ["a file", new Response("x", { headers: { "content-type": "text/css" } }), "page", null],
    ["the page's own not found", html(404), "page", null],
    ["the page's own failure", html(500), "page", "hosting:errors"],
    ["a refusal by Yoke", html(403), undefined, "hosting:refusals"],
    ["a paused page", html(503), "paused", "hosting:refusals"],
    ["Yoke's own failure", html(503), undefined, "hosting:errors"],
    ["a refused call for an app's data", Response.json({ error: "no_value" }, { status: 404 }), "data", null],
    ["a failed call for an app's data", Response.json({ error: "unavailable" }, { status: 503 }), "data", "hosting:errors"],
    ["Yoke's sign-in redirect", new Response(null, { status: 303 }), undefined, null],
  ] as const)("%s", (_, response, by, is) => expect(outcome(get, response, by)).toBe(is));

  /** What the dispatcher itself adds for a visit, when the relay answers its access check with `access`. */
  async function visit(access: () => Response, path = "/") {
    gatherAtOnce();
    const name = `ydp-${"a".repeat(20)}`;
    vi.mocked(globalThis.fetch).mockImplementation(async () => access());
    const add = vi.fn(async () => {});
    const ctx = createExecutionContext();
    await dispatcher.fetch(new Request(`https://plan--${name}.users.example.test${path}`, { headers: { "sec-fetch-site": "same-origin" } }), {
      CONTENT_DOMAIN: "users.example.test", LOGIN_ORIGIN: "https://relay.example.test", ACCESS_CHECK_KEY: "test-check-key-that-is-long-enough-for-it",
      DISPATCHER: { get: () => ({ fetch: async () => html() }) }, POSTHOG_HOURLY_TOKEN: TOKEN, COUNTS: { idFromName: () => "id", get: () => ({ add }) },
    } as unknown as HostingEnv, ctx);
    await waitOnExecutionContext(ctx);
    return add.mock.calls.map((c: unknown[]) => c[0]);
  }

  it("is counted by the dispatcher", async () => {
    const name = `ydp-${"a".repeat(20)}`;
    expect(await visit(() => Response.json({ script: `${name}-v${"b".repeat(20)}`, tenant: "c".repeat(20) }))).toEqual([{ "hosting:pages": 1 }]);
    expect(await visit(() => new Response(null, { status: 402 }))).toEqual([{ "hosting:refusals": 1 }]);
  });

  it("isn't a visit when it is about the app's own data", async () => {
    const asked = (status: number, error: string) => visit(() => Response.json({ error }, { status }), "/__yoke/data/words");
    expect(await asked(404, "no_value")).toEqual([]);
    expect(await asked(402, "paused")).toEqual([{ "hosting:refusals": 1 }]);
    expect(await asked(500, "broken")).toEqual([{ "hosting:errors": 1 }]);
  });

  it("goes out as the hosting server's, not the relay's", async () => {
    const stub = fresh();
    await runInDurableObject(stub, async (_, state) => {
      const counts = new HostingCounts(state, { POSTHOG_HOURLY_TOKEN: TOKEN });
      await counts.add({ "hosting:pages": 2 });
      at("11:00:00");
      await counts.alarm();
    });
    expect(sent[0].batch).toMatchObject([{ event: "hosting_hour", distinct_id: "hosted", properties: { pages: 2, source: "hosted" } }]);
  });
});

describe("a project's room", () => {
  beforeEach(() => mockClerk());

  /** The room with the setting on, and every count it passes on. */
  async function counting(stub: DurableObjectStub<Room>, token: string | undefined = TOKEN) {
    const said: { hour: number; room: string; people: number }[] = [];
    await withToken(stub, { POSTHOG_HOURLY_TOKEN: token, COUNTS: { idFromName: () => "id", get: () => ({ room: async (hour: number, room: string, people: number) => { said.push({ hour, room, people }); } }) } });
    return said;
  }

  it("counts once an hour as it is used, and as people come and go, under a hash that changes hourly", async () => {
    vi.setSystemTime(vi.getRealSystemTime());
    const { room, host, member, stub } = await project();
    const guest = await member("guest");
    const said = await counting(stub);
    const a = await socket(room, host, undefined, false);
    await vi.waitFor(() => expect(said.map((s) => s.people)).toEqual([1]));
    const b = await socket(room, guest, undefined, false);
    await vi.waitFor(() => expect(said.map((s) => s.people)).toEqual([1, 2]));
    a.send({ type: "event", body: "sealed" });
    await b.until((m) => m.type === "event");
    expect(said, "a message in an hour already counted adds nothing").toHaveLength(2);
    vi.setSystemTime(Date.now() + HOUR);
    a.send({ type: "event", body: "sealed again" });
    await vi.waitFor(() => expect(said.map((s) => s.people)).toEqual([1, 2, 2]));
    b.ws.close(1000);
    await vi.waitFor(() => expect(said.map((s) => s.people)).toEqual([1, 2, 2, 1]));
    expect(said[0].room).toBe(said[1].room);
    expect(said[2].room).toBe(said[3].room);
    expect(said[2].room).not.toBe(said[0].room);
    expect(said[0].room).toMatch(/^[0-9a-f]{64}$/);
    expect(said[0].room).not.toBe(stub.id.toString());
    a.ws.close(1000);
  });

  it("counts a change made over HTTP, with or without anyone connected, but not a read or a refusal", async () => {
    vi.setSystemTime(vi.getRealSystemTime());
    const { api, member, stub } = await project();
    const viewer = await member("viewer", "viewer");
    const said = await counting(stub);
    const guest = await member("guest");
    expect((await api(guest, "GET", "/tasks")).status).toBe(200);
    expect((await api(viewer, "POST", "/tasks", { title: "No" })).status).toBe(403);
    expect(said).toEqual([]);
    expect((await api(guest, "POST", "/tasks", { title: "Plan" })).status).toBeLessThan(300);
    await vi.waitFor(() => expect(said.map((s) => s.people)).toEqual([0]));
    expect((await api(guest, "POST", "/tasks", { title: "Plan two" })).status).toBeLessThan(300);
    expect(said).toHaveLength(1);
  });

  it("counts for the hour its only person leaves in", async () => {
    vi.setSystemTime(vi.getRealSystemTime());
    const { room, host, stub } = await project();
    const said = await counting(stub);
    const a = await socket(room, host, undefined, false);
    await vi.waitFor(() => expect(said).toHaveLength(1));
    vi.setSystemTime(Date.now() + HOUR);
    a.ws.close(1000);
    await vi.waitFor(() => expect(said.map((s) => [s.hour - said[0].hour, s.people])).toEqual([[0, 1], [1, 0]]));
  });

  it("counts for the hour its only person is removed in", async () => {
    vi.setSystemTime(Math.floor(vi.getRealSystemTime() / HOUR) * HOUR - 5 * 60_000);
    const { room, member, rooms, stub } = await project();
    const guest = await member("guest");
    const said = await counting(stub);
    const a = await socket(room, guest, undefined, false);
    await vi.waitFor(() => expect(said).toHaveLength(1));
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect((await rooms("DELETE", `/members/${guest.user}`)).status).toBe(204);
    await a.closed;
    a.ws.close(1000);
    await vi.waitFor(() => expect(said.map((s) => [s.hour - said[0].hour, s.people])).toEqual([[0, 1], [1, 0]]));
  });

  it("counts someone let in while they wait, connected", async () => {
    vi.setSystemTime(vi.getRealSystemTime());
    const { room, host, member, rooms, stub } = await project();
    const guest = await member("guest", "collaborator", false);
    const said = await counting(stub);
    const a = await socket(room, host, undefined, false);
    const b = await socket(room, guest, undefined, false);
    await b.until((m) => m.type === "hello");
    expect(said.at(-1)?.people).toBe(1);
    expect((await rooms("POST", `/members/${guest.user}/admit`)).status).toBe(204);
    await vi.waitFor(() => expect(said.at(-1)?.people).toBe(2));
    a.ws.close(1000);
    b.ws.close(1000);
  });

  it("isn't counted for someone who doesn't get in, or without the setting", async () => {
    vi.setSystemTime(vi.getRealSystemTime());
    const { room, host, member, stub } = await project();
    const said = await counting(stub);
    const waiting = await socket(room, await member("waiting", "collaborator", false), undefined, false);
    await waiting.until((m) => m.type === "hello");
    const stranger = await socket(room, { user: "x", token: "nope" }, undefined, false);
    await stranger.closed;
    stranger.ws.close(1000);
    // The relay hears of that close on its own time.
    await vi.waitFor(() => runInDurableObject(stub, (_, state) => expect(state.getWebSockets()).toHaveLength(1)));
    expect(said).toEqual([]);
    const off = await counting(stub, "");
    const a = await socket(room, host, undefined, false);
    await a.until((m) => m.type === "hello");
    expect(off).toEqual([]);
    a.ws.close(1000);
    waiting.ws.close(1000);
  });
});
