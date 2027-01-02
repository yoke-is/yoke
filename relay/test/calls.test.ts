import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { exportSPKI, generateKeyPair, importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCallFrame, readCallKey, readCallPass, readCallRefusal, type CallPass } from "../../src/callFormats";
import { AGAIN_MS, CallSeat, KEY_MISSING_MS, LOST_MS, type CallLink, type Heard } from "../../src/callKeys";
import { CallServer } from "../src/callServer";
import { Calls } from "../src/calls";
import type { State } from "../src/callState";
import type { Room } from "../src/room";
import { addresses, BASE, call, gone, joinTeam, mockClerk, person, project, socket, teams, type Msg, type Someone } from "./projectFixture";

type Project = Awaited<ReturnType<typeof project>>;
const SET = { LIVEKIT_URL: "wss://calls.test", LIVEKIT_API_KEY: "key_7Kd2", LIVEKIT_API_SECRET: "secret_Zq81mWv3" };
const WEB = "yoke-web-test";
const ALT = { CLERK_ALT_ISSUER: "https://clerk.next.test", CLERK_ALT_AUDIENCE: "yoke-next" };

/** The call server: it has the rooms it was asked to make and lets in whoever holds a signed pass to
 *  one of them, for as long as the pass lasts and whatever the relay thinks of them by then. */
const callServer = () => ({
  rooms: new Map<string, Set<string>>(),
  /** What it was asked, in order: `make r`, `drop r`. */
  asked: [] as string[],
  autoCreate: false,
  /** Methods that fail, or `lost`: done, but the answer never comes back. */
  fails: new Map<string, "refused" | "lost">(),
  hold: null as null | { method: string; until: Promise<void> },
  async claims(token: string): Promise<Msg> {
    const [head, body, mark] = token.split(".");
    const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SET.LIVEKIT_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify("HMAC", key, bytes(mark), new TextEncoder().encode(`${head}.${body}`))).toBe(true);
    const claims = JSON.parse(new TextDecoder().decode(bytes(body)));
    expect(claims.iss).toBe(SET.LIVEKIT_API_KEY);
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
    return claims;
  },
  /** Someone's app comes in with a pass: what they may do there, or undefined when it opens nothing. */
  async enter({ pass }: CallPass): Promise<"speak" | "watch" | undefined> {
    const { sub, video } = await this.claims(pass);
    expect(video).toMatchObject({ roomJoin: true, roomCreate: false, canPublishData: false });
    if (this.autoCreate && !this.rooms.has(video.room)) this.rooms.set(video.room, new Set());
    if (!this.rooms.has(video.room)) return;
    this.rooms.get(video.room)!.add(sub);
    return video.canPublish ? "speak" : "watch";
  },
  async answer(url: URL, init: RequestInit): Promise<Response> {
    expect(url.search).toBe("");
    const { sub, video } = await this.claims(new Headers(init.headers).get("authorization")!.slice(7));
    if (url.pathname === "/rtc/validate") {
      if (this.fails.has("validate")) return new Response("bad gateway", { status: 502 });
      expect(sub).toBeTruthy();
      return this.autoCreate || this.rooms.has(video.room) ? new Response("success") : new Response("requested room does not exist", { status: 404 });
    }
    const method = url.pathname.replace("/twirp/livekit.RoomService/", "");
    const body = JSON.parse(init.body as string);
    if (this.hold?.method === method) await this.hold.until;
    const fails = this.fails.get(method);
    if (method === "CreateRoom") this.asked.push(`make ${body.name}`);
    if (method === "DeleteRoom") this.asked.push(`drop ${body.room}`);
    if (fails === "refused") return Response.json({ code: "unavailable", msg: SET.LIVEKIT_API_SECRET }, { status: 503 });
    const missing = () => Response.json({ code: "not_found", msg: "requested room does not exist" }, { status: 404 });
    let answer: Response;
    if (method === "CreateRoom") {
      expect(video).toEqual({ roomCreate: true });
      expect(body.empty_timeout).toBeGreaterThan(60);
      expect(body.departure_timeout).toBeGreaterThan(60);
      this.rooms.set(body.name, this.rooms.get(body.name) ?? new Set());
      answer = Response.json({ name: body.name });
    } else if (method === "DeleteRoom") {
      answer = this.rooms.delete(body.room) ? Response.json({}) : missing();
    } else if (method === "ListParticipants") {
      expect(video).toEqual({ room: body.room, roomAdmin: true });
      answer = Response.json({ participants: [...(this.rooms.get(body.room) ?? [])].map((identity) => ({ identity })) });
    } else {
      expect(method).toBe("ListRooms");
      answer = Response.json({ rooms: body.names.filter((x: string) => this.rooms.has(x)).map((name: string) => ({ name })) });
    }
    if (fails === "lost") throw new TypeError("network connection lost");
    return answer;
  },
});
/** Each test has a call server of its own, at its own address: what an earlier test's project still
 *  asks, or is answered late, stays with that test's server. */
const servers = new Map<string, ReturnType<typeof callServer>>();
let server: ReturnType<typeof callServer>;
function nextServer() {
  server = callServer();
  SET.LIVEKIT_URL = `wss://calls-${servers.size}.test`;
  servers.set(SET.LIVEKIT_URL.replace("wss", "https"), server);
}

const logged: string[] = [];
let now = 0;
beforeEach(() => {
  mockClerk();
  nextServer();
  logged.length = now = 0;
  const others = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return servers.get(url.origin)?.answer(url, init!) ?? others(input, init);
  });
  for (const way of ["error", "warn", "info", "log"] as const) vi.spyOn(console, way).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
});
afterEach(async () => {
  // A call left on would go on asking the next test's call server.
  for (const { stub } of called.splice(0)) {
    await runInDurableObject(stub, async (room, s) => {
      Object.assign((room as unknown as { calls: object }).calls, { saved: undefined, erased: true });
      s.storage.kv.delete("calls");
      await s.storage.deleteAlarm();
    });
  }
  // Whatever a test did, nothing it logged holds a secret, a pass or a key.
  const all = logged.join("\n");
  expect(all).not.toContain(SET.LIVEKIT_API_SECRET);
  expect(all).not.toContain(SET.LIVEKIT_API_KEY);
  expect(all).not.toMatch(/eyJ[\w-]+\./);
  for (const key of keys) expect(all).not.toContain(key);
  vi.restoreAllMocks();
  for (const set of undo.splice(0)) set();
});

/** The projects whose calls a test turned on. */
const called: Project[] = [];
/** Settings a test gives a project's room, taken back after it. */
const undo: (() => void)[] = [];
const set = (p: Project, settings: Record<string, string>) => runInDurableObject(p.stub, (room) => {
  const its = room as unknown as { env: Record<string, unknown> };
  // All rooms share the `env` they start with: in that one, an earlier test's project would find the
  // next test's call server.
  its.env = { ...its.env, ...settings };
  undo.push(() => { for (const k of Object.keys(settings)) delete its.env[k]; });
});
const calls = (p: Project) => runInDurableObject(p.stub, (room) => (room as unknown as { calls: { now: { state: State } } }).calls.now.state);
const keys = new Set<string>();

async function calling(options?: Parameters<typeof project>[0]) {
  const p = await project(options);
  called.push(p);
  await set(p, SET);
  /** From the one app each person has, unless `body` names another. */
  const ask = async (who: Someone | null, body: unknown) => {
    const from = typeof body === "object" && body && !Array.isArray(body) ? { seat: `s_${who?.user}`, ...body } : body;
    const got = await call(who, "POST", `/api/rooms/${p.room}/call`, from);
    if (got.status !== 200) return { ...got, pass: undefined };
    const pass = readCallPass(got.body)!;
    expect(pass, JSON.stringify(got.body)).toBeTruthy();
    if (pass.key.from === "relay") keys.add(pass.key.bytes);
    return { ...got, pass };
  };
  /** Starts or joins, and comes in. */
  const enter = async (who: Someone) => {
    const { pass, body } = await ask(who, { op: "start" });
    if (pass) { await server.enter(pass); return pass; }
    const joined = (await ask(who, { op: "join", id: (await calls(p)).call!.id })).pass;
    expect(joined, JSON.stringify(body)).toBeTruthy();
    await server.enter(joined!);
    return joined!;
  };
  /** Waits until the call is as `is` says. */
  const until = (is: (s: State) => boolean) => vi.waitFor(async () => {
    const s = await calls(p);
    if (!is(s)) throw new Error(JSON.stringify(s));
    return s;
  }, { timeout: 5000, interval: 10 });
  const live = (gen: number) => until((s) => s.call?.state === "live" && s.call.gen === gen);
  return { ...p, ask, enter, until, live };
}
/** `ms` later, as far as the relay can tell, its alarm goes off. */
async function later(p: Project, ms: number) {
  now += ms;
  if (!vi.isMockFunction(Date.now)) {
    const clock = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => clock() + now);
  }
  await runInDurableObject(p.stub, (_, s) => s.storage.setAlarm(Date.now() + 3_600_000));
  await runDurableObjectAlarm(p.stub);
}
const frames = (s: { got: Msg[] }) => s.got.filter((m) => m.type === "call").map((m) => {
  expect(readCallFrame(m)).toEqual(m);
  return m.call ? `${m.call.state} ${m.call.gen}` : m.ended ? `ended ${m.ended.why}` : "none";
});

/** A sign-in token from an instance, for one of its apps. */
async function token(user: string, client: string, issuer = env.CLERK_ISSUER, key?: CryptoKey) {
  return new SignJWT({ client_id: client }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user).setIssuer(issuer).setIssuedAt().setExpirationTime("1h").sign(key ?? await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
}

describe.each([["the Mac app", env.CLERK_AUDIENCE], ["the web app", WEB]])("who gets a pass, signed in from %s", (_, client) => {
  it("only someone let in to this project, by the instance that let them in", async () => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const p = await calling();
    await set(p, { CLERK_WEB_AUDIENCE: WEB, ...ALT, CLERK_ALT_WEB_AUDIENCE: "yoke-next-web", CLERK_ALT_JWT_KEY: await exportSPKI(pair.publicKey), CLERK_ALT_SECRET_KEY: "sk_test_alt" });
    const as = async (who: Someone) => ({ ...who, token: await token(who.user, client) });
    const ann = await as(await p.member("ann"));
    const removed = await as(await p.member("rem"));
    const waiting = await as(await p.member("wait", "collaborator", false));
    const elsewhere = await as(await (await project()).member("else"));
    await p.api(p.host, "DELETE", `/members/${removed.user}`);

    const { pass } = await p.ask(ann, { op: "start" });
    expect(await server.enter(pass!)).toBe("speak");
    const id = pass!.id;
    const wrong = { user: ann.user, token: await token(ann.user, client === WEB ? "yoke-next-web" : ALT.CLERK_ALT_AUDIENCE, ALT.CLERK_ALT_ISSUER, pair.privateKey) };
    for (const [who, status, code] of [
      [await as(await person("non")), 403, "not_member"], [waiting, 403, "not_member"], [removed, 403, "not_member"],
      [elsewhere, 403, "not_member"], [wrong, 403, "not_member"], [null, 401, "unauthorized"],
      [{ user: ann.user, token: "not.a.token" }, 401, "unauthorized"],
      [{ user: ann.user, token: await token(ann.user, "another-app") }, 401, "unauthorized"],
    ] as const) {
      for (const body of [{ op: "start" }, { op: "join", id }, { op: "end", id }]) {
        expect(await p.ask(who, body)).toMatchObject({ status, body: { error: code } });
      }
    }
    expect((await calls(p)).call!.people.map((x) => x.member)).toEqual([ann.user]);
  });
});

describe("a call", () => {
  it("gives the shared formats, and never an account's id or name to the call server", async () => {
    const p = await calling();
    const ann = await p.member("ann");
    const res = await SELF.fetch(`${BASE}/api/rooms/${p.room}/call`, { method: "POST", headers: { authorization: `Bearer ${ann.token}` }, body: JSON.stringify({ op: "start", seat: "s_1" }) });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const pass = readCallPass(await res.json())!;
    expect(pass).toMatchObject({ gen: 1, server: SET.LIVEKIT_URL, can: "speak", key: { from: "relay" } });
    const claims = await server.claims(pass.pass);
    expect(claims).toEqual({ iss: SET.LIVEKIT_API_KEY, sub: pass.p, nbf: expect.any(Number), exp: pass.expires_at / 1000, video: { room: (await calls(p)).call!.room, roomJoin: true, roomCreate: false, canPublish: true, canPublishData: false, canSubscribe: true } });
    expect(pass.expires_at - Date.now()).toBeLessThanOrEqual(120_000);
    expect(JSON.stringify(claims)).not.toContain(ann.user);
  });

  it("is one call when two people start at once, with the same key", async () => {
    const p = await calling();
    const people = [await p.member("ann"), await p.member("bo"), p.host];
    const passes = await Promise.all(people.map(async (who) => (await p.ask(who, { op: "start" })).pass!));
    expect(new Set(passes.map((x) => x.id)).size).toBe(1);
    expect(new Set(passes.map((x) => JSON.stringify(x.key))).size).toBe(1);
    expect(new Set(passes.map((x) => x.p)).size).toBe(3);
    expect(server.asked.filter((x) => x.startsWith("make"))).toHaveLength(1);
  });

  it("has a Viewer watch: their pass can't speak, and they can't start one", async () => {
    const p = await calling();
    const vic = await p.member("vic", "viewer");
    expect(await p.ask(vic, { op: "start" })).toMatchObject({ status: 403, body: { error: "viewer" } });
    const { id } = await p.enter(p.host);
    const { pass } = await p.ask(vic, { op: "join", id });
    expect(pass!.can).toBe("watch");
    expect(await server.enter(pass!)).toBe("watch");
  });

  it("ignores a person, role or room in the body, and refuses what isn't a request", async () => {
    const p = await calling();
    const [vic, ann] = [await p.member("vic", "viewer"), await p.member("ann")];
    const { id } = await p.enter(p.host);
    const { pass } = await p.ask(vic, { op: "join", id, member: p.host.user, role: "owner", can: "speak", room: "r_mine", p: "p_mine" });
    expect(pass!.can).toBe("watch");
    const { sub, video } = await server.claims(pass!.pass);
    expect([sub, video.room, video.canPublish]).toEqual([(await calls(p)).call!.passes[vic.user].p, (await calls(p)).call!.room, false]);
    expect(await p.ask(ann, { op: "end", id, member: p.host.user, owner: true })).toMatchObject({ status: 403, body: { error: "not_yours" } });
    for (const body of [{}, { op: "remove", id }, { op: "join" }, { op: "start", seat: undefined }, { op: "join", id, seat: "s".repeat(65) }, { op: "leave", id, seat: "<b>" }, "start", null]) expect(await p.ask(ann, body)).toMatchObject({ status: 400 });
    expect((await call(ann, "GET", `/api/rooms/${p.room}/call`)).status).toBe(405);
  });

  it("in a project kept on a Mac has a person hand out the key, never the relay", async () => {
    const p = await calling({ moved: false });
    const ann = await p.member("ann");
    const pass = await p.enter(ann);
    expect(pass.key).toEqual({ from: "keeper" });
    const ws = await socket(p.room, p.host, undefined, false);
    expect((await ws.until((m) => m.type === "call")).call.keeper).toBe(ann.user);
  });

  it("ends for everyone when its starter or an Owner says so, and its room goes", async () => {
    const p = await calling();
    const [ann, ed] = [await p.member("ann"), await p.member("ed", "owner")];
    for (const by of [ann, ed]) {
      const pass = await p.enter(ann);
      expect((await p.ask(by, { op: "end", id: pass.id })).status).toBe(204);
      await p.until((s) => !s.call && !s.closing.length);
      expect(await server.enter(pass)).toBeUndefined();
      expect(await p.ask(ann, { op: "join", id: pass.id })).toMatchObject({ status: 409, body: { error: "call_ended" } });
    }
  });

  it("is told to everyone let in, in the app and the browser, on connect and at each change", async () => {
    const p = await calling();
    const [ann, waits] = [await p.member("ann"), await p.member("wait", "collaborator", false)];
    const mac = await socket(p.room, p.host, undefined, false), web = await socket(p.room, ann), out = await socket(p.room, waits);
    for (const s of [mac, web]) await s.until((m) => m.type === "call" && m.call === null);
    const { id } = await p.enter(ann);
    for (const s of [mac, web]) await s.until((m) => m.call?.people?.length === 1);
    const late = await socket(p.room, ann);
    expect((await late.until((m) => m.type === "call")).call).toMatchObject({ id, started_by: ann.user, keeper: null });
    await p.ask(ann, { op: "end", id });
    for (const s of [mac, web]) await s.until((m) => m.ended?.why === "ended" && m.ended.id === id);
    expect(frames(mac)).toEqual(frames(web));
    expect(frames(mac)).toEqual(["none", "changing 1", "live 1", "live 1", "ended ended"]);
    expect(frames(out)).toEqual([]);
    // Let in now: told like anyone.
    await p.rooms("POST", `/members/${waits.user}/admit`);
    await out.until((m) => m.type === "call");
  });
});

it("what an earlier test's projects do late never reaches the next test's call server", async () => {
  const [slow, left] = [await calling(), await calling()];
  const bo = await slow.member("bo");
  await slow.enter(slow.host);
  await slow.enter(bo);
  await left.enter(left.host);
  const { room } = (await calls(slow)).call!;
  const earlier = server;
  earlier.asked = [];
  let go = () => {}, held = false;
  const until = new Promise<void>((r) => { go = r; });
  earlier.hold = { method: "DeleteRoom", get until() { held = true; return until; } };
  await slow.api(slow.host, "DELETE", `/members/${bo.user}`);
  await vi.waitFor(() => expect(held).toBe(true));

  // The next test begins.
  nextServer();
  await calling();
  go();
  const { call: next } = await slow.live(2);
  await later(left, 61_000);
  expect(earlier.asked).toEqual([`drop ${room}`, `make ${next!.room}`]);
  expect(server.asked).toEqual([]);
  expect(server.rooms.size).toBe(0);
});

/** Ada, who started the call, Bo in it too, and the ways Bo stops being someone who may speak. */
const WAYS: [string, (p: Awaited<ReturnType<typeof calling>>, bo: Someone) => Promise<unknown>][] = [
  ["removal", (p, bo) => p.api(p.host, "DELETE", `/members/${bo.user}`)],
  ["removal by the Mac app", (p, bo) => p.rooms("DELETE", `/members/${bo.user}`)],
  ["leaving the project", (p, bo) => p.api(bo, "POST", "/leave", {})],
  ["leaving from the Mac app", (p, bo) => call(bo, "POST", `/api/rooms/${p.room}/leave`)],
  ["demotion", (p, bo) => p.join(bo, "viewer")],
  ["an account gone from Clerk", async (p, bo) => {
    gone.add(bo.user);
    await runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE people SET checked = 0"));
    return p.ask(bo, { op: "start" });
  }],
];

describe("replacing the call", () => {
  it.each(WAYS)("%s: the old room goes, then a new one is made, then it is live", async (way, out) => {
    const p = await calling();
    const [ada, bo] = [await p.member("ada"), await p.member("bo")];
    const first = await p.enter(ada), old = await p.enter(bo);
    const { room } = (await calls(p)).call!;
    const ws = await socket(p.room, ada);
    await ws.until((m) => m.type === "call");
    server.asked = [];
    let go = () => {};
    server.hold = { method: "DeleteRoom", until: new Promise((r) => { go = r; }) };
    await out(p, bo);
    await ws.until((m) => m.call?.state === "changing");
    // Told already, and not live however long the deletion takes.
    expect(await p.ask(ada, { op: "join", id: first.id })).toMatchObject({ status: 409, body: { error: "changing", retry_ms: 1000 } });
    expect(server.asked).toEqual([]);
    go();
    const { call: next } = await p.live(2);
    expect(server.asked).toEqual([`drop ${room}`, `make ${next!.room}`]);
    expect(frames(ws)).toEqual(["live 1", "changing 2", "live 2"]);
    for (const pass of [old, first]) expect(await server.enter(pass)).toBeUndefined();
    const again = (await p.ask(ada, { op: "join", id: first.id })).pass!;
    expect(again).toMatchObject({ id: first.id, gen: 2 });
    expect(again.p).not.toBe(first.p);
    expect(again.key).not.toEqual(first.key);
    expect(await server.enter(again)).toBe("speak");
    const theirs = await p.ask(bo, { op: "join", id: first.id });
    expect(theirs.pass?.can ?? "none").toBe(way === "demotion" ? "watch" : "none");
    gone.delete(bo.user);
  });

  it("a closed domain takes out everyone it let in", async () => {
    const p = await calling();
    const bo = await person("bo");
    addresses.set(bo.user, [{ id: "w", email_address: `${bo.user}@acme.com`, verification: { status: "verified" } }]);
    expect((await p.api(p.host, "POST", "/domains", { domain: "acme.com", role: "collaborator" })).status).toBe(201);
    expect((await p.api(bo, "POST", "/join", { domain: "acme.com" })).status).toBe(201);
    await p.enter(p.host);
    const pass = await p.enter(bo);
    expect((await p.api(p.host, "DELETE", "/domains/acme.com")).body.removed).toEqual([bo.user]);
    await p.live(2);
    expect(await server.enter(pass)).toBeUndefined();
    expect(await p.ask(bo, { op: "join", id: pass.id })).toMatchObject({ status: 403 });
  });

  it("someone out of an older project's team is out of its call", async () => {
    const p = await calling({ team: true, moved: false });
    const bo = await person("bo");
    joinTeam("org_t", bo);
    await p.join(bo, "collaborator");
    await p.enter(p.host);
    const pass = await p.enter(bo), ws = await socket(p.room, bo, undefined, false);
    await ws.until((m) => m.type === "call");
    teams.get("org_t")!.delete(bo.user);
    await runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", bo.user));
    await later(p, 0);
    expect(await ws.closed).toBe(4004);
    await p.live(2);
    expect(await server.enter(pass)).toBeUndefined();
  });

  it("someone Clerk no longer knows is out of it, with no connection to the relay at all", async () => {
    const p = await calling();
    const bo = await p.member("bo");
    await p.enter(p.host);
    await p.enter(bo);
    const { room } = (await calls(p)).call!;
    gone.add(bo.user);
    await later(p, 6 * 60_000);
    // By now the call server has renewed their pass, so only a room that is gone keeps them out.
    const { call: next } = await p.live(2);
    expect([...server.rooms.keys()]).toEqual([next!.room]);
    expect(next!.room).not.toBe(room);
    gone.delete(bo.user);
  });

  it.each([
    ["removed", "DELETE FROM members WHERE id = ?", undefined],
    ["made a Viewer", "UPDATE members SET role = 'viewer' WHERE id = ?", "watch"],
  ])("someone %s by a relay that knew nothing of calls is found within a minute", async (_, sql, can) => {
    const p = await calling();
    const bo = await p.member("bo");
    await p.enter(p.host);
    const { id } = await p.enter(bo);
    const { room } = (await calls(p)).call!;
    await runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec(sql, bo.user));
    await later(p, 61_000);
    await p.live(2);
    expect(server.rooms.has(room)).toBe(false);
    expect((await p.ask(bo, { op: "join", id })).pass?.can).toBe(can);
  });

  it.each([
    ["removed", (p: Project, user: string) => p.api(p.host, "DELETE", `/members/${user}`), undefined],
    ["made a Viewer", (p: Project, user: string) => runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE members SET role = 'viewer' WHERE id = ?", user)), "watch"],
  ] as const)("someone %s while the call they started is made gets no pass to speak", async (_, out, can) => {
    const p = await calling();
    const bo = await p.member("bo");
    let go = () => {};
    server.hold = { method: "CreateRoom", until: new Promise((r) => { go = r; }) };
    const start = p.ask(bo, { op: "start" });
    await p.until((s) => s.call?.state === "changing");
    await out(p, bo.user);
    go();
    const { status, pass } = await start;
    expect(pass?.can).toBe(can);
    expect(status).toBe(can ? 200 : 403);
  });

  it("someone found gone while the relay reads their request gets no pass", async () => {
    const p = await calling();
    const bo = await p.member("bo");
    const { id } = await p.enter(p.host);
    await p.enter(bo);
    let write!: WritableStreamDefaultWriter<Uint8Array>;
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    write = writable.getWriter();
    const answer = SELF.fetch(`${BASE}/api/rooms/${p.room}/call`, { method: "POST", headers: { authorization: `Bearer ${bo.token}` }, body: readable });
    const text = new TextEncoder().encode(JSON.stringify({ op: "join", id, seat: "s_1" }));
    void write.write(text.slice(0, 5));
    await new Promise((r) => setTimeout(r, 100));
    gone.add(bo.user);
    await runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", bo.user));
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    await p.live(2);
    void write.write(text.slice(5));
    void write.close();
    expect((await answer).status).toBe(403);
    expect((await calls(p)).call).toMatchObject({ gen: 2, passes: {} });
    gone.delete(bo.user);
  });

  /** Holds back Clerk's next answer about someone, worked out when it is asked: `asked` once it was. */
  const slowly = (who: Someone) => {
    let answer = () => {}, was = false, first = true;
    const until = new Promise<void>((r) => { answer = r; });
    const real = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!first || !url.startsWith("https://api.clerk.test") || !url.includes(who.user)) return real(input, init);
      first = false;
      const res = await real(input, init);
      was = true;
      await until;
      return res;
    });
    return { answer, asked: () => vi.waitFor(() => expect(was).toBe(true)) };
  };
  const forget = (p: Project, who: Someone) => runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", who.user));

  it.each([["project", false], ["team", true]])("in a %s: someone gone from Clerk isn't brought back by an answer asked for before that", async (_, team) => {
    const p = await calling({ team });
    const bo = await person("bo");
    if (team) joinTeam("org_t", bo);
    await p.join(bo, "collaborator");
    const { id } = await p.enter(p.host);
    await p.enter(bo);
    await forget(p, bo);
    const clerk = slowly(bo);
    const early = p.ask(bo, { op: "join", id });
    await clerk.asked();
    gone.add(bo.user);
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    await p.live(2);
    clerk.answer();
    expect(await early).toMatchObject({ status: 403, body: { error: "not_member" } });
    expect((await calls(p)).call).toMatchObject({ gen: 2, passes: {} });
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    gone.delete(bo.user);
    // Back in Clerk, and asked about since: in again.
    expect((await p.ask(bo, { op: "join", id })).status).toBe(200);
  });

  it.each(["a link", "an address"])("nor by using %s again meanwhile", async (way) => {
    const p = await calling();
    const bo = await p.member("bo");
    const { id } = await p.enter(p.host);
    const { body: link } = await p.rooms("POST", "/invites", { role: "collaborator", reusable: true });
    if (way === "an address") expect((await p.invite(`${bo.user}@example.com`, "owner")).status).toBe(201);
    await forget(p, bo);
    const clerk = slowly(bo);
    const again = way === "a link" ? call(bo, "POST", `/api/rooms/${p.room}/redeem`, { invite: link.secret }) : p.api(bo, "POST", "/join", {});
    await clerk.asked();
    gone.add(bo.user);
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    clerk.answer();
    expect(await again).toMatchObject({ status: 403, body: { error: "not_member" } });
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    gone.delete(bo.user);
  });

  it.each(["the domain", "a link"])("nor by using %s again as their address at the domain that let them in lapses", async (way) => {
    const p = await calling();
    const bo = await person("bo");
    const mailbox = (status: string) => addresses.set(bo.user, [{ id: "w", email_address: `${bo.user}@acme.com`, verification: { status } }]);
    mailbox("verified");
    expect((await p.api(p.host, "POST", "/domains", { domain: "acme.com", role: "collaborator" })).status).toBe(201);
    expect((await p.api(bo, "POST", "/join", { domain: "acme.com" })).status).toBe(201);
    const { body: link } = await p.rooms("POST", "/invites", { role: "collaborator", reusable: true });
    const { id } = await p.enter(p.host);
    await forget(p, bo);
    const back = () => way === "a link" ? call(bo, "POST", `/api/rooms/${p.room}/redeem`, { invite: link.secret }) : p.api(bo, "POST", "/join", { domain: "acme.com" });
    const clerk = slowly(bo);
    const early = back();
    await clerk.asked();
    mailbox("unverified");
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    clerk.answer();
    expect(await early).toMatchObject({ status: 403, body: { error: "not_member" } });
    expect((await p.ask(bo, { op: "join", id })).status).toBe(403);
    // Verified again, and asked about since: in again.
    mailbox("verified");
    expect((await back()).status).toBe(201);
    addresses.delete(bo.user);
  });

  it("someone whose sign-in runs out while the relay reads their request, or makes the call's room, gets no pass", async () => {
    const p = await calling();
    const bo = await p.member("bo");
    const brief = async () => ({ ...bo, token: await new SignJWT({ client_id: env.CLERK_AUDIENCE }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setSubject(bo.user).setIssuer(env.CLERK_ISSUER).setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 2).sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256")) });
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const write = writable.getWriter();
    const text = new TextEncoder().encode(JSON.stringify({ op: "start", seat: "s_1" }));
    const answer = SELF.fetch(`${BASE}/api/rooms/${p.room}/call`, { method: "POST", headers: { authorization: `Bearer ${(await brief()).token}` }, body: readable });
    void write.write(text.slice(0, 5));
    await new Promise((r) => setTimeout(r, 2100));
    void write.write(text.slice(5));
    void write.close();
    const res = await answer;
    expect([res.status, await res.json()]).toEqual([401, { error: "unauthorized" }]);
    expect(await calls(p)).toEqual({ call: null, closing: [] });

    let go = () => {};
    server.hold = { method: "CreateRoom", until: new Promise((r) => { go = r; }) };
    const start = p.ask(await brief(), { op: "start" });
    await p.until((s) => s.call?.state === "changing");
    await new Promise((r) => setTimeout(r, 2100));
    go();
    expect(await start).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect((await calls(p)).call!.passes).toEqual({});
  }, 15_000);

  it("someone removed while the call server's settings are blank is out soon after they are back, with nobody here", async () => {
    const p = await calling();
    const bo = await p.member("bo");
    await p.enter(p.host);
    await p.enter(bo);
    const { room } = (await calls(p)).call!;
    await set(p, { LIVEKIT_URL: "" });
    expect((await p.api(p.host, "DELETE", `/members/${bo.user}`)).status).toBe(204);
    // Only ever the room's own alarm from here, whenever it is set for.
    const alarm = async () => {
      // Null while one runs, as the first does at once.
      const at = await vi.waitFor(async () => {
        const next = await runInDurableObject(p.stub, (_, s) => s.storage.getAlarm());
        expect(next).not.toBeNull();
        return next!;
      });
      const wait = Math.max(0, at - Date.now());
      await later(p, wait);
      return wait;
    };
    let longest = 0;
    await alarm();
    for (let i = 0; i < 3; i++) longest = Math.max(longest, await alarm());
    expect(server.rooms.has(room)).toBe(true);
    // Looks again every few minutes, not all the time.
    expect(longest).toBeGreaterThan(4 * 60_000);
    expect(longest).toBeLessThanOrEqual(5 * 60_000);
    await set(p, SET);
    await alarm();
    await p.until((s) => !s.closing.length);
    expect(server.rooms.has(room)).toBe(false);
  });

  it("also when they had hung up, and not for hanging up, a promotion or someone never in it", async () => {
    const p = await calling();
    const [ada, bo, cy, vic] = [await p.member("ada"), await p.member("bo"), await p.member("cy"), await p.member("vic", "viewer")];
    await p.enter(ada);
    const pass = await p.enter(bo);
    const watch = (await p.ask(vic, { op: "join", id: pass.id })).pass!;
    expect((await p.ask(bo, { op: "leave", id: pass.id })).status).toBe(204);
    await p.api(p.host, "DELETE", `/members/${cy.user}`);
    // By a reusable link: a single-use one would have them wait for Admit, out of the project until then.
    const { body: link } = await p.rooms("POST", "/invites", { role: "collaborator", reusable: true });
    expect((await call(vic, "POST", `/api/rooms/${p.room}/redeem`, { invite: link.secret })).body).toMatchObject({ role: "collaborator", admitted: true });
    expect((await calls(p)).call).toMatchObject({ gen: 1, state: "live" });
    expect((await p.ask(vic, { op: "join", id: pass.id })).pass).toMatchObject({ can: "speak", p: watch.p, gen: 1 });
    await p.api(p.host, "DELETE", `/members/${bo.user}`);
    await p.live(2);
    expect(await server.enter(pass)).toBeUndefined();
  });

  it("tries a failed deletion again, and stays changing until one is confirmed", async () => {
    const p = await calling();
    const [ada, bo] = [await p.member("ada"), await p.member("bo")];
    await p.enter(ada);
    const pass = await p.enter(bo);
    const { room } = (await calls(p)).call!;
    server.asked = [];
    server.fails.set("DeleteRoom", "refused");
    await p.api(p.host, "DELETE", `/members/${bo.user}`);
    // Its own alarm keeps trying.
    await vi.waitFor(() => expect(server.asked.length).toBeGreaterThan(2), { timeout: 8000 });
    expect(new Set(server.asked)).toEqual(new Set([`drop ${room}`]));
    expect((await calls(p)).call!.state).toBe("changing");
    server.fails.clear();
    await p.live(2);
    expect(await server.enter(pass)).toBeUndefined();
  });

  it("ends the call after 60 seconds of that, and goes on trying", async () => {
    const p = await calling();
    const [ada, bo] = [await p.member("ada"), await p.member("bo")];
    await p.enter(ada);
    await p.enter(bo);
    const ws = await socket(p.room, ada);
    await ws.until((m) => m.type === "call");
    server.fails.set("DeleteRoom", "refused");
    await p.api(p.host, "DELETE", `/members/${bo.user}`);
    await later(p, 55_000);
    expect((await calls(p)).call!.state).toBe("changing");
    await later(p, 6000);
    await ws.until((m) => m.ended?.why === "server_unreachable");
    expect(server.rooms.size).toBe(1);
    await later(p, 24 * 3_600_000 - 61_000);
    expect((await calls(p)).closing.length).toBeGreaterThan(0);
    server.fails.clear();
    await later(p, 5 * 60_000);
    expect(await calls(p)).toEqual({ call: null, closing: [] });
    expect(server.rooms.size).toBe(0);
  });

  it("never asks twice for one room: with no answer it uses another name", async () => {
    const p = await calling();
    const [ada, bo] = [await p.member("ada"), await p.member("bo")];
    await p.enter(ada);
    await p.enter(bo);
    server.asked = [];
    server.fails.set("CreateRoom", "lost");
    await p.api(p.host, "DELETE", `/members/${bo.user}`);
    await vi.waitFor(() => expect(server.asked.filter((x) => x.startsWith("make")).length).toBeGreaterThan(1), { timeout: 8000 });
    server.fails.clear();
    const { call: next } = await p.live(2);
    const made = server.asked.filter((x) => x.startsWith("make"));
    expect(new Set(made).size).toBe(made.length);
    expect([...server.rooms.keys()]).toEqual([next!.room]);
  });
});

it("a relay that restarts at any saved step finishes the change", async () => {
  type Inner = { kv: SyncKvStorage; server: unknown; room: unknown; role: Calls["role"]; alarm: Calls["alarm"] };
  let steps = 0;
  for (let at = 1; at < 20; at++) {
    const p = await calling();
    const [ada, bo] = [await p.member("ada"), await p.member("bo")];
    const first = await p.enter(ada), pass = await p.enter(bo);
    const died = await runInDurableObject(p.stub, async (room) => {
      const inner = room as unknown as { calls: Inner };
      const old = inner.calls;
      const kv = old.kv;
      let saves = 0;
      // The relay dies just after its `at`th save: nothing it does later happens, but what it already
      // asked of the call server does.
      const dead = () => { throw new Error("restarted"); };
      old.kv = { get: (k: string) => kv.get(k), delete: (k: string) => kv.delete(k), put: (k: string, v: unknown) => {
        if (saves >= at) dead();
        kv.put(k, v);
        if (++saves === at) dead();
      } } as SyncKvStorage;
      const work: Promise<unknown>[] = [];
      old.room = { ...(old.room as object), later: (w: Promise<unknown>) => void work.push(w.catch(() => {})) };
      try { old.role(bo.user, null); } catch { /* died at the first save */ }
      while (work.length) await work.shift();
      inner.calls = new Calls(kv, old.server as never, { tell() {}, later: (w) => void w, schedule: async () => {}, relayKeys: () => true }) as unknown as Inner;
      return saves >= at;
    });
    if (!died) break;
    steps++;
    // What woke it: the alarm.
    for (let i = 0; i < 6; i++) {
      await runInDurableObject(p.stub, async (room) => (room as unknown as { calls: Inner }).calls.alarm());
      if ((await calls(p)).call?.state === "live") break;
      await new Promise((r) => setTimeout(r, 600));
    }
    const { call: next, closing } = await calls(p);
    expect({ at, state: next?.state, gen: next?.gen, closing }).toEqual({ at, state: "live", gen: 2, closing: [] });
    expect([...server.rooms.keys()]).toEqual([next!.room]);
    for (const old of [first, pass]) expect(await server.enter(old)).toBeUndefined();
    server.rooms.clear();
  }
  expect(steps).toBeGreaterThanOrEqual(4);
}, 120_000);

it("a relay that restarts with a room asked for and no answer yet never asks for that name again", async () => {
  const p = await calling();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const first = await p.enter(ada), pass = await p.enter(bo);
  server.asked = [];
  let arrive = () => {};
  server.hold = { method: "CreateRoom", until: new Promise((r) => { arrive = r; }) };
  await p.api(p.host, "DELETE", `/members/${bo.user}`);
  const { call: waiting } = await p.until((s) => !s.closing.length && s.call?.state === "changing");
  const name = waiting!.room;
  type Inner = { calls: { kv: SyncKvStorage; server: never; room: never } };
  await vi.waitFor(async () => expect(await runInDurableObject(p.stub, (_, s) => s.storage.kv.get<{ asked: string }>("calls")!.asked)).toBe(name));
  await runInDurableObject(p.stub, (room) => {
    const inner = room as unknown as Inner;
    const { kv, server: to, room: around } = inner.calls;
    // What the old one hears from now on goes nowhere.
    inner.calls.kv = { get() {}, put() {}, delete() {} } as unknown as SyncKvStorage;
    inner.calls = new Calls(kv, to, around) as unknown as Inner["calls"];
  });
  server.hold = null;
  await later(p, 0);
  const { call: next } = await p.live(2);
  expect(next!.room).not.toBe(name);
  arrive();
  await vi.waitFor(() => expect(server.asked).toContain(`make ${name}`));
  // The late one makes a room nobody was ever given a pass to.
  expect(server.asked).toEqual([`drop ${(await server.claims(first.pass)).video.room}`, `drop ${name}`, `make ${next!.room}`, `make ${name}`]);
  for (const old of [first, pass]) expect(await server.enter(old)).toBeUndefined();
});

describe("who is in the call", () => {
  it("drops someone whose app is gone, brings back someone it missed, and ends a minute after the last", async () => {
    const p = await calling();
    const [ada, bo] = [await p.member("ada"), await p.member("bo")];
    const a = await p.enter(ada), b = await p.enter(bo);
    const { room } = (await calls(p)).call!;
    const here = async () => (await calls(p)).call?.people.map((x) => x.member);
    server.rooms.get(room)!.delete(b.p);
    await later(p, 61_000);
    expect(await here()).toEqual([ada.user]);
    server.rooms.get(room)!.add(b.p);
    await later(p, 61_000);
    expect(await here()).toEqual([ada.user, bo.user]);
    // From the app they have, so it doesn't take it that they joined from another one.
    expect((await calls(p)).call!.seats[bo.user]).toBe(`s_${bo.user}`);
    expect((await p.ask(bo, { op: "leave", id: a.id })).status).toBe(204);
    server.rooms.get(room)!.clear();
    await later(p, 61_000);
    expect(await here()).toEqual([]);
    await later(p, 61_000);
    expect(await calls(p)).toEqual({ call: null, closing: [] });
    expect(server.rooms.size).toBe(0);
  });

  it("waits for someone who has only just been given a pass, and for a server that doesn't say", async () => {
    const p = await calling();
    const ada = await p.member("ada");
    await p.enter(ada);
    await later(p, 50_000);
    const bo = await p.member("bo");
    await p.ask(bo, { op: "start" });
    await later(p, 11_000);
    expect((await calls(p)).call!.people.map((x) => x.member)).toEqual([ada.user, bo.user]);
    server.fails.set("ListParticipants", "refused");
    await later(p, 61_000);
    expect((await calls(p)).call!.people).toHaveLength(2);
  });

  it("doesn't end an empty call before asking who is there", async () => {
    const p = await calling();
    const { id } = await p.enter(p.host);
    expect((await p.ask(p.host, { op: "leave", id })).status).toBe(204);
    await later(p, 61_000);
    expect((await calls(p)).call).toMatchObject({ state: "live", people: [{ member: p.host.user }] });
  });

  it("isn't called live for long when the call server is gone", async () => {
    const p = await calling();
    const { id } = await p.enter(p.host);
    const ws = await socket(p.room, p.host);
    for (const method of ["ListParticipants", "ListRooms", "CreateRoom", "DeleteRoom"]) server.fails.set(method, "refused");
    for (let i = 0; i < 4; i++) await later(p, 61_000);
    expect((await calls(p)).call).toMatchObject({ state: "live", gen: 1 });
    await later(p, 61_000);
    expect(await p.ask(p.host, { op: "join", id })).toMatchObject({ status: 409, body: { error: "changing" } });
    await later(p, 61_000);
    expect((await calls(p)).call).toBeNull();
    await ws.until((m) => m.ended?.why === "server_unreachable");
  });

  it("isn't called live for long either while apps go on asking to join", async () => {
    const p = await calling();
    const { id } = await p.enter(p.host);
    server.fails.set("ListParticipants", "refused");
    for (let i = 0; i < 5; i++) {
      let go = () => {};
      server.hold = { method: "ListParticipants", until: new Promise((r) => { go = r; }) };
      const look = later(p, 61_000);
      await new Promise((r) => setTimeout(r, 50));
      expect((await p.ask(p.host, { op: "join", id })).status).toBe(200);
      go();
      await look;
    }
    await p.live(2);
    expect(logged.filter((x) => x.includes("moves to a new room"))).toHaveLength(1);
  });

  it("isn't said to be lost when it ended while the relay asked who is there", async () => {
    const p = await calling();
    const { id } = await p.enter(p.host);
    let go = () => {};
    server.hold = { method: "ListParticipants", until: new Promise((r) => { go = r; }) };
    const look = later(p, 61_000);
    await new Promise((r) => setTimeout(r, 50));
    expect((await p.ask(p.host, { op: "end", id })).status).toBe(204);
    await p.until((s) => !s.closing.length);
    go();
    await look;
    expect(server.rooms.size).toBe(0);
    expect(logged.filter((x) => x.includes("moves to a new room"))).toEqual([]);
  });

  it("goes on through failures with an answer between them", async () => {
    const p = await calling();
    await p.enter(p.host);
    for (let i = 0; i < 12; i++) {
      if (i % 4) server.fails.set("ListParticipants", "refused");
      else server.fails.clear();
      await later(p, 61_000);
    }
    expect((await calls(p)).call).toMatchObject({ state: "live", gen: 1 });
  });

  it("replaces a room the call server lost, so people can come back", async () => {
    const p = await calling();
    const pass = await p.enter(p.host);
    server.rooms.clear();
    await later(p, 61_000);
    await p.live(2);
    expect(await server.enter((await p.ask(p.host, { op: "join", id: pass.id })).pass!)).toBe("speak");
  });
});

describe("when calls are off", () => {
  it("without all three settings, or with an address that isn't wss", async () => {
    const p = await project();
    const ws = await socket(p.room, p.host);
    const start = async () => (await call(p.host, "POST", `/api/rooms/${p.room}/call`, { op: "start" }));
    for (const settings of [{}, { ...SET, LIVEKIT_URL: "" }, { ...SET, LIVEKIT_API_KEY: "" }, { ...SET, LIVEKIT_API_SECRET: "" }, { ...SET, LIVEKIT_URL: "ws://calls.test" }, { ...SET, LIVEKIT_URL: "calls.test" }]) {
      await set(p, settings);
      const got = await start();
      expect(got).toMatchObject({ status: 404, body: { error: "calls_off" } });
      expect(readCallRefusal(got.body)).toBeTruthy();
    }
    expect(frames(ws)).toEqual([]);
    for (const url of ["ws://127.0.0.1:7880", "ws://localhost:7880", "ws://[::1]:7880", "wss://x.livekit.cloud"]) expect(CallServer.from({ ...SET, LIVEKIT_URL: url })?.url).toBe(url);
    for (const url of ["ws://127.0.0.1.evil.test", "ws://10.0.0.4", "http://127.0.0.1"]) expect(CallServer.from({ ...SET, LIVEKIT_URL: url })).toBeNull();
  });

  it("when the server makes a room for whoever joins: nothing is offered or started, and the log says why", async () => {
    const p = await calling();
    server.autoCreate = true;
    const ws = await socket(p.room, p.host);
    await vi.waitFor(() => expect(logged.join("\n")).toContain("room.auto_create: false"));
    expect(await p.ask(p.host, { op: "start" })).toMatchObject({ status: 404, body: { error: "calls_off" } });
    expect(server.asked).toEqual([]);
    expect(frames(ws)).toEqual([]);
    // Put right: the next start works.
    server.autoCreate = false;
    expect((await p.ask(p.host, { op: "start" })).status).toBe(200);
    await ws.until((m) => m.call?.state === "live");
  });

  it("while the server doesn't answer, a start says so", async () => {
    const p = await calling();
    server.fails.set("validate", "refused");
    expect(await p.ask(p.host, { op: "start" })).toMatchObject({ status: 503, body: { error: "server_unreachable" } });
    expect((await calls(p)).call).toBeNull();
  });

  it("in a control room", async () => {
    const host = await person("host");
    joinTeam("org_t", host);
    const { body: { room } } = await call(host, "POST", "/api/rooms", { org: "org_t", kind: "control" });
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room)) as DurableObjectStub<Room>;
    await set({ stub } as Project, SET);
    const phone = await socket(room, host, undefined, false);
    await phone.until((m) => m.type === "hello");
    expect(await call(host, "POST", `/api/rooms/${room}/call`, { op: "start" })).toMatchObject({ status: 404, body: { error: "calls_off" } });
    expect(frames(phone)).toEqual([]);
    expect(await runInDurableObject(stub, (_, s) => s.storage.kv.get("calls"))).toBeUndefined();
  });
});

it("deleting the project ends its call, and its room on the call server goes however long that takes", async () => {
  const p = await calling();
  const pass = await p.enter(p.host);
  const ws = await socket(p.room, p.host);
  await ws.until((m) => m.type === "call");
  server.fails.set("DeleteRoom", "refused");
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
  await ws.until((m) => m.ended?.why === "ended");
  expect(await p.ask(p.host, { op: "join", id: pass.id })).toMatchObject({ status: 404 });
  expect(server.rooms.size).toBe(1);
  server.fails.clear();
  await later(p, 5 * 60_000);
  expect(server.rooms.size).toBe(0);
  expect(await runInDurableObject(p.stub, (_, s) => [...s.storage.kv.list()])).toEqual([]);
});

it.each(["ListParticipants", "validate"])("a deleted project keeps nothing when %s answers after it", async (method) => {
  const p = await calling();
  await p.enter(p.host);
  let go = () => {};
  if (method === "validate") {
    const real = vi.mocked(globalThis.fetch).getMockImplementation()!;
    const until = new Promise<void>((r) => { go = r; });
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (String(input instanceof Request ? input.url : input).includes("/rtc/validate")) await until;
      return real(input, init);
    });
    await runInDurableObject(p.stub, (room) => {
      const { calls } = room as unknown as { calls: { check(server: CallServer): Promise<unknown> } };
      void calls.check(CallServer.from(SET as never)!);
    });
  } else {
    server.hold = { method, until: new Promise((r) => { go = r; }) };
    await runInDurableObject(p.stub, (room) => {
      const { calls } = room as unknown as { calls: { now: { looked_at: number }; save(x: object): void; alarm(): Promise<void> } };
      calls.save({ looked_at: 0 });
      void calls.alarm();
    });
  }
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
  await vi.waitFor(() => expect(server.rooms.size).toBe(0));
  go();
  await new Promise((r) => setTimeout(r, 100));
  expect(await runInDurableObject(p.stub, (_, s) => [...s.storage.kv.list()])).toEqual([]);
});

it("a request answered by Clerk after its project is deleted is refused, not broken", async () => {
  const p = await calling();
  const ada = await p.member("ada");
  let go = () => {}, asked = false;
  const until = new Promise<void>((r) => { go = r; });
  const real = vi.mocked(globalThis.fetch).getMockImplementation()!;
  await runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ada.user));
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (String(input instanceof Request ? input.url : input).includes(ada.user)) { asked = true; await until; }
    return real(input, init);
  });
  const start = p.ask(ada, { op: "start" });
  await vi.waitFor(() => expect(asked).toBe(true));
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
  go();
  expect(await start).toMatchObject({ status: 403, body: { error: "not_member" } });
});

it("a call can't start while the project is being deleted, nor outlive it", async () => {
  const p = await calling();
  const ada = await p.member("ada");
  // On from before, so that a start needs no check.
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await runInDurableObject(p.stub, (room) => {
    const vars = (room as unknown as { env: Record<string, unknown> }).env;
    const real = vars.DIRECTORY as DurableObjectNamespace;
    vars.DIRECTORY = { idFromName: (n: string) => real.idFromName(n), get: (id: DurableObjectId) => new Proxy(real.get(id), {
      get: (to, k) => (k === "releaseRoom" ? async (r: string) => { await held; return (to as unknown as { releaseRoom(r: string): unknown }).releaseRoom(r); } : (...a: unknown[]) => (to as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string](...a)),
    }) };
    undo.push(() => { vars.DIRECTORY = real; });
  });
  const pass = await p.enter(ada);
  const deleting = call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`);
  await p.until((s) => !s.call);
  expect((await p.ask(ada, { op: "start" })).status).toBe(403);
  release();
  expect((await deleting).status).toBe(204);
  await vi.waitFor(() => expect(server.rooms.size).toBe(0));
  expect(await server.enter(pass)).toBeUndefined();
});

it("with the creator's account deleted and this room not closed, no one gets a pass", async () => {
  const p = await calling();
  const ada = await p.member("ada");
  const { id } = await p.enter(p.host);
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user));
  await runInDurableObject(directory, (_, s) => s.storage.put("account_deleted", true));
  expect(await runInDurableObject(p.stub, (room) => (room as unknown as { meta(k: string): unknown }).meta("shares_closed"))).toBeUndefined();
  for (const body of [{ op: "join", id }, { op: "start" }]) expect(await p.ask(ada, body)).toMatchObject({ status: 403, body: { error: "not_member" } });
  await p.until((s) => !s.call && !s.closing.length);
  expect(server.rooms.size).toBe(0);
});

it("the creator deleting their account ends it, and no one starts another", async () => {
  const p = await calling();
  const ada = await p.member("ada");
  const pass = await p.enter(ada);
  await runInDurableObject(p.stub, (room: Room) => room.closeItemShares(p.host.user));
  await p.until((s) => !s.call && !s.closing.length);
  expect(await server.enter(pass)).toBeUndefined();
  expect(await p.ask(ada, { op: "start" })).toMatchObject({ status: 403, body: { error: "not_member" } });
});

/** The key frames people's apps sent, whoever they were for and whether or not the relay took them. */
type Given = { from: string; to: string; id: string; gen: number; bytes: string };
/** Stand-ins for people's Mac apps in one project: each runs the app's own `CallSeat` over this relay,
 *  with the key written plainly in the frame where the app seals it. */
function apps(p: Awaited<ReturnType<typeof calling>>) {
  const given: Given[] = [];
  /** Every key anyone was ready to send with, by generation. */
  const used = new Map<number, Set<string>>();
  const running = new Set<() => void>();
  const app = async (who: Someone, link: Partial<CallLink> = {}) => {
    let ws: Awaited<ReturnType<typeof socket>> | null = null;
    const got: Given[] = [];
    const heard: Heard = { me: who.user, frame: null, key: null, at: -Infinity };
    let current = false;
    const seat = new CallSeat({
      async ask(ask) {
        const { status, pass, body } = await p.ask(who, ask);
        if (pass) await server.enter(pass);
        if (status >= 500 || status === 401) throw new Error(String(status));
        return pass ?? readCallRefusal(body) ?? null;
      },
      async give(key) {
        const frame: Given = { from: who.user, ...key };
        given.push(frame);
        keys.add(key.bytes);
        ws!.send({ type: "dm", to: key.to, body: `dl-1.${JSON.stringify({ kind: "callkey", ...frame })}` });
      },
      ...link,
    }, undefined, () => Date.now());
    const beat = () => {
      if (current) heard.at = Date.now();
      seat.hear({ ...heard });
      const { use } = seat;
      if (use) used.set(use.pass.gen, (used.get(use.pass.gen) ?? new Set()).add(use.key));
    };
    const timer = setInterval(beat, 10);
    const connect = async () => {
      ws = await socket(p.room, who, undefined, false);
      ws.ws.addEventListener("message", (e) => {
        const m = JSON.parse(e.data as string);
        if (m.type === "call") { current = true; heard.frame = readCallFrame(m)!; }
        if (m.type === "dm" && m.body.startsWith("dl-")) {
          const key = JSON.parse(m.body.slice(m.body.indexOf(".") + 1));
          expect(key.from).toBe(m.from);
          got.push(key);
          heard.key = readCallKey(key)!;
        }
        beat();
      });
      void ws.closed.then(() => { current = false; });
      await ws.until((m) => m.type === "call");
      ws.got.filter((m) => m.type === "call").slice(-1).forEach((m) => { current = true; heard.frame = readCallFrame(m)!; });
    };
    const drop = () => { current = false; ws?.ws.close(); ws = null; };
    /** The app is gone, with everything it held. */
    const quit = () => { clearInterval(timer); running.delete(quit); drop(); };
    running.add(quit);
    await connect();
    return { who, seat, got, connect, drop, quit, send: (m: Msg) => ws!.send(m) };
  };
  type App = Awaited<ReturnType<typeof app>>;
  const soon = (is: () => unknown) => vi.waitFor(() => { if (!is()) throw new Error("not yet"); }, { timeout: 5000, interval: 10 });
  /** Waits until all of them may send in generation `gen`, with one key. */
  const talking = async (gen: number, ...all: App[]) => {
    await soon(() => all.every((a) => a.seat.use?.pass.gen === gen));
    const key = new Set(all.map((a) => a.seat.use!.key));
    expect(key.size).toBe(1);
    return [...key][0];
  };
  const start = async (first: App, ...rest: App[]) => {
    expect(await first.seat.start()).toBeNull();
    for (const a of rest) {
      await soon(() => a.seat.stage === "join");
      a.seat.join();
      await soon(() => a.seat.use);
    }
    return talking(1, first, ...rest);
  };
  const done = () => {
    for (const quit of [...running]) quit();
    for (const [gen, k] of used) expect(k.size, `keys in generation ${gen}`).toBe(1);
  };
  return { app, given, used, soon, talking, start, done };
}

describe("the key of a call in a project shared from a Mac", () => {
  /** Three people's apps, in the project whose host isn't connected at all. */
  async function three(links: Partial<CallLink>[] = []) {
    const p = await calling({ moved: false });
    const a = apps(p);
    undo.push(a.done);
    const people = [await p.member("ann"), await p.member("bo"), await p.member("cy")];
    const [ann, bo, cy] = await Promise.all(people.map((who, i) => a.app(who, links[i])));
    return { p, ...a, ann, bo, cy };
  }

  it("reaches everyone in it, and after a removal a new one reaches everyone but them, with the host offline", async () => {
    const { p, ann, bo, cy, start, talking, given } = await three();
    const first = await start(ann, bo, cy);
    await p.rooms("DELETE", `/members/${bo.who.user}`);
    const second = await talking(2, ann, cy);
    expect(second).not.toBe(first);
    // Whichever of them came in first is the keeper now.
    const [{ from, to }, ...more] = given.filter((k) => k.gen === 2);
    expect([[from, to].sort(), more]).toEqual([[ann.who.user, cy.who.user].sort(), []]);
    expect(bo.got.map((k) => [k.gen, k.bytes])).toEqual([[1, first]]);
    await later(p, LOST_MS);
    expect(bo.seat.use).toBeNull();
    // The relay passed the keys on and kept none, for them or anyone.
    const kept = await runInDurableObject(p.stub, (_, s) => s.storage.sql.exec<{ frame: string }>("SELECT frame FROM frames").toArray().map((r) => r.frame).join("\n"));
    for (const key of [first, second]) expect(kept).not.toContain(key);
    expect(kept).not.toContain("dl-");
  });

  it("is a new one for someone who lost the relay: they stop within 15 seconds and send again only with it", async () => {
    const { p, ann, bo, cy, start, talking } = await three();
    const first = await start(ann, bo, cy);
    cy.drop();
    await p.rooms("DELETE", `/members/${bo.who.user}`);
    const second = await talking(2, ann);
    // Not told, so still sending with the old key, into a room that is gone.
    expect(cy.seat.use?.key).toBe(first);
    await later(p, LOST_MS);
    expect([cy.seat.use, cy.seat.stage]).toEqual([null, "joining"]);
    let sent = false;
    const watch = setInterval(() => { if (cy.seat.use && cy.seat.use.key !== second) sent = true; }, 1);
    await cy.connect();
    expect(await talking(2, ann, cy)).toBe(second);
    clearInterval(watch);
    expect(sent).toBe(false);
  });

  it("is one key or a new generation's when the keeper quits before, during or after handing it out", async () => {
    // Before: nobody else has it.
    {
      const { p, ann, bo, start, talking, soon, done } = await three([{ give: () => Promise.reject(new Error("quit first")) }]);
      await start(ann);
      bo.seat.join();
      await soon(() => bo.seat.stage === "joining");
      await p.until((s) => s.call?.people.length === 2);
      ann.seat.leave();
      ann.quit();
      await talking(2, bo);
      done();
    }
    // During: Bo has it and Cy doesn't yet, so Bo hands it on.
    {
      const { p, ann, bo, cy, given, start, talking, done } = await three([{}, {}, {}]);
      const first = await start(ann, bo);
      ann.quit();
      cy.seat.join();
      await p.until((s) => s.call?.people.length === 3);
      expect(cy.seat.use).toBeNull();
      await p.ask(ann.who, { op: "leave", id: (await calls(p)).call!.id, seat: ann.seat.seat });
      expect(await talking(1, bo, cy)).toBe(first);
      expect(given.at(-1)).toMatchObject({ from: bo.who.user, to: cy.who.user, gen: 1 });
      done();
    }
    // After: nothing changes for the others.
    {
      const { ann, bo, cy, start, talking, soon, p } = await three();
      const first = await start(ann, bo, cy);
      ann.seat.leave();
      ann.quit();
      await p.until((s) => s.call?.keeper === bo.who.user);
      await soon(() => bo.seat.use && cy.seat.use);
      expect(await talking(1, bo, cy)).toBe(first);
    }
  });

  it("isn't held by an app that restarts while the call changes: it shows Join and sends nothing", async () => {
    const { p, app, ann, bo, cy, start, talking, soon, given } = await three();
    await start(ann, bo, cy);
    let release = () => {};
    server.hold = { method: "DeleteRoom", until: new Promise((r) => { release = r; }) };
    await p.rooms("DELETE", `/members/${bo.who.user}`);
    await soon(() => ann.seat.stage === "joining");
    cy.quit();
    const again = await app(cy.who);
    await soon(() => again.seat.stage === "join");
    server.hold = null;
    release();
    await talking(2, ann);
    await later(p, AGAIN_MS);
    expect([again.seat.stage, again.seat.use]).toEqual(["join", null]);
    expect(given.filter((k) => k.gen === 2)).toEqual([]);
    again.seat.join();
    await talking(2, ann, again);
  });

  it("is taken from the keeper alone", async () => {
    const { p, ann, bo, cy, start, soon } = await three([{ give: () => Promise.reject(new Error("never arrives")) }]);
    await start(ann);
    cy.seat.join();
    await p.until((s) => s.call?.people.length === 2);
    const { id, gen } = (await calls(p)).call!;
    const bytes = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
    bo.send({ type: "dm", to: cy.who.user, body: `dl-1.${JSON.stringify({ kind: "callkey", from: bo.who.user, to: cy.who.user, id, gen, bytes })}` });
    await soon(() => cy.got.length === 1);
    expect([cy.seat.use, cy.seat.stage]).toEqual([null, "joining"]);
  });

  it("goes again to someone it didn't reach, and one app that can't take it leaves the others alone", async () => {
    let tries = 0;
    const { p, ann, bo, cy, start, talking, soon } = await three([{ give: () => (tries++, Promise.reject(new Error("lost"))) }]);
    await start(ann);
    bo.seat.join();
    await soon(() => tries === 1);
    await later(p, AGAIN_MS);
    await soon(() => tries === 2);
    // Only the keeper has it and another speaker waits: the relay asks someone else for a new one.
    await later(p, KEY_MISSING_MS);
    await soon(() => bo.seat.use?.pass.gen === 2);
    const second = await talking(2, ann, bo);
    cy.seat.join();
    expect(await talking(2, ann, bo, cy)).toBe(second);
  });

  it("goes to the Mac someone joins from next, and the one they were on leaves, while others hold it", async () => {
    // Whether or not the relay had named them its keeper.
    for (const keeper of [true, false]) {
      const { app, ann, bo, cy, start, talking, soon, done } = await three();
      const [other, moving] = keeper ? [bo, ann] : [ann, bo];
      const key = await start(ann, bo, cy);
      const next = await app(moving.who);
      await soon(() => next.seat.stage === "join");
      next.seat.join();
      expect(await talking(1, other, cy, next)).toBe(key);
      await soon(() => moving.seat.over === "elsewhere");
      expect(moving.seat.use).toBeNull();
      done();
    }
  });

  // Whether or not the Mac that was away had the key, and even once they have left on the other.
  it.each([[true, false], [false, false], [true, true]])("isn't taken back by a Mac that was away while its person joined from another (had the key: %s, hung up there: %s)", async (had, hungUp) => {
    {
      const { app, ann, bo, start, talking, soon, done, p } = await three();
      // On from the start, so a key sent to this person reaches it too.
      const next = await app(bo.who);
      const key = await start(ann);
      bo.seat.join();
      if (had) await soon(() => bo.seat.use);
      else await p.until((s) => s.call?.people.length === 2);
      bo.drop();
      await soon(() => next.seat.stage === "join");
      next.seat.join();
      expect(await talking(1, ann, next)).toBe(key);
      await p.until((s) => s.call!.people.every((x) => x.key));
      if (hungUp) {
        next.seat.leave();
        await p.until((s) => s.call!.people.length === 1);
      }
      await bo.connect();
      await later(p, AGAIN_MS);
      await soon(() => bo.seat.over === "elsewhere");
      expect([bo.seat.use, next.seat.stage, next.seat.over]).toEqual([null, hungUp ? "join" : "on", null]);
      expect((await calls(p)).call).toMatchObject({ gen: 1, seats: { [bo.who.user]: next.seat.seat }, people: { length: hungUp ? 1 : 2 } });
      done();
    }
  });

  it("isn't joined by a Mac that was told to wait, and was away while its person joined from another and hung up", async () => {
    const { p, app, ann, bo, start, talking, soon } = await three();
    await start(ann);
    let release = () => {};
    server.hold = { method: "DeleteRoom", until: new Promise((r) => { release = r; }) };
    await p.ask(ann.who, { op: "leave", id: (await calls(p)).call!.id, seat: ann.seat.seat });
    await p.until((s) => s.call?.state === "changing");
    // Its own word on that hasn't come, so it asks, and is told to wait.
    await soon(() => bo.seat.stage === "join");
    bo.seat.join();
    await p.until((s) => s.call?.seats[bo.who.user] === bo.seat.seat);
    bo.drop();
    server.hold = null;
    release();
    await talking(2, ann);
    const next = await app(bo.who);
    await soon(() => next.seat.stage === "join");
    next.seat.join();
    await talking(2, ann, next);
    next.seat.leave();
    await p.until((s) => s.call!.people.length === 1);
    await bo.connect();
    await later(p, AGAIN_MS);
    await soon(() => bo.seat.over === "elsewhere");
    expect((await calls(p)).call!.people.map((x) => x.member)).toEqual([ann.who.user]);
  });

  it("isn't made any sooner by people asking for it while the call server fails", async () => {
    const p = await calling({ moved: false });
    const ann = await p.member("ann");
    const { id } = await p.enter(ann);
    server.fails.set("DeleteRoom", "refused");
    await p.ask(ann, { op: "leave", id });
    const saved = () => runInDurableObject(p.stub, (room) => (room as unknown as { calls: { now: { tries: number; retry_at: number } } }).calls.now);
    await vi.waitFor(async () => expect((await saved()).retry_at).toBeGreaterThan(Date.now()));
    const before = await saved(), asked = server.asked.length;
    for (const seat of ["s_1", "s_1", "s_2", "s_2"]) expect((await p.ask(ann, { op: "join", id, seat })).body).toMatchObject({ error: "changing" });
    expect(await saved()).toMatchObject({ tries: before.tries, retry_at: before.retry_at });
    expect(server.asked.length).toBe(asked);
  });

  it("is said to be held, or missing, and the call left, only by the app its person joined from last", async () => {
    const p = await calling({ moved: false });
    const [ann, bo] = [await p.member("ann"), await p.member("bo")];
    const { id, gen } = await p.enter(ann);
    await p.ask(ann, { op: "key_held", id, gen });
    await p.enter(bo);
    const there = async () => (await calls(p)).call!.people.map((x) => [x.member, x.key]);
    for (const op of ["key_held", "key_missing", "leave"]) {
      await later(p, KEY_MISSING_MS);
      expect((await p.ask(bo, { op, id, gen, seat: "s_old" })).status).toBe(204);
      expect(await there()).toEqual([[ann.user, true], [bo.user, false]]);
    }
    await p.ask(bo, { op: "key_held", id, gen });
    expect(await there()).toEqual([[ann.user, true], [bo.user, true]]);
    await p.ask(bo, { op: "leave", id });
    expect(await there()).toEqual([[ann.user, true]]);
  });

  it("settles on one of a person's two Macs when the call takes long to replace", async () => {
    const { app, ann, start, soon, p } = await three();
    await start(ann);
    const other = await app(ann.who);
    await soon(() => other.seat.stage === "join");
    let release = () => {};
    server.hold = { method: "DeleteRoom", until: new Promise((r) => { release = r; }) };
    other.seat.join();
    await soon(() => ann.seat.stage === "joining");
    await new Promise((r) => setTimeout(r, 700));
    server.hold = null;
    release();
    await soon(() => other.seat.use && ann.seat.over === "elsewhere");
    expect((await calls(p)).call!.gen).toBe(2);
  });

  it("settles on one of a person's two Macs, without replacing the call over and over", async () => {
    const { p, app, ann, start, soon } = await three();
    await start(ann);
    const other = await app(ann.who);
    await soon(() => other.seat.stage === "join");
    other.seat.join();
    await soon(() => other.seat.use);
    await soon(() => ann.seat.over === "elsewhere");
    const { gen } = (await calls(p)).call!;
    // Two when the second Mac's ask came in first, which it nearly always does.
    expect(gen).toBeLessThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 800));
    expect((await calls(p)).call!.gen).toBe(gen);
    expect([ann.seat.use, ann.seat.stage, other.seat.stage]).toEqual([null, "join", "on"]);
  });
});
