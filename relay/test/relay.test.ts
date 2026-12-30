import { SELF, env, runInDurableObject } from "cloudflare:test";
import { SignJWT, generateKeyPair, importPKCS8, importSPKI, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import keyAsk from "../../test-fixtures/key-ask.json";
import worker, { type Env } from "../src/index";
import { ALERT, EXPIRY_S, JWT_MIN_MS, JWT_TTL_MS, providerToken, pushAll } from "../src/push";
import { ROOM_QUOTA, ROOM_QUOTA_MESSAGE } from "../src/quota";
import {
  AUTH_TIMEOUT_MS, BACKLOG_MAX, BACKLOG_MS, CLEANUP_SLACK_MS, DEVICES_MAX, HELD_MAX, INVITE_KEEP_MS, JOIN_REQUESTS_MAX, LINK_LASTS_MS, MEMBER_TTL_MS, Room, YJS_BACKLOG_MAX, DM_BACKLOG_MAX, BOARDS_BACKLOG_MAX,
  deliverable,
} from "../src/room";
import { CHAIN_MEMBER_MAX, CHAIN_ROOM_MAX, MEMBERS_ROWS_MAX, MEMBER_ROWS_MAX, ROOM_ROWS_MAX, ROWS_PER_WRITE } from "../src/roomKeys";

const BASE = "https://relay.test";
type Msg = Record<string, any>;

// A mocked Clerk Backend API: org id -> user id -> membership.
interface Seat { role: string; first: string; last: string; email: string; photo?: string; banned?: boolean; locked?: boolean }
/** A person's picture fields, as Clerk gives them: without a photo of theirs there is still the address of one it drew. */
const picture = (s: Seat) => ({ has_image: !!s.photo, image_url: s.photo ?? "https://img.clerk.com/drawn" });
const clerk = {
  down: false,
  garbled: false,
  calls: 0,
  enrollments: 0,
  /** While set, every lookup waits on it, so a test can act while a request is mid-await. */
  gate: null as Promise<void> | null,
  /** When set, only this user's lookups wait on `gate`; others (another room's alarm) pass. */
  gateFor: null as string | null,
  /** Called with each lookup's user id as it reaches Clerk. */
  onLookup: null as ((user: string) => void) | null,
  orgs: new Map<string, Map<string, Seat>>(),
  /** Org id -> the org's name in Clerk. */
  names: new Map<string, string>(),
  /** Org id -> who it was made for (public_metadata.yoke_owner) and its creation order. */
  made: new Map<string, { owner?: string; at: number }>(),
  deleted: [] as string[],
  /** When set, making an org answers this status. */
  refuseCreate: 0,
  /** When set, every other list of a person's orgs comes back in reverse. */
  flip: false,
  flips: 0,
};
// A mocked APNs: every request it got, and what it answers per device token (default 200).
const apns = {
  sent: [] as { url: URL; headers: Headers; body: Msg }[],
  answer: new Map<string, { status: number; reason?: string }>(),
};
// A mocked Resend: what was sent, and the status it answers with.
const resend = { sent: [] as { auth: string | null; body: Msg }[], status: 200 };
const realFetch = globalThis.fetch;
beforeEach(() => {
  resend.sent = [];
  resend.status = 200;
  clerk.down = clerk.garbled = false;
  clerk.gate = clerk.gateFor = clerk.onLookup = null;
  clerk.enrollments = 0;
  clerk.refuseCreate = 0;
  clerk.flip = false;
  clerk.deleted = [];
  apns.sent = [];
  apns.answer.clear();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://api.push.apple.com" || url.origin === "https://api.sandbox.push.apple.com") {
      apns.sent.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      const a = apns.answer.get(url.pathname.split("/").pop()!) ?? { status: 200 };
      return new Response(a.reason ? JSON.stringify({ reason: a.reason }) : null, { status: a.status });
    }
    if (url.origin === "https://api.resend.com") {
      resend.sent.push({ auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: "em_1" }), { status: resend.status });
    }
    if (url.origin !== "https://api.clerk.test") return realFetch(input, init);
    clerk.calls++;
    const looking = url.searchParams.get("user_id") ?? url.pathname.match(/^\/v1\/users\/(user_\w+)$/)?.[1] ?? "";
    clerk.onLookup?.(looking);
    if (clerk.gate && (!clerk.gateFor || clerk.gateFor === looking)) await clerk.gate;
    if (clerk.down) throw new TypeError("network down");
    if (clerk.garbled) return new Response("<html>bad gateway</html>", { status: 200 });
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== "Bearer sk_test_not_a_real_key") return new Response("{}", { status: 401 });
    if (init?.method === "POST" && url.pathname === "/v1/organizations") {
      if (clerk.refuseCreate) return Response.json({}, { status: clerk.refuseCreate });
      const { name, created_by, public_metadata } = JSON.parse(String(init.body));
      const made = newOrg();
      clerk.names.set(made, name);
      clerk.made.set(made, { owner: public_metadata?.yoke_owner, at: n });
      const owner = [...clerk.orgs.values()].map(rows => rows.get(created_by)).find(Boolean);
      clerk.orgs.get(made)!.set(created_by, { ...(owner ?? { first: "New", last: "Person", email: "new@example.com" }), role: "org:admin" });
      return Response.json({ id: made, name });
    }
    const gone = url.pathname.match(/^\/v1\/organizations\/(org_\w+)$/);
    if (init?.method === "DELETE" && gone) { clerk.deleted.push(gone[1]); clerk.orgs.delete(gone[1]); return Response.json({ deleted: true }); }
    if (init?.method === "POST") { clerk.enrollments++; return Response.json({}, { status: 500 }); }
    const ownPath = url.pathname.match(/^\/v1\/users\/(user_\w+)\/organization_memberships$/);
    if (ownPath) {
      const data = [...clerk.orgs.entries()].filter(([, rows]) => rows.has(ownPath[1]))
        .map(([id, rows]) => ({ role: rows.get(ownPath[1])!.role, organization: {
          id, name: clerk.names.get(id) ?? "", created_at: clerk.made.get(id)?.at ?? 0,
          public_metadata: clerk.made.get(id)?.owner ? { yoke_owner: clerk.made.get(id)!.owner } : {},
        } }));
      if (clerk.flip && clerk.flips++ % 2) data.reverse();
      return Response.json({ data, total_count: data.length });
    }
    const userPath = url.pathname.match(/^\/v1\/users\/(user_\w+)$/);
    if (userPath) {
      const person = [...clerk.orgs.values()].map(rows => rows.get(userPath[1])).find(Boolean);
      return person ? Response.json({ id: userPath[1], first_name: person.first, last_name: person.last, ...picture(person), banned: person.banned ?? false, locked: person.locked ?? false, primary_email_address_id: "email_test", email_addresses: [{ id: "email_test", email_address: person.email }] }) : Response.json({}, { status: 404 });
    }
    const m = url.pathname.match(/^\/v1\/organizations\/(org_\w+)\/memberships$/);
    const org = m && clerk.orgs.get(m[1]);
    if (!org) return new Response("{}", { status: 404 });
    const user = url.searchParams.get("user_id")!;
    const seat = org.get(user);
    const data = seat
      ? [{ role: seat.role, organization: { id: m![1], name: clerk.names.get(m![1]) }, public_user_data: { user_id: user, first_name: seat.first, last_name: seat.last, identifier: seat.email, ...picture(seat) } }]
      : [];
    return Response.json({ data, total_count: data.length });
  });
});
afterEach(() => vi.restoreAllMocks());

let n = 0;
const newOrg = () => {
  const org = `org_t${++n}`;
  clerk.orgs.set(org, new Map());
  return org;
};
function seat(org: string, first = "Ada", role = "org:member"): string {
  const user = `user_${first.toLowerCase()}${++n}`;
  clerk.orgs.get(org)!.set(user, { role, first, last: "Lovelace", email: `${first.toLowerCase()}@example.com` });
  return user;
}

const signingKey = importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
async function token(
  user: string,
  {
    exp = "1h",
    iss = env.CLERK_ISSUER,
    client = env.CLERK_AUDIENCE,
    azp,
    aud,
    typ = "at+jwt",
    key,
  }: { exp?: string | number; iss?: string; client?: string | null; azp?: string; aud?: string | string[]; typ?: string; key?: CryptoKey } = {},
): Promise<string> {
  // Shaped like Clerk's: the OAuth app in client_id, and aud only when the client asked for a resource.
  const jwt = new SignJWT({ ...(client === null ? {} : { client_id: client }), ...(azp === undefined ? {} : { azp }) })
    .setProtectedHeader({ alg: "RS256", typ })
    .setSubject(user)
    .setIssuer(iss);
  if (aud !== undefined) jwt.setAudience(aud);
  return jwt
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key ?? (await signingKey));
}

describe("a refused token", () => {
  it("logs which check failed and the claim names it had, never the token or a value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cases: [string, Promise<string>][] = [
      ["no client_id or azp", token("user_a", { client: null })],
      ["azp isn't this app", token("user_a", { client: null, azp: "someone_else" })],
      ["client_id isn't this app", token("user_a", { client: "someone_else" })],
      ["aud doesn't name this app", token("user_a", { aud: "https://elsewhere.test" })],
      ['"iss"', token("user_a", { iss: "https://other-issuer.test" })],
      ['"typ"', token("user_a", { typ: "JWT" })],
      ["expired", token("user_a", { exp: Math.floor(Date.now() / 1000) - 60 })],
      ["bad signature", generateKeyPair("RS256").then(({ privateKey }) => token("user_a", { key: privateKey }))],
      ['its claims: unreadable', Promise.resolve("not-a-jwt")],
      [
        "(+1 others)",
        // A forged token whose claim name tries to write its own log line.
        Promise.resolve(`e30.${btoa(JSON.stringify({ sub: "x", "\nrelay: accepted": 1 })).replace(/=+$/, "")}.x`),
      ],
    ];
    for (const [i, [why, t]] of cases.entries()) {
      warn.mockClear();
      const jwt = await t;
      // Its own address: room creation is rate-limited per address, and the other tests share one.
      expect((await call("/api/rooms", { token: jwt, body: { org: "org_x" }, from: `203.0.113.${i + 1}` })).status).toBe(401);
      const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).not.toContain("\n");
      expect(logged, why).toContain(why);
      expect(logged).not.toContain("Clerk's keys");
      if (jwt !== "not-a-jwt") expect(logged).toContain("sub");
      expect(logged).not.toContain(jwt.split(".")[1] ?? jwt);
      expect(logged).not.toContain("user_a");
      expect(logged).not.toContain("someone_else");
    }
  });
});

async function call(
  path: string,
  { method = "POST", token, body, from }: { method?: string; token?: string; body?: unknown; from?: string } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (from) headers["cf-connecting-ip"] = from;
  if (token) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

let ip = 0;
async function createRoom(org = newOrg(), host = seat(org, "Hal", "org:admin")) {
  const hostToken = await token(host);
  // A fresh client address per room keeps the real per-IP rate limit out of the way.
  const res = await SELF.fetch(`${BASE}/api/rooms`, {
    method: "POST",
    headers: { "cf-connecting-ip": `198.51.100.${++ip % 250}`, authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({ org }),
  });
  expect(res.status).toBe(201);
  const { room } = (await res.json()) as Msg;
  return { room, org, host, hostToken };
}
type Room_ = Awaited<ReturnType<typeof createRoom>>;

async function invite(r: Room_, access?: string): Promise<string> {
  const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: access ? { role: access } : undefined });
  expect(res.status).toBe(201);
  return ((await res.json()) as Msg).secret;
}

async function redeem(room: string, secret: string, tok: string, extra: Msg = {}) {
  return call(`/api/rooms/${room}/redeem`, { token: tok, body: { invite: secret, ...extra } });
}

async function guest(r: Room_, { admit = true, name = "Ada", role = "org:member", access = undefined as string | undefined } = {}) {
  const member = seat(r.org, name, role);
  const tok = await token(member);
  const res = await redeem(r.room, await invite(r, access), tok);
  expect(res.status).toBe(201);
  if (admit) expect((await call(`/api/rooms/${r.room}/members/${member}/admit`, { token: r.hostToken })).status).toBe(204);
  return { member, token: tok };
}

const stub = (room: string) => env.ROOMS.get(env.ROOMS.idFromName(room));

interface Client {
  ws: WebSocket;
  next(ms?: number): Promise<Msg>;
  quiet(ms?: number): Promise<void>;
  closed: Promise<number>;
  send(m: Msg): void;
}

async function connect(room: string): Promise<Client> {
  const res = await SELF.fetch(`${BASE}/api/rooms/${room}/ws`, { headers: { upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const inbox: Msg[] = [];
  let wake: (() => void) | undefined;
  ws.addEventListener("message", (e) => {
    inbox.push(JSON.parse(e.data as string));
    wake?.();
  });
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  const next = async (ms = 2000) => {
    const end = Date.now() + ms;
    while (!inbox.length) {
      if (Date.now() > end) throw new Error("no message");
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, 25);
      });
    }
    return inbox.shift()!;
  };
  const quiet = async (ms = 150) => {
    await new Promise((r) => setTimeout(r, ms));
    expect(inbox).toEqual([]);
  };
  return { ws, next, quiet, closed, send: (m) => ws.send(JSON.stringify(m)) };
}

async function authed(room: string, token: string, since?: number): Promise<Client & { hello: Msg }> {
  const c = await connect(room);
  c.send({ type: "auth", token, since });
  const hello = await c.next();
  expect(hello.type).toBe("hello");
  return { ...c, hello };
}

/** Waits until the room has stored every frame up to `seq`: a sleep can end before a loaded runner has handled them. */
async function stored(room: string, seq: number) {
  const end = Date.now() + 5000;
  for (;;) {
    const at = await runInDurableObject(stub(room), (_: Room, state) =>
      state.storage.sql.exec<{ s: number | null }>("SELECT max(seq) AS s FROM frames").one().s,
    );
    if (at !== null && at >= seq) return;
    if (Date.now() > end) throw new Error(`room stored up to seq ${at}, not ${seq}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Makes cached memberships in the room (all, or one user's) older than their TTL. */
async function ageCache(room: string, user?: string) {
  await runInDurableObject(stub(room), (_: Room, state) => {
    state.storage.sql.exec("UPDATE people SET checked = ? WHERE ?2 IS NULL OR id = ?2", Date.now() - MEMBER_TTL_MS - 1, user ?? null);
  });
}

/** Holds Clerk lookups (all, or one user's) until the returned function is called. */
function holdClerk(user?: string): () => void {
  let release!: () => void;
  clerk.gate = new Promise((r) => (release = r));
  clerk.gateFor = user ?? null;
  return () => {
    clerk.gate = clerk.gateFor = null;
    release();
  };
}

/** Resolves when a lookup for `user` reaches Clerk: that user's, not whichever lookup comes first. */
function lookupOf(user: string): Promise<void> {
  return new Promise((resolve) => {
    clerk.onLookup = (u) => {
      if (u !== user) return;
      clerk.onLookup = null;
      resolve();
    };
  });
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
}

describe("health", () => {
  it("names the service and its room protocol, without sign-in", async () => {
    const res = await SELF.fetch(`${BASE}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service: "yoke-relay", protocol: 2, commit: null });
    expect((await SELF.fetch(`${BASE}/api/health`, { method: "POST" })).status).toBe(405);
  });
});

describe("rooms", () => {
  it("any member of the org can create a room, and becomes its host; only POST creates", async () => {
    const org = newOrg();
    const r = await createRoom(org, seat(org, "Mo", "org:member"));
    expect(r.room).toMatch(/^[0-9a-f]{32}$/);
    const c = await authed(r.room, r.hostToken);
    expect(c.hello).toMatchObject({ member: r.host, role: "host", admitted: true, host: r.host });
    expect((await call("/api/rooms", { method: "PUT" })).status).toBe(405);
  });

  it("refuses to create a room without a valid token, an org id, or membership of that org", async () => {
    const org = newOrg();
    const outsider = await token(seat(newOrg()));
    const post = (tok: string | undefined, body: unknown) => call("/api/rooms", { token: tok, body });
    expect((await post(undefined, { org })).status).toBe(401);
    expect((await post(outsider, { org: "not-an-org" })).status).toBe(400);
    expect(await (await post(outsider, { org })).json()).toEqual({ error: "not_member" });
    clerk.down = true;
    expect((await post(await token(seat(org)), { org })).status).toBe(503);
  });

  it("rate-limits room creation", async () => {
    const counts = new Map<string, number>();
    const org = newOrg();
    const tok = await token(seat(org));
    const limited: Env = { ...(env as unknown as Env), ROOMS_RL: { limit: async ({ key }) => {
      const count = (counts.get(key) ?? 0) + 1; counts.set(key, count); return { success: count <= 1 };
    } } };
    const req = () => new Request(`${BASE}/api/rooms`, { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ org }) });
    expect((await worker.fetch(req(), limited)).status).toBe(201);
    expect((await worker.fetch(req(), limited)).status).toBe(429);
  });

  it("an unknown room is 404", async () => {
    expect((await call(`/api/rooms/${"0".repeat(32)}/invites`, { token: "x" })).status).toBe(404);
    expect((await call(`/api/rooms/not-a-room/invites`)).status).toBe(404);
  });

  it("a request for a room that doesn't exist creates no storage", async () => {
    const id = "f".repeat(32);
    expect((await call(`/api/rooms/${id}/redeem`, { body: { invite: "x" } })).status).toBe(404);
    const tables = await runInDurableObject(stub(id), (_: Room, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master").toArray(),
    );
    expect(tables).toEqual([]);
  });

  it("stores invites hashed and no access tokens", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    const g = await guest(r);
    const dump = await runInDurableObject(stub(r.room), (_: Room, state) =>
      JSON.stringify(["meta", "invites", "members", "people"].map((t) => state.storage.sql.exec(`SELECT * FROM ${t}`).toArray())),
    );
    for (const s of [r.hostToken, secret, g.token]) expect(dump).not.toContain(s);
  });
});

describe("Clerk tokens", () => {
  it("refuses a bad signature, an expired token, the wrong iss, client or aud, and a typ other than at+jwt", async () => {
    const org = newOrg();
    const user = seat(org);
    const { privateKey: wrongKey } = await generateKeyPair("RS256");
    const bad = {
      signature: await token(user, { key: wrongKey }),
      expired: await token(user, { exp: Math.floor(Date.now() / 1000) - 60 }),
      iss: await token(user, { iss: "https://evil.example" }),
      client: await token(user, { client: "someone-else" }),
      noClient: await token(user, { client: null }),
      clientAsAudOnly: await token(user, { client: null, aud: env.CLERK_AUDIENCE }),
      azpOther: await token(user, { client: null, azp: "someone-else" }),
      clientRightAzpOther: await token(user, { azp: "someone-else" }),
      clientOtherAzpRight: await token(user, { client: "someone-else", azp: env.CLERK_AUDIENCE }),
      aud: await token(user, { aud: "someone-else" }),
      audIssuerOtherClient: await token(user, { client: "someone-else", aud: env.CLERK_ISSUER }),
      audIssuerOtherAzp: await token(user, { client: null, azp: "someone-else", aud: env.CLERK_ISSUER }),
      audIssuerLookalike: await token(user, { aud: `${env.CLERK_ISSUER}.evil.example` }),
      typ: await token(user, { typ: "JWT" }),
    };
    for (const [why, tok] of Object.entries(bad)) {
      const from = `203.0.113.${++ip % 250}`;
      expect([why, (await call("/api/rooms", { token: tok, body: { org }, from })).status]).toEqual([why, 401]);
    }
    const r = await createRoom(org);
    for (const tok of Object.values(bad).map((t) => t.replace(user, r.host))) {
      const c = await connect(r.room);
      c.send({ type: "auth", token: tok });
      expect(await c.closed).toBe(4001);
    }
    expect((await call("/api/rooms", { token: await token(user), body: { org } })).status).toBe(201);
  });

  it("accepts an aud that is Clerk's own issuer, for our app only, and logs which aud matched", async () => {
    const org = newOrg();
    const user = seat(org);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const cases: [string | string[] | undefined, string | null][] = [
      [env.CLERK_ISSUER, "the issuer"],
      [`${env.CLERK_ISSUER}/`, "the issuer"],
      [[env.CLERK_ISSUER, "https://other.example"], "the issuer"],
      [env.CLERK_AUDIENCE, "this app"],
      [undefined, null],
    ];
    for (const [aud, matched] of cases) {
      info.mockClear();
      const tok = await token(user, { client: null, azp: env.CLERK_AUDIENCE, aud });
      expect((await call("/api/rooms", { token: tok, body: { org }, from: `203.0.113.${++ip % 250}` })).status).toBe(201);
      const logged = info.mock.calls.map((c) => c.join(" ")).join("\n");
      if (matched) expect(logged).toContain(`aud matched ${matched}`);
      else expect(logged).not.toContain("aud matched");
    }
  });

  it("accepts our client named in client_id, in azp, or both, with or without an aud naming it", async () => {
    const org = newOrg();
    const user = seat(org);
    const app = env.CLERK_AUDIENCE;
    for (const tok of [
      await token(user),
      await token(user, { aud: app }),
      await token(user, { client: null, azp: app }),
      await token(user, { client: null, azp: app, aud: app }),
      await token(user, { azp: app }),
    ]) {
      expect((await call("/api/rooms", { token: tok, body: { org }, from: `203.0.113.${++ip % 250}` })).status).toBe(201);
    }
  });
});

describe("own org", () => {
  const own = async (tok?: string, method = "POST") => call("/api/orgs/own", { method, token: tok, from: `198.18.1.${++ip % 250}` });

  it("makes a person on no team the admin of a new one, then hands back that same one", async () => {
    const user = "user_noteam" + ++n;
    const first = await own(await token(user));
    expect(first.status).toBe(200);
    const { org, name } = await first.json<{ org: string; name: string }>();
    expect(org).toMatch(/^org_\w+$/);
    expect(name).toBe("Yoke project");
    expect(clerk.orgs.get(org)!.get(user)!.role).toBe("org:admin");
    expect(await (await own(await token(user))).json()).toEqual({ org, name });
    // Its new org lets it open a project room straight away.
    expect((await call("/api/rooms", { token: await token(user), body: { org, guest_scope: "project" }, from: `198.18.1.${++ip % 250}` })).status).toBe(201);
  });

  it("never picks a team the person runs for others, only the one made for them", async () => {
    const company = newOrg();
    clerk.names.set(company, "Hooli");
    const user = seat(company, "Admin", "org:admin");
    const made = await (await own(await token(user))).json<{ org: string; name: string }>();
    expect(made.org).not.toBe(company);
    expect(made.name).toBe("Yoke project");
    // The sign-in page's unmarked first team counts as theirs.
    const first = newOrg();
    clerk.names.set(first, "Yoke project");
    const other = seat(first, "First", "org:admin");
    expect(await (await own(await token(other))).json()).toEqual({ org: first, name: "Yoke project" });
    // A member, not admin, of someone else's team gets their own.
    const guestOn = newOrg();
    clerk.names.set(guestOn, "Yoke project");
    const guest = seat(guestOn, "Guest");
    expect((await (await own(await token(guest))).json<{ org: string }>()).org).not.toBe(guestOn);
  });

  it("two requests at once end on one team and take back the extra", async () => {
    const user = "user_twice" + ++n;
    const release = holdClerk();
    const both = [own(await token(user)), own(await token(user))];
    await new Promise((r) => setTimeout(r, 50));
    release();
    const orgs = await Promise.all(both.map(async (r) => (await (await r).json<{ org: string }>()).org));
    expect(orgs[0]).toBe(orgs[1]);
    const left = [...clerk.orgs.entries()].filter(([, rows]) => rows.has(user)).map(([id]) => id);
    expect(left).toEqual([orgs[0]]);
  });

  it("says when Clerk won't make a team, apart from an outage", async () => {
    clerk.refuseCreate = 403;
    const res = await own(await token("user_refused" + ++n));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "org_refused" });
    // Clerk's rate limit, or the relay's own key refused, is an outage to try again after.
    for (const status of [429, 401]) {
      clerk.refuseCreate = status;
      expect((await own(await token("user_busy" + ++n))).status).toBe(503);
    }
  });

  it("two requests at once agree on one team even when Clerk gives both the same creation time", async () => {
    const user = "user_tied" + ++n;
    const set = clerk.made.set.bind(clerk.made);
    vi.spyOn(clerk.made, "set").mockImplementation((id, v) => set(id, { ...v, at: 7 }));
    clerk.flip = true;
    const release = holdClerk();
    const both = [own(await token(user)), own(await token(user))];
    await new Promise((r) => setTimeout(r, 50));
    release();
    const orgs = await Promise.all(both.map(async (r) => (await (await r).json<{ org: string }>()).org));
    expect(orgs[0]).toBe(orgs[1]);
    expect(clerk.orgs.has(orgs[0])).toBe(true);
    expect(clerk.deleted).not.toContain(orgs[0]);
  });

  it("breaks a creation-time tie by plain code-point order, as the sign-in page does", async () => {
    const cases: [string[], string][] = [[["org_2aB", "org_2Ab"], "org_2Ab"], [["org_b", "org_aa"], "org_aa"]];
    for (const [ids, first] of cases) {
      const user = "user_order" + ++n;
      for (const id of ids) {
        clerk.orgs.set(id, new Map([[user, { role: "org:admin", first: "Ada", last: "Lovelace", email: "ada@example.com" }]]));
        clerk.names.set(id, "Yoke project");
        clerk.made.set(id, { owner: undefined, at: 7 });
      }
      expect((await (await own(await token(user))).json<{ org: string }>()).org).toBe(first);
      for (const id of ids) {
        clerk.orgs.delete(id);
        clerk.names.delete(id);
        clerk.made.delete(id);
      }
    }
  });

  it("refuses without a sign-in, other methods, and says so when Clerk is down", async () => {
    expect((await own()).status).toBe(401);
    expect((await own(await token("user_x"), "GET")).status).toBe(405);
    clerk.down = true;
    const down = await own(await token("user_x"));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "identity_unavailable" });
  });
});

describe("org names", () => {
  const ask = (org: string, tok?: string, method = "GET") =>
    call(`/api/orgs/${org}`, { method, token: tok, from: `198.18.0.${++ip % 250}` });

  it("tells a member their org's name, which Clerk's token leaves out with one org", async () => {
    const org = newOrg();
    clerk.names.set(org, "  Hooli hackathon ");
    const res = await ask(org, await token(seat(org)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ org, name: "Hooli hackathon" });
  });

  it("answers null when Clerk gives the org no name", async () => {
    const org = newOrg();
    expect(await (await ask(org, await token(seat(org)))).json()).toEqual({ org, name: null });
  });

  it("limits lookups per person, not per address", async () => {
    const org = newOrg();
    const busy = seat(org);
    const other = seat(org);
    const used = new Set<string>();
    // The real binding's wall-clock windows can reset between requests; exercise
    // our key selection and refusal handling independently of its budget timing.
    const limit = vi.fn(async ({ key }: { key: string }) => {
      const success = !used.has(key);
      used.add(key);
      return { success };
    });
    const limited: Env = { ...(env as unknown as Env), ROOMS_RL: { limit } };
    const lookup = async (tok: string, address: string) => worker.fetch(new Request(`${BASE}/api/orgs/${org}`, {
      headers: { authorization: `Bearer ${tok}`, "cf-connecting-ip": address },
    }), limited);
    const tok = await token(busy);
    expect((await lookup(tok, "198.18.0.1")).status).toBe(200);
    const refused = await lookup(tok, "198.18.0.2");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect((await lookup(await token(other), "198.18.0.2")).status).toBe(200);
    expect(limit.mock.calls.map(([options]) => options.key)).toEqual([`org:${busy}`, `org:${busy}`, `org:${other}`]);
  });

  it("tells no one else: not signed in, not a member, a bad id, or Clerk down", async () => {
    const org = newOrg();
    clerk.names.set(org, "Secret org");
    const outsider = seat(newOrg());
    expect((await ask(org)).status).toBe(401);
    expect((await ask(org, await token(outsider))).status).toBe(403);
    expect((await ask("org_nope!", await token(outsider))).status).toBe(404);
    expect((await ask(org, await token(seat(org)), "POST")).status).toBe(405);
    clerk.down = true;
    expect((await ask(org, await token(seat(org)))).status).toBe(503);
  });
});

describe("invites", () => {
  it("redeems once, as the signed-in member, with name and email from Clerk", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    const ada = seat(r.org, "Ada");
    const first = await redeem(r.room, secret, await token(ada), { name: "[host] Mallory" });
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ member: ada, name: "Ada Lovelace", email: "ada@example.com", role: "collaborator", admitted: false, membership: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect((await redeem(r.room, secret, await token(seat(r.org, "Eve")))).status).toBe(403);
  });

  it("refuses an unsigned redeemer without consuming the invite", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    expect((await redeem(r.room, secret, "")).status).toBe(401);
    expect((await redeem(r.room, secret, await token(seat(r.org)))).status).toBe(201);
  });

  it("an expired invite fails", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      state.storage.sql.exec("UPDATE invites SET expires = ?", Date.now() - 1);
    });
    expect((await redeem(r.room, secret, await token(seat(r.org)))).status).toBe(410);
  });

  it("expires in 7 days and can be revoked", async () => {
    const r = await createRoom();
    const res = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken })).json()) as Msg;
    expect(res.expires - Date.now()).toBeGreaterThan(7 * 86400_000 - 60_000);
    expect(res.expires - Date.now()).toBeLessThanOrEqual(7 * 86400_000);
    expect((await call(`/api/rooms/${r.room}/invites/${res.id}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await redeem(r.room, res.secret, await token(seat(r.org)))).status).toBe(403);
  });

  it("carries the role it was made with to the member it admits; Collaborator by default", async () => {
    const r = await createRoom();
    const made = async (body?: Msg) => (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body })).json()) as Msg;
    const plain = await made();
    const viewer = await made({ role: "viewer" });
    const owner = await made({ role: "owner" });
    const lead = await made({ role: "lead" });
    expect([plain.role, viewer.role, owner.role, lead.role]).toEqual(["collaborator", "viewer", "owner", "lead"]);
    const [ada, bob, cy, dee] = [seat(r.org, "Ada"), seat(r.org, "Bob"), seat(r.org, "Cy"), seat(r.org, "Dee")];
    expect((await redeem(r.room, plain.secret, await token(ada))).status).toBe(201);
    expect((await redeem(r.room, viewer.secret, await token(bob))).status).toBe(201);
    // A redeemer can't pick their own role.
    expect((await redeem(r.room, owner.secret, await token(cy), { role: "viewer" })).status).toBe(201);
    expect((await redeem(r.room, lead.secret, await token(dee), { role: "owner" })).status).toBe(201);
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(Object.fromEntries(members.map((m: Msg) => [m.id, m.role]))).toEqual({ [ada]: "collaborator", [bob]: "viewer", [cy]: "owner", [dee]: "lead" });
  });

  it("a member who redeems a second invite takes its role, and the host is told which invite they came through", async () => {
    const r = await createRoom();
    const host = await authed(r.room, r.hostToken);
    const ada = seat(r.org, "Ada");
    const tok = await token(ada);
    const mint = async (role: string) =>
      ((await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role } })).json()) as Msg).secret;
    expect((await redeem(r.room, await mint("viewer"), tok)).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: ada, role: "viewer" });
    expect((await redeem(r.room, await mint("owner"), tok)).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: ada, role: "owner" });
    // The same role through another invite: nothing about Ada's access moves, but the host's
    // invite history names which invite she came through, so it is told which.
    const third = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role: "owner" } })).json()) as Msg;
    expect((await redeem(r.room, third.secret, tok)).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: ada, role: "owner", invite: third.id });
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.map((m: Msg) => [m.id, m.role])).toEqual([[ada, "owner"]]);
  });

  it("a reusable link adds everyone who opens it at once, with its role, until the host revokes it", async () => {
    const r = await createRoom();
    const host = await authed(r.room, r.hostToken);
    const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role: "viewer", reusable: true } });
    expect(res.status).toBe(201);
    const link = (await res.json()) as Msg;
    expect(link).toMatchObject({ role: "viewer", reusable: true, expires: null });
    const [ada, bob] = [seat(r.org, "Ada"), seat(r.org, "Bob")];
    expect(await (await redeem(r.room, link.secret, await token(ada))).json()).toMatchObject({ member: ada, role: "viewer", admitted: true });
    expect(await host.next()).toMatchObject({ type: "member", member: ada, role: "viewer", admitted: true });
    expect((await redeem(r.room, link.secret, await token(bob))).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: bob, role: "viewer", admitted: true });
    // Opening it again changes nothing, so the host hears nothing.
    expect((await redeem(r.room, link.secret, await token(ada))).status).toBe(201);
    await host.quiet();
    // Admitted Ada opens another link at the same role: the host hears which, and isn't told to
    // admit her again.
    const second = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role: "viewer", reusable: true } })).json()) as Msg;
    expect((await redeem(r.room, second.secret, await token(ada))).status).toBe(201);
    const told = await host.next();
    expect(told).toMatchObject({ type: "member", member: ada, role: "viewer", invite: second.id });
    expect(told.admitted).toBeUndefined();
    // Back through the first link, so the counts below are as before.
    expect((await redeem(r.room, link.secret, await token(ada))).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: ada, invite: link.id });
    expect((await call(`/api/rooms/${r.room}/invites/${second.id}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.map((m: Msg) => [m.id, m.role, m.admitted])).toEqual([[ada, "viewer", true], [bob, "viewer", true]]);
    const listed = async () => ((await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg).invites;
    expect(await listed()).toEqual([{ id: link.id, role: "viewer", created: link.created, reusable: true, expires: null, used: false, joined: 2 }]);
    expect((await call(`/api/rooms/${r.room}/invites/${link.id}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await redeem(r.room, link.secret, await token(seat(r.org, "Cy")))).status).toBe(403);
    expect(await listed()).toEqual([]);
  });

  it("a raise through a reusable link stays admitted; through a single-use invite it waits for Admit", async () => {
    const r = await createRoom();
    const make = async (role: string, reusable: boolean) =>
      ((await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role, reusable } })).json()) as Msg).secret;
    const ada = seat(r.org, "Ada");
    const tok = await token(ada);
    expect(await (await redeem(r.room, await make("viewer", true), tok)).json()).toMatchObject({ role: "viewer", admitted: true });
    expect(await (await redeem(r.room, await make("owner", true), tok)).json()).toMatchObject({ role: "owner", admitted: true });
    expect(await (await redeem(r.room, await make("viewer", false), tok)).json()).toMatchObject({ role: "viewer", admitted: true });
    expect(await (await redeem(r.room, await make("collaborator", false), tok)).json()).toMatchObject({ role: "collaborator", admitted: false });
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.map((m: Msg) => [m.role, m.admitted])).toEqual([["collaborator", false]]);
    // Team lead sits between Collaborator and Owner: up from Collaborator waits, down to it doesn't.
    const bo = await token(seat(r.org, "Bo"));
    expect(await (await redeem(r.room, await make("collaborator", true), bo)).json()).toMatchObject({ role: "collaborator", admitted: true });
    expect(await (await redeem(r.room, await make("lead", false), bo)).json()).toMatchObject({ role: "lead", admitted: false });
    const cy = await token(seat(r.org, "Cy"));
    expect(await (await redeem(r.room, await make("owner", true), cy)).json()).toMatchObject({ role: "owner", admitted: true });
    expect(await (await redeem(r.room, await make("lead", false), cy)).json()).toMatchObject({ role: "lead", admitted: true });
  });

  it("someone the host removed comes back through a reusable link they hold, marked returning until the host's app admits them", async () => {
    const r = await createRoom();
    const host = await authed(r.room, r.hostToken);
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    const ada = seat(r.org, "Ada");
    const tok = await token(ada);
    const list = async () => ((await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg).members as Msg[];
    expect((await redeem(r.room, link.secret, tok)).status).toBe(201);
    expect((await list()).find((m) => m.id === ada)).toMatchObject({ admitted: true, returning: false });
    expect((await call(`/api/rooms/${r.room}/members/${ada}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    // The link they hold lets them back in at once, as it does anyone who opens it.
    const again = await redeem(r.room, link.secret, tok);
    expect(again.status).toBe(201);
    expect(await again.json()).toMatchObject({ member: ada, admitted: true });
    // Ada's join, then Ada back: the host is told she's back, and that the link let her in.
    const told = [await host.next(), await host.next()];
    expect(told[0]).toMatchObject({ type: "member", member: ada, admitted: true });
    expect(told[0]).not.toHaveProperty("returning");
    expect(told[1]).toMatchObject({ type: "member", member: ada, admitted: true, returning: true, invite: link.id });
    // Marked until the host's app takes her in, so a host that missed the frame still hears.
    expect((await list()).find((m) => m.id === ada)).toMatchObject({ admitted: true, returning: true });
    const c = await authed(r.room, tok);
    expect(c.hello).toMatchObject({ admitted: true });
    c.ws.close();
    // Opening the link again before the host's app takes her in (another Mac, a retry) keeps her in.
    expect(await (await redeem(r.room, link.secret, tok)).json()).toMatchObject({ admitted: true });
    expect((await list()).find((m) => m.id === ada)).toMatchObject({ admitted: true, returning: true });
    const again2 = await authed(r.room, tok);
    expect(again2.hello).toMatchObject({ admitted: true });
    again2.ws.close();
    expect((await call(`/api/rooms/${r.room}/members/${ada}/admit`, { method: "POST", token: r.hostToken })).status).toBe(204);
    expect((await list()).find((m) => m.id === ada)).toMatchObject({ admitted: true, returning: false });
  });

  it("someone the host removed waits for Admit on a single-use invite, and a revoked link doesn't let them back", async () => {
    const r = await createRoom();
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    const ada = seat(r.org, "Ada");
    const tok = await token(ada);
    const list = async () => ((await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg).members as Msg[];
    expect((await redeem(r.room, link.secret, tok)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/members/${ada}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    // An invite meant for one person still waits for the host, marked as returning.
    const back = await redeem(r.room, await invite(r), tok);
    expect(back.status).toBe(201);
    expect(await back.json()).toMatchObject({ admitted: false });
    expect((await list()).find((m) => m.id === ada)).toMatchObject({ admitted: false, returning: true });
    expect((await call(`/api/rooms/${r.room}/members/${ada}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    // The host keeps them out by revoking the link.
    expect((await call(`/api/rooms/${r.room}/invites/${link.id}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    const refused = await redeem(r.room, link.secret, tok);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "invite_used_or_unknown" });
    expect((await list()).find((m) => m.id === ada)).toBeUndefined();
  });

  it("someone who leaves while waiting, just before the host's Remove lands, is still removed", async () => {
    const r = await createRoom();
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    const ada = seat(r.org, "Ada");
    const tok = await token(ada);
    expect(await (await redeem(r.room, await invite(r), tok)).json()).toMatchObject({ admitted: false });
    expect((await call(`/api/rooms/${r.room}/leave`, { token: tok })).status).toBe(204);
    // Their row went with the leave; the Remove still counts, and the answer says it was recorded,
    // which a relay from before this fix never said.
    const remove = await call(`/api/rooms/${r.room}/members/${ada}`, { method: "DELETE", token: r.hostToken });
    expect([remove.status, await remove.json()]).toEqual([404, { error: "no_member", removed: true }]);
    // The room's socket doesn't let them in on their old sign-in.
    const c = await connect(r.room);
    c.send({ type: "auth", token: tok });
    expect(await c.closed).toBe(4003);
    // A new invite lets them wait for Admit, marked as returning.
    expect(await (await redeem(r.room, await invite(r), tok)).json()).toMatchObject({ admitted: false });
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.find((m: Msg) => m.id === ada)).toMatchObject({ admitted: false, returning: true });
    // The reusable link lets them in, still marked, so the host's app hears they're back.
    expect(await (await redeem(r.room, link.secret, tok)).json()).toMatchObject({ admitted: true });
    const after = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(after.members.find((m: Msg) => m.id === ada)).toMatchObject({ admitted: true, returning: true });
  });

  it("someone removed who leaves while waiting to come back is still removed", async () => {
    const r = await createRoom();
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    const ada = seat(r.org, "Ada");
    const tok = await token(ada);
    expect((await redeem(r.room, link.secret, tok)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/members/${ada}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await redeem(r.room, await invite(r), tok)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/leave`, { token: tok })).status).toBe(204);
    // A new invite lets them wait, marked as returning.
    expect((await redeem(r.room, await invite(r), tok)).status).toBe(201);
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.find((m: Msg) => m.id === ada)).toMatchObject({ admitted: false, returning: true });
  });

  it("lists single-use invites beside reusable links, with what each has let in", async () => {
    const r = await createRoom();
    const mint = async (body: Msg) => (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body })).json()) as Msg;
    const once = await mint({ role: "owner" });
    const link = await mint({ reusable: true });
    expect(once).toMatchObject({ reusable: false, role: "owner" });
    expect(once.expires).toBe(once.created + 7 * 86400_000);
    const ada = seat(r.org, "Ada");
    expect(await (await redeem(r.room, once.secret, await token(ada))).json()).toMatchObject({ role: "owner", admitted: false });
    const { invites, people } = (await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(invites).toEqual([
      { id: once.id, role: "owner", created: once.created, reusable: false, expires: once.expires, used: true, joined: 1 },
      { id: link.id, role: "collaborator", created: link.created, reusable: true, expires: null, used: false, joined: 0 },
    ]);
    expect(people).toEqual([{ id: ada, invite: once.id }]);
  });

  it("names who joined through a revoked link, by id only", async () => {
    const r = await createRoom();
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    const ada = seat(r.org, "Ada");
    expect((await redeem(r.room, link.secret, await token(ada))).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/invites/${link.id}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    const listed = (await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(listed).toEqual({ invites: [], people: [{ id: ada, invite: link.id }] });
  });

  it("a guest waiting for Admit is let in at once by opening a reusable link", async () => {
    const r = await createRoom();
    const g = await guest(r, { admit: false });
    const host = await authed(r.room, r.hostToken);
    expect(await host.next()).toMatchObject({ type: "member", member: g.member });
    const gc = await authed(r.room, g.token);
    expect(gc.hello.admitted).toBe(false);
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    expect((await redeem(r.room, link.secret, g.token)).status).toBe(201);
    expect(await gc.next()).toMatchObject({ type: "hello", admitted: true, access: "collaborator" });
    expect(await host.next()).toMatchObject({ type: "member", member: g.member, role: "collaborator", admitted: true });
  });

  it("a reusable link is never swept, even long after it ran out, so the host can renew it", async () => {
    const r = await createRoom();
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      // Older than any single-use invite is kept: only `reusable` keeps it.
      state.storage.sql.exec("UPDATE invites SET expires = ?", Date.now() - INVITE_KEEP_MS - 1000);
      await relay.alarm();
      expect(state.storage.sql.exec("SELECT id FROM invites").toArray()).toHaveLength(1);
      expect(await state.storage.getAlarm()).toBeNull();
    });
    const ada = await token(seat(r.org, "Ada"));
    expect((await redeem(r.room, link.secret, ada)).status).toBe(410);
    // Still listed, as run out, so the host has its id to renew it.
    const { invites } = (await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatchObject({ id: link.id, reusable: true });
    expect(invites[0].expires).toBeLessThan(Date.now());
    const renewed = await call(`/api/rooms/${r.room}/invites/${link.id}`, { method: "PATCH", token: r.hostToken, body: { lasts: null } });
    expect(await renewed.json()).toEqual({ id: link.id, expires: null });
    expect((await redeem(r.room, link.secret, ada)).status).toBe(201);
  });

  it("a reusable link lasts as long as the host chose, then is refused as expired", async () => {
    const r = await createRoom();
    const before = Date.now();
    const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role: "viewer", reusable: true, lasts: 60_000 } });
    expect(res.status).toBe(201);
    const link = (await res.json()) as Msg;
    expect(link.expires).toBeGreaterThanOrEqual(before + 60_000);
    expect(link.expires).toBeLessThanOrEqual(Date.now() + 60_000);
    const listed = async () => ((await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg).invites;
    expect((await listed())[0]).toMatchObject({ id: link.id, reusable: true, expires: link.expires });
    expect((await redeem(r.room, link.secret, await token(seat(r.org, "Ada")))).status).toBe(201);
    await runInDurableObject(stub(r.room), async (_relay: Room, state) => {
      state.storage.sql.exec("UPDATE invites SET expires = ?", Date.now() - 1);
    });
    const late = await redeem(r.room, link.secret, await token(seat(r.org, "Bob")));
    expect(late.status).toBe(410);
    expect(await late.json()).toEqual({ error: "invite_expired" });
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members).toHaveLength(1);
  });

  it("the host changes how long a reusable link lasts, from now, and only a reusable one", async () => {
    const r = await createRoom();
    const make = async (body: Msg) => (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body })).json()) as Msg;
    const link = await make({ reusable: true });
    expect(link.expires).toBeNull();
    const patch = (id: string, body: unknown, t = r.hostToken) => call(`/api/rooms/${r.room}/invites/${id}`, { method: "PATCH", token: t, body });
    const before = Date.now();
    const day = (await (await patch(link.id, { lasts: 86_400_000 })).json()) as Msg;
    expect(day.expires).toBeGreaterThanOrEqual(before + 86_400_000);
    expect(day.expires).toBeLessThanOrEqual(Date.now() + 86_400_000);
    const listed = async () => ((await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg).invites;
    expect((await listed())[0].expires).toBe(day.expires);
    expect(await (await patch(link.id, { lasts: null })).json()).toEqual({ id: link.id, expires: null });
    expect((await listed())[0].expires).toBeNull();
    for (const lasts of [undefined, 5, "day", -60_000, 2 * 365 * 86_400_000]) {
      const res = await patch(link.id, lasts === undefined ? {} : { lasts });
      expect(res.status, String(lasts)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_lasts" });
    }
    const once = await make({ role: "viewer" });
    expect((await patch(once.id, { lasts: 60_000 })).status).toBe(409);
    expect((await patch("0123456789abcdef", { lasts: 60_000 })).status).toBe(404);
    // The host's alone.
    const ada = seat(r.org, "Ada");
    expect((await redeem(r.room, link.secret, await token(ada))).status).toBe(201);
    expect((await patch(link.id, { lasts: 60_000 }, await token(ada))).status).toBe(403);
    expect((await listed())[0].expires).toBeNull();
  });

  it("every offered length, and until revoked, reads back as chosen when made and when changed", async () => {
    const r = await createRoom();
    const listed = async (id: string) => ((await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg).invites.find((i: Msg) => i.id === id);
    const near = (got: number | null, lasts: number | null, from: number) => lasts === null ? got === null : got !== null && got >= from + lasts && got <= Date.now() + lasts;
    for (const lasts of [...LINK_LASTS_MS, null]) {
      let from = Date.now();
      const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true, lasts } })).json()) as Msg;
      expect([lasts, near(link.expires, lasts, from), near((await listed(link.id)).expires, lasts, from)]).toEqual([lasts, true, true]);
      for (const next of [...LINK_LASTS_MS, null]) {
        from = Date.now();
        const changed = (await (await call(`/api/rooms/${r.room}/invites/${link.id}`, { method: "PATCH", token: r.hostToken, body: { lasts: next } })).json()) as Msg;
        expect([lasts, next, near(changed.expires, next, from), near((await listed(link.id)).expires, next, from)]).toEqual([lasts, next, true, true]);
      }
    }
  });

  it("refuses a length on a single-use invite, or one that isn't offered", async () => {
    const r = await createRoom();
    for (const body of [{ lasts: 60_000 }, { reusable: true, lasts: 1234 }, { reusable: true, lasts: "week" }]) {
      const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_lasts" });
    }
  });

  it("makes a reusable link that stops at the exact time asked for, and none once that has passed", async () => {
    const r = await createRoom();
    const make = (body: Msg, t = r.hostToken) => call(`/api/rooms/${r.room}/invites`, { token: t, body });
    const listed = async () => ((await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg).invites as Msg[];
    const year = 365 * 86_400_000;
    const old = (await (await make({ role: "viewer", reusable: true, lasts: year })).json()) as Msg;
    // Made again twice, each from the last one's end: it doesn't move.
    let end = old.expires as number;
    for (const guest of ["Ada", "Bob"]) {
      const res = await make({ role: "viewer", reusable: true, until: end });
      expect(res.status).toBe(201);
      const link = (await res.json()) as Msg;
      expect(link).toMatchObject({ role: "viewer", reusable: true, expires: old.expires });
      expect((await listed()).find((l) => l.id === link.id)?.expires).toBe(old.expires);
      expect((await redeem(r.room, link.secret, await token(seat(r.org, guest)))).status).toBe(201);
      end = link.expires;
    }
    const count = (await listed()).length;
    const past = await make({ reusable: true, until: Date.now() - 1 });
    expect(past.status).toBe(409);
    expect(await past.json()).toEqual({ error: "ended" });
    const soon = Date.now() + 60_000;
    for (const body of [
      { until: soon }, { reusable: false, until: soon }, { reusable: true, until: soon, lasts: 60_000 }, { reusable: true, until: soon, lasts: null },
      { reusable: true, until: null }, { reusable: true, until: String(soon) }, { reusable: true, until: soon + 0.5 }, { reusable: true, until: -1 },
      { reusable: true, until: Date.now() + year + 60_000 },
    ]) {
      const res = await make(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_until" });
    }
    expect(await listed()).toHaveLength(count);
  });

  it("refuses a reusable that isn't true or false", async () => {
    const r = await createRoom();
    for (const reusable of ["yes", 1, null]) {
      const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable } });
      expect(res.status, String(reusable)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_reusable" });
    }
  });

  it("refuses a role that isn't Owner, Collaborator or Viewer", async () => {
    const r = await createRoom();
    for (const role of ["host", "admin", "", 1, null]) {
      const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { role } });
      expect(res.status, String(role)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_role" });
    }
  });
});

describe("host-only routes", () => {
  it("only the room's creator may invite, admit, revoke or list; not a guest, not an org admin", async () => {
    const r = await createRoom();
    const g = await guest(r, { admit: false });
    const admin = await token(seat(r.org, "Ann", "org:admin"));
    const routes: [string, string][] = [
      ["POST", "/invites"],
      ["GET", "/invites"],
      ["POST", `/members/${g.member}/admit`],
      ["DELETE", `/members/${g.member}`],
      ["GET", "/members"],
    ];
    for (const [method, path] of routes) {
      expect((await call(`/api/rooms/${r.room}${path}`, { method, token: g.token })).status).toBe(403);
      expect((await call(`/api/rooms/${r.room}${path}`, { method, token: admin })).status).toBe(403);
      expect((await call(`/api/rooms/${r.room}${path}`, { method })).status).toBe(401);
      expect((await call(`/api/rooms/${r.room}${path}`, { method, token: "forged" })).status).toBe(401);
    }
    const members = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.members).toMatchObject([{ id: g.member, name: "Ada Lovelace", email: "ada@example.com", admitted: false }]);
  });

  it("the host of one room is an ordinary member of another", async () => {
    const a = await createRoom();
    const b = await createRoom(a.org);
    expect((await call(`/api/rooms/${b.room}/invites`, { token: a.hostToken })).status).toBe(403);
  });
});

describe("room item shares", () => {
  const id = "a".repeat(32);
  const sealed = "A".repeat(40);
  const refreshed = "B".repeat(40);
  const path = (r: Room_, share = id) => `/api/rooms/${r.room}/shares/${share}`;
  const publish = (r: Room_, visibility: "anyone" | "members") =>
    call(path(r), { token: r.hostToken, body: { visibility, level: "floor", sealed } });

  it("publishes only the selected sealed item and removes it immediately without reusing its id", async () => {
    const r = await createRoom();
    expect((await publish(r, "anyone")).status).toBe(201);
    const other = "b".repeat(32);
    expect((await call(path(r, other), { token: r.hostToken, body: { visibility: "anyone", level: "floor", sealed: refreshed } })).status).toBe(201);
    const shared = await call(path(r), { method: "GET" });
    expect(shared.status).toBe(200);
    expect(shared.headers.get("cache-control")).toBe("no-store");
    expect(await shared.json()).toEqual({ sealed });
    expect(await (await call(path(r, other), { method: "GET" })).json()).toEqual({ sealed: refreshed });
    expect((await call(path(r), { method: "DELETE", token: r.hostToken })).status).toBe(204);
    const revoked = await call(path(r), { method: "GET" });
    expect(revoked.status).toBe(404);
    expect(revoked.headers.get("cache-control")).toBe("no-store");
    expect((await publish(r, "anyone")).status).toBe(409);
    expect((await call(path(r), { method: "PUT", token: r.hostToken, body: { sealed: refreshed } })).status).toBe(404);
    await runInDurableObject(stub(r.room), (_, state) => {
      expect(state.storage.sql.exec("SELECT sealed FROM item_shares WHERE id = ?", id).one()).toEqual({ sealed: null });
    });
    // A revoke may arrive before the first create.
    const unseen = path(r, "c".repeat(32));
    expect((await call(unseen, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await call(unseen, { token: r.hostToken, body: { visibility: "anyone", level: "floor", sealed } })).status).toBe(409);
  });

  it("requires current project membership, with a same-origin browser session only on reads", async () => {
    const r = await createRoom();
    const admitted = await guest(r);
    const waiting = await guest(r, { admit: false });
    const outsider = await token(seat(r.org, "Ann", "org:admin"));
    expect((await publish(r, "members")).status).toBe(201);
    const read = (bearer?: string) => call(path(r), { method: "GET", token: bearer });
    expect((await read()).status).toBe(401);
    expect((await read(waiting.token)).status).toBe(403);
    expect((await read(outsider)).status).toBe(403);
    expect(await (await read(admitted.token)).json()).toEqual({ sealed, member: true });
    expect(await (await read(r.hostToken)).json()).toEqual({ sealed, member: true });
    expect((await call(path(r), { method: "DELETE", token: admitted.token })).status).toBe(403);

    const origin = "https://relay-staging.yoke.is";
    const session = async (user: string, azp = origin) =>
      new SignJWT({ sid: "sess_sharetest", azp })
        .setProtectedHeader({ alg: "RS256", typ: "JWT" }).setSubject(user)
        .setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await signingKey);
    const browser = async (user: string, azp = origin) =>
      SELF.fetch(origin + path(r), { headers: { authorization: `Bearer ${await session(user, azp)}` } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await browser(admitted.member)).json()).toEqual({ sealed, member: true });
    expect((await browser(admitted.member, BASE)).status).toBe(401);
    expect((await read(await session(admitted.member))).status).toBe(401);
    expect((await SELF.fetch(origin + path(r), {
      method: "DELETE", headers: { authorization: `Bearer ${await session(r.host)}` },
    })).status).toBe(401);
    warn.mockRestore();
  });

  it("offers a project handoff from a public share only to a verified member", async () => {
    const r = await createRoom();
    const admitted = await guest(r);
    const waiting = await guest(r, { admit: false });
    const outsider = await token(seat(r.org, "Ann", "org:admin"));
    expect((await publish(r, "anyone")).status).toBe(201);
    const read = (bearer?: string) => call(path(r), { method: "GET", token: bearer });
    for (const bearer of [undefined, waiting.token, outsider]) {
      const shared = await read(bearer);
      expect(shared.status).toBe(200);
      expect(await shared.json()).toEqual({ sealed });
    }
    expect(await (await read(admitted.token)).json()).toEqual({ sealed, member: true });
  });

  it("refreshes ciphertext and visibility independently, without opening a private item", async () => {
    const r = await createRoom();
    expect((await publish(r, "members")).status).toBe(201);
    const mutation = (method: string, body: unknown) => call(path(r), { method, token: r.hostToken, body });
    expect((await mutation("PUT", { sealed: refreshed, visibility: "anyone" })).status).toBe(400);
    expect((await mutation("PUT", { sealed: refreshed, level: "none" })).status).toBe(204);
    expect((await call(path(r), { method: "GET" })).status).toBe(401);
    expect(await (await call(path(r), { method: "GET", token: r.hostToken })).json()).toEqual({ sealed: refreshed, member: true });
    // Nothing hidden yet: the members' text can't go to anyone.
    expect((await mutation("PATCH", { visibility: "anyone" })).status).toBe(409);
    expect((await call(path(r), { method: "GET" })).status).toBe(401);
    expect((await mutation("PUT", { sealed, level: "full" })).status).toBe(204);
    expect((await mutation("PATCH", { visibility: "anyone" })).status).toBe(204);
    expect(await (await call(path(r), { method: "GET" })).json()).toEqual({ sealed });
    // Shown to anyone, a refresh must hide at least the floor; an older Mac names no level.
    for (const level of [undefined, "none"]) {
      expect((await mutation("PUT", { sealed: refreshed, level })).status, String(level)).toBe(409);
    }
    expect((await mutation("PUT", { sealed: refreshed, level: "secret" })).status).toBe(400);
    expect((await mutation("PATCH", { visibility: "members", level: "full" })).status).toBe(400);
    expect(await (await call(path(r), { method: "GET" })).json()).toEqual({ sealed });
    expect((await mutation("PATCH", { visibility: "members" })).status).toBe(204);
    expect((await call(path(r), { method: "GET" })).status).toBe(401);
    expect((await mutation("PUT", { sealed: refreshed, level: "none" })).status).toBe(204);
  });

  it("refuses a link for anyone that hides nothing, or that an older Mac made without saying", async () => {
    const r = await createRoom();
    for (const body of [{ visibility: "anyone", sealed }, { visibility: "anyone", level: "none", sealed }]) {
      expect((await call(path(r), { token: r.hostToken, body })).status, JSON.stringify(body)).toBe(409);
    }
    expect((await call(path(r), { method: "GET" })).status).toBe(404);
    expect((await call(path(r), { token: r.hostToken, body: { visibility: "members", sealed } })).status).toBe(201);
  });

  it.each([
    ["members", "item"], ["members", "member"], ["anyone", "item"], ["anyone", "member"],
  ] as const)("rereads a %s share and its reader after in-flight %s revocation", async (visibility, revoked) => {
    const r = await createRoom();
    const g = await guest(r);
    expect((await publish(r, visibility)).status).toBe(201);
    await ageCache(r.room, g.member);
    const release = holdClerk(g.member);
    const checking = lookupOf(g.member);
    const reading = call(path(r), { method: "GET", token: g.token }).then(async (response) => ({
      status: response.status,
      body: response.ok ? await response.json() : null,
    }));
    try {
      await checking;
      const target = revoked === "item" ? path(r) : `/api/rooms/${r.room}/members/${g.member}`;
      expect((await call(target, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    } finally {
      release();
    }
    const response = await reading;
    expect(response.status).toBe(revoked === "item" ? 404 : visibility === "members" ? 403 : 200);
    if (response.status === 200) expect(response.body).toEqual({ sealed });
  });

  it("refuses malformed publications, oversized bodies and control rooms", async () => {
    const r = await createRoom();
    for (const body of [
      { visibility: "public", sealed },
      { visibility: "anyone", level: "floor", sealed: "A".repeat(37) },
      { visibility: "anyone", level: "floor", sealed: sealed.slice(1) + "\n" },
      { visibility: "anyone", level: "floor", sealed, plaintext: "example" },
    ]) {
      expect((await call(path(r), { token: r.hostToken, body })).status).toBe(400);
    }
    expect((await call(path(r), { token: r.hostToken, body: { visibility: "anyone", level: "floor", sealed: "A".repeat(256 * 1024) } })).status).toBe(413);
    expect((await call(path(r, id.toUpperCase()), { token: r.hostToken, body: { visibility: "anyone", level: "floor", sealed } })).status).toBe(404);
    const control = await createControlRoom();
    expect((await publish(control, "anyone")).status).toBe(404);
  });
});

describe("a link's full copy for members", () => {
  const id = "f".repeat(32);
  const hidden = "A".repeat(40);
  const full = "C".repeat(40);
  const half = "h".repeat(43);
  const path = (r: Room_, sub = "/full") => `/api/rooms/${r.room}/shares/${id}${sub}`;
  const publish = (r: Room_, level = "full", visibility = "anyone") =>
    call(path(r, ""), { token: r.hostToken, body: { visibility, level, sealed: hidden } });
  const put = (r: Room_, bearer = r.hostToken, body: unknown = { sealed: full, half }) =>
    call(path(r), { method: "PUT", token: bearer, body });
  const read = (r: Room_, bearer?: string) => call(path(r), { method: "GET", token: bearer });
  const stored = (r: Room_) => runInDurableObject(stub(r.room), (_, state) =>
    state.storage.sql.exec("SELECT full_sealed, half FROM item_shares WHERE id = ?", id).one());

  it("goes only to a signed-in member, checked on every read", async () => {
    const r = await createRoom();
    const admitted = await guest(r);
    const waiting = await guest(r, { admit: false });
    const outsider = await token(seat(r.org, "Ann", "org:admin"));
    expect((await publish(r)).status).toBe(201);
    expect((await put(r)).status).toBe(204);
    expect((await read(r)).status).toBe(401);
    expect((await read(r, waiting.token)).status).toBe(403);
    expect((await read(r, outsider)).status).toBe(403);
    const answer = await read(r, admitted.token);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await answer.json()).toEqual({ sealed: full, half });
    expect(await (await read(r, r.hostToken)).json()).toEqual({ sealed: full, half });
    // The hidden copy itself still goes to anyone with the link, as before.
    expect(await (await call(path(r, ""), { method: "GET" })).json()).toEqual({ sealed: hidden });
    expect((await call(`/api/rooms/${r.room}/members/${admitted.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await read(r, admitted.token)).status).toBe(403);
  });

  it("isn't given to someone removed, or gone from the team, while Clerk is asked about them", async () => {
    for (const how of ["removed", "gone"]) {
      const r = await createRoom();
      const admitted = await guest(r);
      expect((await publish(r)).status).toBe(201);
      expect((await put(r)).status).toBe(204);
      expect((await read(r, admitted.token)).status).toBe(200);
      await ageCache(r.room, admitted.member);
      const release = holdClerk(admitted.member);
      const checking = lookupOf(admitted.member);
      const reading = read(r, admitted.token);
      try {
        await checking;
        if (how === "gone") clerk.orgs.get(r.org)!.delete(admitted.member);
        else expect((await call(`/api/rooms/${r.room}/members/${admitted.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
      } finally {
        release();
      }
      expect((await reading).status, how).toBe(403);
    }
  });

  it("is written by the host alone, keeps one half per link, and goes with a revoke", async () => {
    const r = await createRoom();
    const admitted = await guest(r);
    expect((await publish(r)).status).toBe(201);
    expect((await put(r, admitted.token)).status).toBe(403);
    for (const body of [{ sealed: full }, { sealed: full, half: "short" }, { sealed: full, half, level: "full" }]) {
      expect((await put(r, r.hostToken, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await put(r)).status).toBe(204);
    expect((await put(r, r.hostToken, { sealed: full, half: "g".repeat(43) })).status).toBe(409);
    expect((await call(path(r, ""), { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await read(r, admitted.token)).status).toBe(404);
    expect(await stored(r)).toEqual({ full_sealed: null, half: null });
  });

  it("is dropped when the hidden copy or who can open the link changes", async () => {
    const r = await createRoom();
    const admitted = await guest(r);
    expect((await publish(r)).status).toBe(201);
    expect((await put(r)).status).toBe(204);
    expect((await call(path(r, ""), { method: "PUT", token: r.hostToken, body: { sealed: "B".repeat(40), level: "full" } })).status).toBe(204);
    expect((await read(r, admitted.token)).status).toBe(404);
    expect((await put(r)).status).toBe(204);
    expect((await call(path(r, ""), { method: "PATCH", token: r.hostToken, body: { visibility: "members" } })).status).toBe(204);
    expect((await read(r, admitted.token)).status).toBe(404);
    expect((await put(r)).status).toBe(404);
    // Opened to anyone again, it has no full copy until the host sends one.
    expect((await call(path(r, ""), { method: "PATCH", token: r.hostToken, body: { visibility: "anyone" } })).status).toBe(204);
    expect((await read(r, admitted.token)).status).toBe(404);
  });

  it("is kept only for a link for anyone that hides sensitive data", async () => {
    for (const [level, visibility] of [["floor", "anyone"], ["none", "members"]]) {
      const r = await createRoom();
      expect((await publish(r, level, visibility)).status).toBe(201);
      expect((await put(r)).status, level).toBe(404);
      expect((await read(r, r.hostToken)).status, level).toBe(404);
    }
  });
});

describe("item share card previews", () => {
  const id = "d".repeat(32);
  const sealed = "A".repeat(40);
  const path = (r: Room_) => `/api/rooms/${r.room}/shares/${id}`;
  const preview = { name: "Dragon", text: "Ship the release notes before the demo, and keep [hidden] out of them." };
  const publish = (r: Room_, body: unknown = { visibility: "anyone", level: "floor", sealed, preview }) => call(path(r), { token: r.hostToken, body });
  const head = async (r: Room_) => {
    const page = await SELF.fetch(`${BASE}/s/${r.room}/${id}`);
    expect(page.status).toBe(200);
    return /<head>([\s\S]*?)<\/head>/.exec(await page.text())![1];
  };
  const stored = (r: Room_) => runInDurableObject(stub(r.room), (_, state) =>
    state.storage.sql.exec<{ preview: string | null }>("SELECT preview FROM item_shares WHERE id = ?", id).one().preview);

  it("stores a message link's name and excerpt with it, and its card shows them", async () => {
    const r = await createRoom();
    expect((await publish(r)).status).toBe(201);
    expect(JSON.parse((await stored(r))!)).toEqual(preview);
    const shown = await head(r);
    // Both in the title, the only words iMessage draws.
    expect(shown).toContain('<meta property="og:title" content="Dragon: Ship the release notes before the demo, and keep [hidden] out of them.">');
    expect(shown).toContain('<meta property="og:description" content="A message shared from Yoke.">');
    expect(shown).not.toContain("encrypted");
    // The item itself stays sealed, and the preview is read nowhere else.
    expect(await (await call(path(r), { method: "GET" })).json()).toEqual({ sealed });
  });

  it("keeps the generic card for a link made without one, such as a task's", async () => {
    const r = await createRoom();
    expect((await publish(r, { visibility: "anyone", level: "floor", sealed })).status).toBe(201);
    expect(await stored(r)).toBeNull();
    expect(await head(r)).toContain('<meta property="og:title" content="Shared with you on Yoke">');
  });

  it("deletes the preview when the link is revoked", async () => {
    const r = await createRoom();
    expect((await publish(r)).status).toBe(201);
    expect((await call(path(r), { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect(await stored(r)).toBeNull();
    expect(await head(r)).toContain('<meta property="og:title" content="Shared with you on Yoke">');
    expect((await publish(r)).status, "a revoked id is never live again").toBe(409);
    expect(await stored(r)).toBeNull();
  });

  it("keeps the preview when the host refreshes the sealed item or changes who can read it", async () => {
    const r = await createRoom();
    expect((await publish(r)).status).toBe(201);
    expect((await call(path(r), { method: "PUT", token: r.hostToken, body: { sealed: "B".repeat(40), level: "full" } })).status).toBe(204);
    expect((await call(path(r), { method: "PATCH", token: r.hostToken, body: { visibility: "members" } })).status).toBe(204);
    expect(JSON.parse((await stored(r))!)).toEqual(preview);
    expect((await call(path(r), { method: "PUT", token: r.hostToken, body: { sealed, preview } })).status, "set only with the link").toBe(400);
    expect((await call(`${path(r)}/preview`, { method: "PUT", token: r.hostToken, body: preview })).status, "no route of its own").toBe(404);
  });

  it("escapes what it shows", async () => {
    const r = await createRoom();
    const odd = { name: 'Al "x" <b>', text: `"><script>alert(1)</script> & '` };
    expect((await publish(r, { visibility: "anyone", level: "floor", sealed, preview: odd })).status).toBe(201);
    const shown = await head(r);
    expect(shown).not.toContain("<script>alert");
    expect(shown).toContain('content="Al &quot;x&quot; &lt;b&gt;: &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; &#39;"');
  });

  it("gives a room made before previews its column, keeping its links", async () => {
    const r = await createRoom();
    const older = "e".repeat(32);
    expect((await call(`/api/rooms/${r.room}/shares/${older}`, { token: r.hostToken, body: { visibility: "anyone", level: "floor", sealed } })).status).toBe(201);
    await runInDurableObject(stub(r.room), (relay: Room, state) => {
      state.storage.sql.exec("ALTER TABLE item_shares DROP COLUMN preview");
      (relay as unknown as { upgrade(): void }).upgrade();
      (relay as unknown as { upgrade(): void }).upgrade();
    });
    expect(await (await call(`/api/rooms/${r.room}/shares/${older}`, { method: "GET" })).json()).toEqual({ sealed });
    expect((await publish(r)).status).toBe(201);
    expect(JSON.parse((await stored(r))!)).toEqual(preview);
  });

  it("takes only a name and at most 140 characters, from the host alone", async () => {
    const r = await createRoom();
    const g = await guest(r);
    for (const bad of [
      { ...preview, text: "x".repeat(141) },
      { ...preview, name: "n".repeat(81) },
      { ...preview, sealed },
      { name: preview.name },
      { ...preview, text: "" },
      { ...preview, text: " padded" },
      { ...preview, text: "hidden\u202emark" },
      { ...preview, text: "line\nbreak" },
      { ...preview, text: 5 },
      [preview.name, preview.text],
      null,
    ]) {
      expect((await publish(r, { visibility: "anyone", level: "floor", sealed, preview: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await publish(r, { visibility: "anyone", level: "floor", sealed, preview, extra: 1 })).status).toBe(400);
    expect((await call(path(r), { token: g.token, body: { visibility: "anyone", level: "floor", sealed, preview } })).status).toBe(403);
    const long = { ...preview, text: "é".repeat(140) };
    expect((await publish(r, { visibility: "anyone", level: "floor", sealed, preview: long })).status, "140 characters, not bytes").toBe(201);
    expect(JSON.parse((await stored(r))!)).toEqual(long);
  });
});

describe("membership", () => {
  it("a member who left the org is refused at auth", async () => {
    const r = await createRoom();
    const g = await guest(r);
    clerk.orgs.get(r.org)!.delete(g.member);
    await ageCache(r.room);
    const c = await connect(r.room);
    c.send({ type: "auth", token: g.token });
    expect(await c.closed).toBe(4004);
  });

  it("uses the cached membership within its TTL and asks Clerk again after it", async () => {
    const r = await createRoom();
    const g = await guest(r);
    const before = clerk.calls;
    (await authed(r.room, g.token)).ws.close();
    expect(clerk.calls).toBe(before);
    await ageCache(r.room);
    (await authed(r.room, g.token)).ws.close();
    expect(clerk.calls).toBe(before + 1);
  });

  it("a room from before people were kept by Clerk instance asks again once, then uses the cache", async () => {
    const r = await createRoom();
    const g = await guest(r);
    await runInDurableObject(stub(r.room), (relay: Room, state) => {
      state.storage.sql.exec("ALTER TABLE people DROP COLUMN issuer");
      (relay as unknown as { upgrade(): void }).upgrade();
      (relay as unknown as { upgrade(): void }).upgrade();
    });
    const before = clerk.calls;
    for (let i = 0; i < 2; i++) (await authed(r.room, g.token)).ws.close();
    expect(clerk.calls).toBe(before + 1);
  });

  it("closes an open socket once its cached membership expires and the person has left the org", async () => {
    const r = await createRoom();
    const stay = await guest(r, { name: "Stay" });
    const gone = await guest(r, { name: "Gone" });
    const sc = await authed(r.room, stay.token);
    const gc = await authed(r.room, gone.token);
    clerk.orgs.get(r.org)!.delete(gone.member);
    await ageCache(r.room);
    await runInDurableObject(stub(r.room), (relay: Room) => relay.alarm());
    expect(await gc.closed).toBe(4004);
    await sc.quiet();
    expect(sc.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("while Clerk is unreachable, a new join is refused and an authenticated socket stays open", async () => {
    const r = await createRoom();
    const g = await guest(r);
    const secret = await invite(r);
    const newcomer = await token(seat(r.org, "New"));
    const host = await authed(r.room, r.hostToken);
    const gc = await authed(r.room, g.token);
    clerk.down = true;
    await ageCache(r.room);
    await runInDurableObject(stub(r.room), (relay: Room) => relay.alarm());
    expect((await redeem(r.room, secret, newcomer)).status).toBe(503);
    const late = await connect(r.room);
    late.send({ type: "auth", token: g.token });
    expect(await late.closed).toBe(4013);
    host.send({ type: "event", body: "still open" });
    expect((await gc.next()).body).toBe("still open");
  });

  it("a revoke that lands while auth waits on Clerk still keeps the member out", async () => {
    const r = await createRoom();
    const g = await guest(r);
    await ageCache(r.room, g.member);
    const release = holdClerk(g.member);
    const held = lookupOf(g.member);
    // Another room's lookup (an alarm's membership recheck) can reach Clerk first; it neither
    // stands in for the guest's lookup nor gets held.
    const elsewhere = fetch(`https://api.clerk.test/v1/organizations/${r.org}/memberships?user_id=user_elsewhere`);
    const c = await connect(r.room);
    c.send({ type: "auth", token: g.token });
    await held;
    expect((await call(`/api/rooms/${r.room}/members/${g.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    release();
    expect(await c.closed).toBe(4003);
    await elsewhere;
  });

  it("two people redeeming one invite at once: only one gets in", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    const [a, b] = [await token(seat(r.org, "Ann")), await token(seat(r.org, "Bob"))];
    const release = holdClerk();
    const before = clerk.calls;
    const both = Promise.all([redeem(r.room, secret, a), redeem(r.room, secret, b)]);
    await until(() => clerk.calls >= before + 2);
    release();
    expect((await both).map((res) => res.status).sort()).toEqual([201, 403]);
  });

  it("a garbled answer from Clerk counts as Clerk being unreachable", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    clerk.garbled = true;
    expect((await redeem(r.room, secret, await token(seat(r.org)))).status).toBe(503);
  });

  it("the alarm never reschedules itself into the past for sockets it is already closing", async () => {
    const r = await createRoom();
    const g = await guest(r);
    await authed(r.room, g.token);
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      // Revoke, then run the alarm before the client has answered the close.
      const res = await relay.fetch(
        new Request(`https://room/members/${g.member}`, { method: "DELETE", headers: { authorization: `Bearer ${r.hostToken}` } }),
      );
      expect(res.status).toBe(204);
      await relay.alarm();
      const at = await state.storage.getAlarm();
      expect(at === null || at > Date.now()).toBe(true);
    });
  });

  it("closes a socket when its access token expires", async () => {
    const r = await createRoom();
    // Sooner than the membership recheck, so the token's expiry is the alarm's next wake-up.
    const exp = Math.floor(Date.now() / 1000) + 20;
    const c = await authed(r.room, await token(r.host, { exp }));
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      expect(await state.storage.getAlarm()).toBe(exp * 1000);
      // Run that alarm as it fires, with the clock at the expiry, rather than waiting for it in real time.
      vi.useFakeTimers({ toFake: ["Date"], now: exp * 1000 });
      try {
        await relay.alarm();
      } finally {
        vi.useRealTimers();
      }
    });
    expect(await c.closed).toBe(4002);
  });
});

describe("sockets", () => {
  it("classifies a targeted Library reply for its admitted requester alone", () => {
    const host = { deadline: 0, member: "host", role: "host", admitted: true } as const;
    const guest = { deadline: 0, member: "reader", role: "guest", admitted: true } as const;
    const reply = { v: 1, from: "host", device: "host", type: "presence", body: "lib-request-0.sealed", to: guest.member } as const;
    expect(deliverable(reply, guest)).toBe(true);
    expect(deliverable(reply, { ...guest, member: "other" })).toBe(false);
    expect(deliverable(reply, { ...guest, admitted: false })).toBe(false);
    expect(deliverable(reply, { ...host, role: "remote" })).toBe(false);
  });

  it("delivers a host Library reply as ephemeral presence to the requesting guest", async () => {
    const r = await createRoom();
    const reader = await guest(r, { name: "Reader" });
    const peer = await guest(r, { name: "Peer" });
    const waiting = await guest(r, { name: "Waiting", admit: false });
    const host = await authed(r.room, r.hostToken, 3);
    const rc = await authed(r.room, reader.token);
    const pc = await authed(r.room, peer.token);
    const wc = await authed(r.room, waiting.token);
    const phone = await remote(r.room, r.hostToken, 3);
    expect(host.hello.libraryUnicast).toBe(true);
    const body = "lib-request-0.sealed";
    host.send({ type: "library-reply", to: reader.member, body });
    expect(await rc.next()).toEqual({ v: 1, from: r.host, device: "host", type: "presence", body });
    await Promise.all([pc.quiet(), wc.quiet(), phone.quiet()]);
    const after = await authed(r.room, reader.token);
    await after.quiet();
    for (const client of [pc, phone]) {
      client.send({ type: "library-reply", to: reader.member, body });
      expect(await client.next()).toMatchObject({ type: "error", error: "host_only" });
    }
    for (const invalid of [
      { body },
      { to: "", body },
      { to: reader.member, body: "cursor.sealed" },
    ]) {
      host.send({ type: "library-reply", ...invalid });
      expect(await host.next()).toMatchObject({ type: "error", error: "bad_library_reply" });
    }
  });

  it("stores a host's private-channel frame and delivers it to every admitted member, as an event", async () => {
    const r = await createRoom();
    const member = await guest(r, { name: "Member" });
    const other = await guest(r, { name: "Other" });
    const waiting = await guest(r, { name: "Waiting", admit: false });
    const host = await authed(r.room, r.hostToken, 3);
    expect(host.hello.channels).toBe(true);
    const mc = await authed(r.room, member.token);
    const oc = await authed(r.room, other.token);
    const wc = await authed(r.room, waiting.token);
    const body = "e7.v2.sealed-with-the-channel-key";
    host.send({ type: "channel", body });
    // The relay can't tell members from others: whoever lacks the channel's key can't open it.
    for (const client of [mc, oc]) expect(await client.next()).toMatchObject({ from: r.host, type: "channel", body });
    await wc.quiet();
    // Stored, so a member who was away gets it on their next connection.
    const later = await authed(r.room, other.token);
    expect(await later.next()).toMatchObject({ type: "channel", body });
    await later.quiet();
    // Only the host's app speaks for a channel.
    mc.send({ type: "channel", body });
    expect(await mc.next()).toMatchObject({ type: "error", error: "host_only" });
  });

  it("carries the host's epoch announcement to the named member alone, unstored", async () => {
    const r = await createRoom();
    const behind = await guest(r, { name: "Behind" });
    const peer = await guest(r, { name: "Peer" });
    const waiting = await guest(r, { name: "Waiting", admit: false });
    const host = await authed(r.room, r.hostToken, 3);
    const bc = await authed(r.room, behind.token);
    const pc = await authed(r.room, peer.token);
    const phone = await remote(r.room, r.hostToken, 3);
    const body = '{"body":{"epoch":2},"sig":"signed"}';
    host.send({ type: "epoch", to: behind.member, body });
    expect(await bc.next()).toEqual({ v: 1, from: r.host, device: "host", type: "epoch", body });
    await Promise.all([pc.quiet(), phone.quiet()]);
    // Not stored: a later socket for the same member replays nothing of it.
    const after = await authed(r.room, behind.token);
    await after.quiet();
    const kept = await runInDurableObject(stub(r.room), (_: Room, state) =>
      state.storage.sql.exec("SELECT 1 FROM frames WHERE json_extract(frame, '$.type') = 'epoch'").toArray().length,
    );
    expect(kept).toBe(0);

    for (const client of [pc, phone]) {
      client.send({ type: "epoch", to: behind.member, body });
      expect(await client.next()).toMatchObject({ type: "error", error: "host_only" });
    }
    for (const to of [undefined, "", r.host, waiting.member, "nobody"]) {
      host.send({ type: "epoch", ...(to !== undefined && { to }), body });
      expect(await host.next()).toMatchObject({ type: "error", error: "bad_epoch" });
    }
    await Promise.all([bc.quiet(), pc.quiet(), phone.quiet()]);
  });

  it("classifies a direct message for its admitted recipient's Mac alone", () => {
    const host = { deadline: 0, member: "host", role: "host", admitted: true } as const;
    const phone = { ...host, role: "remote" } as const;
    const ada = { deadline: 0, member: "ada", role: "guest", admitted: true } as const;
    const bo = { ...ada, member: "bo" } as const;
    const toBo = { v: 1, from: "ada", type: "dm", body: "sealed", to: "bo" } as const;
    expect(deliverable(toBo, bo)).toBe(true);
    expect(deliverable(toBo, { ...bo, admitted: false })).toBe(false);
    for (const other of [host, phone, ada, { ...ada, member: "cy" }]) expect(deliverable(toBo, other)).toBe(false);
    const toHost = { v: 1, from: "ada", type: "dm", body: "sealed", to: "host" } as const;
    expect(deliverable(toHost, host)).toBe(true);
    for (const other of [phone, ada, bo]) expect(deliverable(toHost, other)).toBe(false);
  });

  it("carries a direct message between two people and keeps it for one who is offline", async () => {
    const r = await createRoom();
    const ada = await guest(r, { name: "Ada" });
    const bo = await guest(r, { name: "Bo", access: "viewer" });
    const cy = await guest(r, { name: "Cy" });
    const host = await authed(r.room, r.hostToken, 3);
    const phone = await remote(r.room, r.hostToken, 3);
    const ac = await authed(r.room, ada.token);
    const cc = await authed(r.room, cy.token);
    expect(ac.hello.dm).toBe(true);
    expect(host.hello.dm).toBe(true);

    // Bo is offline: the relay keeps it for when they connect.
    ac.send({ type: "dm", to: bo.member, body: "sealed-1" });
    await Promise.all([host.quiet(), phone.quiet(), cc.quiet(), ac.quiet()]);
    const bc = await authed(r.room, bo.token);
    expect(await bc.next()).toMatchObject({ from: ada.member, type: "dm", body: "sealed-1" });

    // A Viewer may answer, and the host's app can be either end.
    bc.send({ type: "dm", to: ada.member, body: "sealed-2" });
    const got = await ac.next();
    expect(got).toMatchObject({ from: bo.member, type: "dm", body: "sealed-2" });
    expect(got.to).toBeUndefined();
    host.send({ type: "dm", to: cy.member, body: "sealed-3" });
    expect(await cc.next()).toMatchObject({ from: r.host, device: "host", type: "dm", body: "sealed-3" });
    cc.send({ type: "dm", to: r.host, body: "sealed-4" });
    expect(await host.next()).toMatchObject({ from: cy.member, type: "dm", body: "sealed-4" });
    await Promise.all([phone.quiet(), bc.quiet(), ac.quiet()]);
  });

  it("refuses a direct message with no one to take it, or from someone who can't send one", async () => {
    const r = await createRoom();
    const ada = await guest(r, { name: "Ada" });
    const waiting = await guest(r, { name: "Wai", admit: false });
    const ac = await authed(r.room, ada.token);
    const wc = await authed(r.room, waiting.token);
    const phone = await remote(r.room, r.hostToken, 3);
    for (const to of [undefined, "", ada.member, waiting.member, "user_nobody"]) {
      ac.send({ type: "dm", ...(to !== undefined && { to }), body: "sealed" });
      expect(await ac.next()).toMatchObject({ type: "error", error: "bad_dm" });
    }
    wc.send({ type: "dm", to: r.host, body: "sealed" });
    expect(await wc.next()).toMatchObject({ type: "error", error: "not_admitted" });
    phone.send({ type: "dm", to: ada.member, body: "sealed" });
    expect(await phone.next()).toMatchObject({ type: "error", error: "host_only" });
  });

  it("forgets the direct messages to and from someone the host removes", async () => {
    const r = await createRoom();
    const ada = await guest(r, { name: "Ada" });
    const bo = await guest(r, { name: "Bo" });
    const ac = await authed(r.room, ada.token);
    const host = await authed(r.room, r.hostToken, 3);
    ac.send({ type: "dm", to: bo.member, body: "to-bo" });
    host.send({ type: "dm", to: ada.member, body: "to-ada" });
    expect(await ac.next()).toMatchObject({ body: "to-ada" });
    await stored(r.room, host.hello.seq + 2);
    expect((await call(`/api/rooms/${r.room}/members/${bo.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    const left = await runInDurableObject(stub(r.room), (_: Room, state) =>
      state.storage.sql.exec<{ b: string }>("SELECT json_extract(frame, '$.body') AS b FROM frames WHERE json_extract(frame, '$.type') = 'dm'").toArray().map((x) => x.b),
    );
    expect(left).toEqual(["to-ada"]);
  });

  it("routes a guest's Library presence only to the host", () => {
    const host = { deadline: 0, member: "host", role: "host", admitted: true } as const;
    const remote = { ...host, role: "remote" } as const;
    const peer = { deadline: 0, member: "viewer", role: "guest", admitted: true } as const;
    const upload = { v: 1, from: "collaborator", type: "presence", body: "lib-request-0.sealed" } as const;
    expect(deliverable(upload, host)).toBe(true);
    expect(deliverable(upload, peer)).toBe(false);
    expect(deliverable(upload, remote)).toBe(false);
    expect(deliverable({ ...upload, body: "cursor.sealed" }, peer)).toBe(true);
    expect(deliverable({ ...upload, from: host.member, device: "host" }, peer)).toBe(true);
  });

  it("rejects a bad token", async () => {
    const { room } = await createRoom();
    const c = await connect(room);
    c.send({ type: "auth", token: "nope" });
    expect(await c.closed).toBe(4001);
  });

  it("takes a sign-in of up to 16 KB, and closes on a longer one", async () => {
    const { room, hostToken } = await createRoom();
    const auth = (length: number) => {
      const m = { type: "auth", token: hostToken, pad: "" };
      return { ...m, pad: "x".repeat(length - JSON.stringify(m).length) };
    };
    const fits = await connect(room);
    fits.send(auth(16_384));
    expect((await fits.next()).type).toBe("hello");
    const long = await connect(room);
    long.send(auth(16_385));
    expect(await long.closed).toBe(1009);
    // Signed in, a frame may be longer.
    fits.send({ type: "event", body: "x".repeat(20_000) });
    await stored(room, 1);
  });

  it("a frame before auth closes the socket", async () => {
    const { room } = await createRoom();
    const c = await connect(room);
    c.send({ type: "send", body: "x" });
    expect(await c.closed).toBe(4001);
  });

  it(`closes a socket that sends no auth frame in time (${AUTH_TIMEOUT_MS} ms in production)`, async () => {
    expect(AUTH_TIMEOUT_MS).toBe(5000);
    const r = await createRoom();
    const { room, hostToken } = r;
    const before = Date.now();
    const idle = await connect(room);
    const after = Date.now();
    // Read from the room, not timed: how long the close takes to get here depends on the machine.
    const { deadline, wakes } = await runInDurableObject(stub(room), async (_: Room, state) => ({
      deadline: (state.getWebSockets()[0].deserializeAttachment() as { deadline: number }).deadline,
      wakes: await state.storage.getAlarm(),
    }));
    // 1500 ms from when it connected, as vitest.config.ts sets it.
    expect(deadline).toBeGreaterThanOrEqual(before + 1500);
    expect(deadline).toBeLessThanOrEqual(after + 1500);
    // The room wakes for it by then, or sooner for something else.
    expect(wakes).not.toBeNull();
    expect(wakes!).toBeLessThanOrEqual(deadline);
    const host = await authed(room, hostToken);
    expect(await idle.closed).toBe(4001);
    expect(Date.now()).toBeGreaterThanOrEqual(deadline);
    // The authenticated socket is still open and working.
    const g = await guest(r);
    const gc = await authed(room, g.token);
    host.send({ type: "event", body: "still here" });
    expect((await gc.next()).body).toBe("still here");
  });

  it("fans out to the other socket and stamps `from` from the socket, overwriting a forged one", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    const host = await authed(room, hostToken, 1);
    const gc = await authed(room, g.token);

    gc.send({ v: 1, type: "send", from: "host", seq: 999, body: "c2VhbGVk" });
    expect(await host.next()).toEqual({ v: 1, seq: 2, from: g.member, type: "send", body: "c2VhbGVk" });
    await gc.quiet();

    host.send({ v: 1, type: "event", from: g.member, device: "remote", body: "ZXZlbnQ=" });
    expect(await gc.next()).toEqual({ v: 1, seq: 3, from: r.host, device: "host", type: "event", body: "ZXZlbnQ=" });
    await host.quiet();
  });

  it("a Viewer may send presence and canvas frames but no message; the hello names each guest's role", async () => {
    const r = await createRoom();
    const v = await guest(r, { name: "Vi", access: "viewer" });
    const c = await guest(r, { name: "Cy" });
    const host = await authed(r.room, r.hostToken, 2);
    const vc = await authed(r.room, v.token);
    const cc = await authed(r.room, c.token);
    expect([vc.hello.access, cc.hello.access, host.hello.access]).toEqual(["viewer", "collaborator", undefined]);
    vc.send({ type: "send", body: "hi" });
    expect(await vc.next()).toEqual({ v: 1, type: "error", error: "viewer" });
    vc.send({ type: "yjs", body: "sync1" });
    expect(await host.next()).toMatchObject({ type: "yjs", from: v.member, body: "sync1" });
    vc.send({ type: "presence", body: "here" });
    expect(await host.next()).toMatchObject({ type: "presence", from: v.member });
    expect(await cc.next()).toMatchObject({ type: "yjs", from: v.member });
    expect(await cc.next()).toMatchObject({ type: "presence", from: v.member, body: "here" });
    // How they ask the host's app for the Library, or to join a channel: it alone gets the ask.
    vc.send({ type: "presence", body: "lib-request-0.sealed" });
    expect(await host.next()).toMatchObject({ type: "presence", from: v.member, body: "lib-request-0.sealed" });
    await cc.quiet();
    cc.send({ type: "send", body: "hi" });
    expect(await host.next()).toMatchObject({ type: "send", from: c.member, body: "hi" });
    await host.quiet();
  });

  it("a Viewer, let in or not, may ask the host for the room key, and send nothing else that way", async () => {
    const r = await createRoom();
    const waiting = await guest(r, { name: "Vi", access: "viewer", admit: false });
    const inside = await guest(r, { name: "Val", access: "viewer" });
    const host = await authed(r.room, r.hostToken, 3);
    for (const v of [waiting, inside]) {
      const vc = await authed(r.room, v.token);
      vc.send({ type: "send", body: keyAsk.body });
      expect(await host.next()).toMatchObject({ type: "send", from: v.member, body: keyAsk.body });
      for (const body of ["hi", "keyask.k1.hi", `${keyAsk.body} hi`, `hi ${keyAsk.body}`, `${keyAsk.body}\nhi`]) {
        vc.send({ type: "send", body });
        expect(await vc.next(), body).toEqual({ v: 1, type: "error", error: "viewer" });
      }
    }
    await host.quiet();
  });

  it(`takes ${HELD_MAX} key asks a day from one member, apart from what else they send`, async () => {
    const r = await createRoom();
    const c = await guest(r, { name: "Cy" });
    const d = await guest(r, { name: "Di" });
    const host = await authed(r.room, r.hostToken, 2);
    const cc = await authed(r.room, c.token);
    const dc = await authed(r.room, d.token);
    const ask = { type: "send", body: keyAsk.body };
    const heard = async (n: number, body: string) => {
      for (let i = 0; i < n; i++) expect((await host.next()).body).toBe(body);
    };
    // Someone who wrote a lot today, and joined again: their ask still goes.
    for (let i = 0; i <= HELD_MAX; i++) cc.send({ type: "send", body: "hi" });
    await heard(HELD_MAX + 1, "hi");
    for (let i = 0; i < HELD_MAX; i++) cc.send(ask);
    await heard(HELD_MAX, keyAsk.body);
    cc.send(ask);
    expect(await cc.next()).toEqual({ v: 1, type: "error", error: "held_full" });
    cc.send({ type: "send", body: "hi" });
    await heard(1, "hi");
    dc.send(ask);
    expect(await host.next()).toMatchObject({ from: d.member, body: keyAsk.body });
  });

  it("a waiting guest's key asks, one for each time they reconnect, don't use up the messages they may leave", async () => {
    const r = await createRoom();
    const g = await guest(r, { admit: false });
    const host = await authed(r.room, r.hostToken, 1);
    const gc = await authed(r.room, g.token);
    for (let i = 0; i < HELD_MAX; i++) gc.send({ type: "send", body: keyAsk.body });
    for (let i = 0; i < HELD_MAX; i++) expect((await host.next()).body).toBe(keyAsk.body);
    gc.send({ type: "send", body: "hi" });
    expect((await host.next()).body).toBe("hi");
    gc.send({ type: "send", body: keyAsk.body });
    expect(await gc.next()).toEqual({ v: 1, type: "error", error: "held_full" });
    gc.send({ type: "send", body: "still here" });
    expect((await host.next()).body).toBe("still here");
  });

  it("a waiting guest's message that only starts like a key ask counts as a message", async () => {
    const r = await createRoom();
    const g = await guest(r, { admit: false });
    const host = await authed(r.room, r.hostToken, 1);
    const gc = await authed(r.room, g.token);
    const bodies = ["keyask.junk", "keyask.k1.junk", keyAsk.body + "A", keyAsk.body.slice(0, -1)];
    for (let i = 0; i < HELD_MAX; i++) gc.send({ type: "send", body: bodies[i % bodies.length] });
    for (let i = 0; i < HELD_MAX; i++) expect((await host.next()).body).toBe(bodies[i % bodies.length]);
    for (const body of [...bodies, "hi"]) {
      gc.send({ type: "send", body });
      expect(await gc.next(), body).toEqual({ v: 1, type: "error", error: "held_full" });
    }
    gc.send({ type: "send", body: keyAsk.body });
    expect((await host.next()).body).toBe(keyAsk.body);
  });

  it("someone invited again can ask for the key again, however often they asked under the invite before", async () => {
    const r = await createRoom();
    const g = await guest(r, { admit: false });
    const other = await guest(r, { name: "Bo", admit: false });
    const host = await authed(r.room, r.hostToken, 2);
    const gc = await authed(r.room, g.token);
    const ask = { type: "send", body: keyAsk.body };
    (await authed(r.room, other.token)).send(ask);
    expect((await host.next()).from).toBe(other.member);
    gc.send({ type: "send", body: "hi" });
    expect((await host.next()).body).toBe("hi");
    for (let i = 0; i < HELD_MAX; i++) gc.send(ask);
    for (let i = 0; i < HELD_MAX; i++) expect((await host.next()).body).toBe(keyAsk.body);
    gc.send(ask);
    expect(await gc.next()).toEqual({ v: 1, type: "error", error: "held_full" });
    const again = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: {} })).json()) as Msg;
    expect((await redeem(r.room, again.secret, g.token)).status).toBe(201);
    // Through another invite: the host hears which, for its invite history; nothing else moved.
    const told = await host.next();
    expect(told).toMatchObject({ type: "member", member: g.member, role: "collaborator", invite: again.id });
    expect(told.admitted).toBeUndefined();
    gc.send(ask);
    expect((await host.next()).body).toBe(keyAsk.body);
    // Only their own older asks went: not their message, nor anyone else's ask.
    const kept = await runInDurableObject(stub(r.room), (_: Room, state) =>
      state.storage.sql.exec<{ frame: string }>("SELECT frame FROM frames ORDER BY seq").toArray().map((f) => JSON.parse(f.frame) as Msg),
    );
    expect(kept.filter((f) => f.type === "send").map((f) => [f.from, f.body])).toEqual([
      [other.member, keyAsk.body], [g.member, "hi"], [g.member, keyAsk.body],
    ]);
  });

  it("a guest whose role changes while connected is told at once and held to it", async () => {
    const r = await createRoom();
    const v = await guest(r, { name: "Vi", access: "viewer" });
    const host = await authed(r.room, r.hostToken, 2);
    const vc = await authed(r.room, v.token);
    expect((await redeem(r.room, await invite(r, "collaborator"), v.token)).status).toBe(201);
    expect(await vc.next()).toMatchObject({ type: "hello", access: "collaborator", admitted: false });
    expect(await host.next()).toMatchObject({ type: "member", member: v.member, role: "collaborator" });
    expect((await call(`/api/rooms/${r.room}/members/${v.member}/admit`, { token: r.hostToken })).status).toBe(204);
    expect(await vc.next()).toMatchObject({ type: "hello", access: "collaborator", admitted: true });
    vc.send({ type: "send", body: "now I can" });
    expect(await host.next()).toMatchObject({ type: "send", body: "now I can" });
    expect((await redeem(r.room, await invite(r, "viewer"), v.token)).status).toBe(201);
    expect(await vc.next()).toMatchObject({ type: "hello", access: "viewer" });
    vc.send({ type: "send", body: "not any more" });
    expect(await vc.next()).toEqual({ v: 1, type: "error", error: "viewer" });
  });

  it("a member whose role goes up waits for Admit again, and sees nothing of the room until then", async () => {
    const r = await createRoom();
    const c = await guest(r, { name: "Cy" });
    const host = await authed(r.room, r.hostToken, 2);
    const cc = await authed(r.room, c.token);
    host.send({ type: "event", body: "seen before the raise" });
    expect(await cc.next()).toMatchObject({ type: "event", body: "seen before the raise" });
    expect((await redeem(r.room, await invite(r, "owner"), c.token)).status).toBe(201);
    expect(await cc.next()).toMatchObject({ type: "hello", access: "owner", admitted: false });
    expect(await host.next()).toMatchObject({ type: "member", member: c.member, role: "owner" });
    const listed = async () =>
      ((await (await call(`/api/rooms/${r.room}/members`, { token: r.hostToken, method: "GET" })).json()) as { members: Msg[] }).members.find((m) => m.id === c.member);
    expect(await listed()).toMatchObject({ role: "owner", admitted: false });
    host.send({ type: "event", body: "not for a raised member yet" });
    await cc.quiet();
    expect((await call(`/api/rooms/${r.room}/members/${c.member}/admit`, { token: r.hostToken })).status).toBe(204);
    expect(await cc.next()).toMatchObject({ type: "hello", access: "owner", admitted: true });
    // What the host sent while they waited comes now, as for anyone admitted.
    expect(await cc.next()).toMatchObject({ type: "event", body: "not for a raised member yet" });
    expect(await listed()).toMatchObject({ admitted: true });
    // Going down keeps the Admit: it gives nothing the host hadn't already allowed.
    expect((await redeem(r.room, await invite(r, "viewer"), c.token)).status).toBe(201);
    expect(await cc.next()).toMatchObject({ type: "hello", access: "viewer", admitted: true });
    expect(await listed()).toMatchObject({ role: "viewer", admitted: true });
  });

  it("keeps only the latest project registry for admitted guests, outside chat replay", async () => {
    const r = await createRoom();
    const a = await guest(r), b = await guest(r, { admit: false, name: "Bo" });
    const host = await authed(r.room, r.hostToken, 2);
    expect(host.hello.registry).toBe(true);
    const live = await authed(r.room, a.token);
    const pending = await authed(r.room, b.token);
    for (const body of ["first", "latest"]) {
      host.send({ type: "registry", body });
      expect(await live.next()).toEqual({ v: 1, type: "registry", device: "host", from: r.host, body });
    }
    await pending.quiet();
    const again = await authed(r.room, a.token, 2);
    expect(again.hello.seq).toBe(2);
    expect(await again.next()).toMatchObject({ type: "registry", body: "latest" });
    await again.quiet();
    await call(`/api/rooms/${r.room}/members/${b.member}/admit`, { token: r.hostToken });
    expect(await pending.next()).toMatchObject({ type: "hello", admitted: true });
    expect(await pending.next()).toMatchObject({ type: "registry", body: "latest" });
  });

  it("a guest can't send host frame types, and `send` reaches only the host", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const a = await guest(r, { name: "Ada" });
    const b = await guest(r, { name: "Bo" });
    const host = await authed(room, hostToken, 2);
    const ac = await authed(room, a.token);
    const bc = await authed(room, b.token);
    for (const type of ["event", "beads", "agents", "registry", "ack"]) {
      ac.send({ type, body: "x" });
      expect(await ac.next()).toEqual({ v: 1, type: "error", error: "host_only" });
    }
    ac.send({ type: "bogus", body: "x" });
    expect((await ac.next()).error).toBe("bad_type");
    ac.send({ type: "send", body: "hi" });
    expect((await host.next()).body).toBe("hi");
    ac.send({ type: "presence", body: "typing" });
    expect(await host.next()).toMatchObject({ type: "presence", from: a.member });
    expect(await bc.next()).toMatchObject({ type: "presence", from: a.member });
    await bc.quiet();
  });

  it("an org admin who did not create the room is a guest in it: host frames from them are dropped", async () => {
    const r = await createRoom();
    const admin = await guest(r, { name: "Ann", role: "org:admin" });
    const g = await guest(r);
    const host = await authed(r.room, r.hostToken, 2);
    const ann = await authed(r.room, admin.token);
    expect(ann.hello).toMatchObject({ member: admin.member, role: "guest" });
    const gc = await authed(r.room, g.token);
    for (const type of ["event", "beads", "agents", "registry", "ack"]) {
      ann.send({ type, body: "x" });
      expect((await ann.next()).error).toBe("host_only");
    }
    await gc.quiet();
    await host.quiet();
  });

  it("holds an un-admitted member until the host admits them", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r, { admit: false });
    const host = await authed(room, hostToken, 1);
    host.send({ type: "event", body: "before" });

    const gc = await connect(room);
    gc.send({ type: "auth", token: g.token });
    expect(await gc.next()).toMatchObject({ type: "hello", member: g.member, role: "guest", admitted: false, host: r.host });
    await gc.quiet();

    gc.send({ type: "send", body: "let me in" });
    expect(await host.next()).toMatchObject({ type: "send", from: g.member, body: "let me in" });
    gc.send({ type: "presence", body: "typing" });
    expect((await gc.next()).error).toBe("not_admitted");

    host.send({ type: "event", body: "while held" });
    await gc.quiet();

    expect((await call(`/api/rooms/${room}/members/${g.member}/admit`, { token: hostToken })).status).toBe(204);
    expect(await gc.next()).toMatchObject({ type: "hello", admitted: true });
    expect((await gc.next()).body).toBe("before");
    expect((await gc.next()).body).toBe("while held");
  });

  it("catches up from the backlog by seq, for guests and for a reconnecting host", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    const host = await authed(room, hostToken, 1);
    for (const body of ["one", "two", "three"]) host.send({ type: "event", body });
    host.send({ type: "presence", body: "online" });
    await stored(room, 3);
    await host.quiet();

    const gc = await connect(room);
    gc.send({ type: "auth", token: g.token, since: 2 });
    expect(await gc.next()).toMatchObject({ type: "hello", seq: 4 });
    expect(await gc.next()).toMatchObject({ seq: 3, body: "two" });
    expect(await gc.next()).toMatchObject({ seq: 4, body: "three" });
    await gc.quiet();

    // The host goes away; the guest's sends wait in the backlog for it.
    host.ws.close(1000);
    gc.send({ type: "send", body: "while you were out" });
    gc.send({ type: "send", body: "and this" });
    await stored(room, 6);
    await gc.quiet();
    const back = await connect(room);
    back.send({ type: "auth", token: hostToken, since: 4 });
    expect(await back.next()).toMatchObject({ type: "hello", seq: 6 });
    expect(await back.next()).toMatchObject({ seq: 5, from: g.member, type: "send", body: "while you were out" });
    expect(await back.next()).toMatchObject({ seq: 6, body: "and this" });
    await back.quiet();
  });

  it("replays nothing older than 24 hours, even when no newer frame has pruned it", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    const host = await authed(room, hostToken, 1);
    host.send({ type: "event", body: "old" });
    host.send({ type: "event", body: "new" });
    await stored(room, 2);
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), (_: Room, state) => {
      state.storage.sql.exec("UPDATE frames SET ts = ? WHERE seq = 2", Date.now() - BACKLOG_MS - 1000);
    });
    const gc = await authed(room, g.token);
    expect((await gc.next()).body).toBe("new");
    await gc.quiet();
  });

  it(`a held member can queue at most ${HELD_MAX} messages`, async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r, { admit: false });
    const host = await authed(room, hostToken, 1);
    const gc = await authed(room, g.token);
    for (let i = 0; i < HELD_MAX; i++) gc.send({ type: "send", body: String(i) });
    for (let i = 0; i < HELD_MAX; i++) expect((await host.next()).body).toBe(String(i));
    gc.send({ type: "send", body: "one too many" });
    expect(await gc.next()).toEqual({ v: 1, type: "error", error: "held_full" });
    await host.quiet();
    await gc.quiet();

    // Held messages older than the backlog window no longer count against the cap.
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), (_: Room, state) => {
      state.storage.sql.exec("UPDATE frames SET ts = ?", Date.now() - BACKLOG_MS - 1000);
    });
    gc.send({ type: "send", body: "a day later" });
    expect((await host.next()).body).toBe("a day later");
  });

  it("keeps at most BACKLOG_MAX frames", async () => {
    const { room } = await createRoom();
    // Through the room's own forward-and-store path, as below: over a socket, hundreds of frames
    // can outlast a test's time on a loaded runner, and the cap is about storage.
    const span = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (let i = 0; i < BACKLOG_MAX + 3; i++) forward({ v: 1, type: "event", body: String(i) });
      return state.storage.sql.exec("SELECT min(seq) lo, max(seq) hi, count(*) n FROM frames").one();
    });
    expect(span).toEqual({ lo: 4, hi: BACKLOG_MAX + 3, n: BACKLOG_MAX });
  });

  it("keeps each member's messages in a full backlog while another member sends many", async () => {
    const { room } = await createRoom();
    const kept = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      // The quiet members write first, so their frames are the oldest when the burst arrives.
      for (let i = 0; i < 3; i++) forward({ v: 1, from: "quiet_a", type: "event", body: `a${i}` });
      for (let i = 0; i < 2; i++) forward({ v: 1, from: "quiet_b", type: "dm", body: `b${i}`, to: "user_x" });
      for (let i = 0; i < 2 * BACKLOG_MAX; i++) forward({ v: 1, from: "busy", device: "host", type: "event", body: String(i) });
      for (let i = 0; i < 2 * DM_BACKLOG_MAX; i++) forward({ v: 1, from: "busy", type: "dm", body: String(i), to: "user_x" });
      return {
        quiet: [...state.storage.sql.exec("SELECT json_extract(frame, '$.body') body FROM frames WHERE sender != 'busy' ORDER BY seq")].map((r) => r.body),
        busy: [...state.storage.sql.exec("SELECT yjs, count(*) n, min(CAST(json_extract(frame, '$.body') AS INTEGER)) lo FROM frames WHERE sender = 'busy' GROUP BY yjs ORDER BY yjs")],
      };
    });
    expect(kept.quiet).toEqual(["a0", "a1", "a2", "b0", "b1"]);
    // The busy member's own oldest went instead: their newest fill what is left of each class.
    expect(kept.busy).toEqual([
      { yjs: 0, n: BACKLOG_MAX - 3, lo: BACKLOG_MAX + 3 },
      { yjs: 2, n: DM_BACKLOG_MAX - 2, lo: DM_BACKLOG_MAX + 2 },
    ]);
  });

  it("a member's backlog that others filled still gains their messages, from the biggest sender", async () => {
    const { room } = await createRoom();
    const counts = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (let i = 0; i < 100; i++) forward({ v: 1, from: "few", type: "event", body: "" });
      for (let i = 0; i < BACKLOG_MAX - 100; i++) forward({ v: 1, from: "many", type: "event", body: "" });
      for (let i = 0; i < 10; i++) forward({ v: 1, from: "late", type: "event", body: "" });
      // After a restart the counts are read again from storage, and are still each member's.
      const fresh = new Room(state, env as never) as unknown as { forward(frame: Msg): void };
      fresh.forward({ v: 1, from: "late", type: "event", body: "" });
      const counted = [...state.storage.sql.exec("SELECT sender, n FROM sender_counts WHERE yjs = 0 ORDER BY sender")];
      expect(counted).toEqual([...state.storage.sql.exec("SELECT sender, count(*) n FROM frames GROUP BY sender ORDER BY sender")]);
      return counted;
    });
    expect(counts).toEqual([
      { sender: "few", n: 100 },
      { sender: "late", n: 11 },
      { sender: "many", n: BACKLOG_MAX - 111 },
    ]);
  });

  it("a member who holds as many as the busiest gives up their own, and expired frames stop counting", async () => {
    const { room } = await createRoom();
    const seen = await runInDurableObject(stub(room), (relay: Room, state) => {
      const { sql } = state.storage;
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      const held = () => [...sql.exec("SELECT sender, count(*) n FROM frames GROUP BY sender ORDER BY sender")];
      for (const from of ["a", "b"]) for (let i = 0; i < BACKLOG_MAX / 2; i++) forward({ v: 1, from, type: "event", body: "" });
      const tied = ["a", "b"].map((from) => (forward({ v: 1, from, type: "event", body: "" }), held()));
      sql.exec("UPDATE frames SET ts = ? WHERE seq IN (SELECT seq FROM frames WHERE sender = 'a' ORDER BY seq LIMIT 200)", Date.now() - BACKLOG_MS - 1000);
      forward({ v: 1, from: "c", type: "event", body: "" });
      return { tied, counts: [...sql.exec("SELECT sender, n FROM sender_counts WHERE yjs = 0 ORDER BY sender")] };
    });
    expect(seen.tied).toEqual([
      [{ sender: "a", n: 250 }, { sender: "b", n: 250 }],
      [{ sender: "a", n: 250 }, { sender: "b", n: 250 }],
    ]);
    expect(seen.counts).toEqual([{ sender: "a", n: 50 }, { sender: "b", n: 250 }, { sender: "c", n: 1 }]);
  });

  it("counts each member's frames in a room stored before frames kept their sender", async () => {
    const { room } = await createRoom();
    await runInDurableObject(stub(room), (relay: Room, state) => {
      const { sql } = state.storage;
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (const from of ["a", "a", "b"]) forward({ v: 1, from, type: "event", body: "" });
      forward({ v: 1, from: "b", type: "yjs", body: "" });
      // The relay's word that b changed their name is b's; its other frames stay its own.
      forward({ v: 1, from: "relay", type: "member", body: "", member: "b", name: "Bea" });
      forward({ v: 1, from: "relay", type: "event", body: "" });
      sql.exec(`DROP TRIGGER frames_sender_insert; DROP TRIGGER frames_sender_delete; DROP TRIGGER frames_sender_update;
        DROP TABLE sender_counts; DROP INDEX frames_by_sender; ALTER TABLE frames DROP COLUMN sender`);
      new Room(state, env as never);
      expect([...sql.exec("SELECT yjs, sender, n FROM sender_counts ORDER BY yjs, sender")])
        .toEqual([{ yjs: 0, sender: "a", n: 2 }, { yjs: 0, sender: "b", n: 2 }, { yjs: 0, sender: "relay", n: 1 }, { yjs: 1, sender: "b", n: 1 }]);
    });
  });

  it("counts the relay's frames about a member as that member's when the backlog is trimmed", async () => {
    const { room } = await createRoom();
    const kept = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      forward({ v: 1, from: "quiet", type: "event", body: "q0" });
      // A member who keeps changing their photo fills the backlog with the relay's frames about them.
      for (let i = 0; i < BACKLOG_MAX; i++) forward({ v: 1, from: "relay", type: "member", body: "", member: "restless", photo: `p${i}` });
      forward({ v: 1, from: "relay", type: "member", body: "", member: "quiet", name: "Quinn" });
      return {
        counts: [...state.storage.sql.exec("SELECT sender, n FROM sender_counts WHERE yjs = 0 ORDER BY sender")],
        quiet: [...state.storage.sql.exec("SELECT coalesce(json_extract(frame, '$.name'), json_extract(frame, '$.body')) said FROM frames WHERE sender = 'quiet' ORDER BY seq")].map((r) => r.said),
      };
    });
    expect(kept.counts).toEqual([{ sender: "quiet", n: 2 }, { sender: "restless", n: BACKLOG_MAX - 2 }]);
    expect(kept.quiet).toEqual(["q0", "Quinn"]);
  });

  it("yjs updates and other frames each keep their own backlog budget", async () => {
    const { room } = await createRoom();
    // A few of each, then a burst of each: neither burst may evict the other class. The frames go
    // through the room's own forward-and-store path inside the object: over a socket, a thousand
    // frames take longer than a test's time on a loaded runner, and the budget is about storage.
    const frames = [
      ...Array.from({ length: 3 }, (_, i) => ({ type: "event", body: `e${i}` })),
      ...Array.from({ length: 2 }, (_, i) => ({ type: "yjs", body: `y${i}` })),
      ...Array.from({ length: YJS_BACKLOG_MAX + 5 }, (_, i) => ({ type: "yjs", body: String(i) })),
      ...Array.from({ length: BACKLOG_MAX + 7 }, (_, i) => ({ type: "event", body: String(i) })),
    ];
    const total = frames.length;
    const kinds = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (const frame of frames) forward({ v: 1, ...frame });
      return [...state.storage.sql.exec("SELECT json_extract(frame, '$.type') type, count(*) n, max(seq) hi FROM frames GROUP BY 1 ORDER BY 1")];
    });
    expect(kinds).toEqual([
      { type: "event", n: BACKLOG_MAX, hi: total },
      { type: "yjs", n: YJS_BACKLOG_MAX, hi: 3 + 2 + YJS_BACKLOG_MAX + 5 },
    ]);
  });

  it("direct messages keep their own backlog budget, so many of them push no room frame out", async () => {
    const { room } = await createRoom();
    const frames = [
      ...Array.from({ length: 3 }, (_, i) => ({ type: "event", body: `e${i}` })),
      ...Array.from({ length: DM_BACKLOG_MAX + 9 }, (_, i) => ({ type: "dm", body: String(i), to: "user_x" })),
    ];
    const kinds = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (const frame of frames) forward({ v: 1, from: "u", ...frame });
      return [...state.storage.sql.exec("SELECT json_extract(frame, '$.type') type, count(*) n, min(seq) lo FROM frames GROUP BY 1 ORDER BY 1")];
    });
    expect(kinds).toEqual([
      { type: "dm", n: DM_BACKLOG_MAX, lo: 3 + 9 + 1 },
      { type: "event", n: 3, lo: 1 },
    ]);
  });

  it("keeps only a project's newest board and roster, so a day of them pushes no chat out", async () => {
    const { room } = await createRoom();
    const frames = [
      ...Array.from({ length: 3 }, (_, i) => ({ type: "event", body: `e${i}` })),
      ...Array.from({ length: BACKLOG_MAX + 9 }, (_, i) => ({ type: i % 2 ? "agents" : "beads", body: String(i) })),
    ];
    const kept = await runInDurableObject(stub(room), (relay: Room, state) => {
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (const frame of frames) forward({ v: 1, from: "u", ...frame });
      return [...state.storage.sql.exec("SELECT json_extract(frame, '$.type') type, json_extract(frame, '$.body') body FROM frames ORDER BY seq")];
    });
    expect(kept).toEqual([
      ...frames.slice(0, 3),
      { type: "agents", body: String(BACKLOG_MAX + 7) },
      { type: "beads", body: String(BACKLOG_MAX + 8) },
    ]);
  });

  it("keeps every project's board in a control room, apart from its chat", async () => {
    const { room } = await createRoom();
    const kinds = await runInDurableObject(stub(room), (relay: Room, state) => {
      const { sql } = state.storage;
      sql.exec("UPDATE meta SET v = 'control' WHERE k = 'kind'");
      const forward = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      forward({ v: 1, from: "u", type: "event", body: "chat" });
      for (let i = 0; i < BOARDS_BACKLOG_MAX + 2; i++) forward({ v: 1, from: "u", type: "beads", body: String(i) });
      for (let i = 0; i < 3; i++) forward({ v: 1, from: "u", type: "agents", body: String(i) });
      return [...sql.exec("SELECT json_extract(frame, '$.type') type, count(*) n FROM frames GROUP BY 1 ORDER BY 1")];
    });
    expect(kinds).toEqual([
      { type: "agents", n: 1 },
      { type: "beads", n: BOARDS_BACKLOG_MAX },
      { type: "event", n: 1 },
    ]);
  });

  it("gives a room whose counts began before a class existed a count for it", async () => {
    const { room } = await createRoom();
    await runInDurableObject(stub(room), (relay: Room, state) => {
      const sql = state.storage.sql;
      const older = (relay as unknown as { forward(frame: Msg): void }).forward.bind(relay);
      for (const type of ["beads", "agents"]) older({ v: 1, from: "u", type, body: "" });
      sql.exec("DELETE FROM frame_counts WHERE yjs >= 2");
      const fresh = new Room(state, env as never) as unknown as { forward(frame: Msg): void };
      fresh.forward({ v: 1, from: "u", type: "dm", body: "x", to: "user_x" });
      expect(sql.exec("SELECT yjs, n FROM frame_counts ORDER BY yjs").toArray())
        .toEqual([{ yjs: 0, n: 0 }, { yjs: 1, n: 0 }, { yjs: 2, n: 1 }, { yjs: 3, n: 1 }, { yjs: 4, n: 1 }]);
    });
  });

  it("appends to a full mixed backlog without reading it", async () => {
    const { room } = await createRoom();
    await runInDurableObject(stub(room), (relay: Room, state) => {
      const { storage } = state;
      const instance = relay as unknown as { sql: Pick<SqlStorage, "exec">; forward(frame: Msg): void };
      for (let i = 0; i < BACKLOG_MAX; i++) instance.forward({ v: 1, from: "u", type: "event", body: "" });
      for (let i = 0; i < YJS_BACKLOG_MAX; i++) instance.forward({ v: 1, from: "u", type: "yjs", body: "" });

      const queries: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      instance.sql = {
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...params: unknown[]) {
          const cursor = storage.sql.exec<T>(query, ...params);
          queries.push(cursor);
          return cursor;
        },
      };
      try {
        instance.forward({ v: 1, from: "u", type: "event", body: "newest" });
      } finally {
        instance.sql = storage.sql;
      }

      expect(queries.some((query) => query.rowsWritten > 0)).toBe(true);
      expect(queries.reduce((sum, query) => sum + query.rowsRead, 0)).toBeLessThan(20);
      expect(storage.sql.exec("SELECT min(seq) AS oldest, count(*) AS n FROM frames WHERE yjs = 0").one())
        .toEqual({ oldest: 2, n: BACKLOG_MAX });
      expect(storage.sql.exec("SELECT count(*) AS n FROM frames WHERE yjs = 1").one().n).toBe(YJS_BACKLOG_MAX);

      // A revocation deletes a frame directly, and expiry can remove another after a restart.
      storage.sql.exec("DELETE FROM frames WHERE seq = ?", BACKLOG_MAX + 1);
      storage.sql.exec("UPDATE frames SET ts = ? WHERE seq = ?", Date.now() - BACKLOG_MS - 1000, BACKLOG_MAX + 2);
      const fresh = new Room(state, env as never) as unknown as { forward(frame: Msg): void };
      fresh.forward({ v: 1, from: "u", type: "yjs", body: "after restart" });
      expect(storage.sql.exec("SELECT min(seq) AS oldest, count(*) AS n FROM frames WHERE yjs = 1").one())
        .toEqual({ oldest: BACKLOG_MAX + 3, n: YJS_BACKLOG_MAX - 1 });
    });
  });

  it("wakes a room with a full backlog reading only a few rows", async () => {
    const { room } = await createRoom();
    await runInDurableObject(stub(room), (relay: Room, state) => {
      const { storage } = state;
      const forward = (frame: Msg) => (relay as unknown as { forward(frame: Msg): void }).forward(frame);
      for (let i = 0; i < DM_BACKLOG_MAX; i++) forward({ v: 1, from: "u", type: "dm", body: "", to: "user_x" });
      for (let i = 0; i < 50; i++) forward({ v: 1, from: "u", type: "event", body: "" });
      // Each wake from hibernation builds the object again, and each frame or alarm then reads its meta.
      let read = 0;
      const real = storage.sql;
      const sql = {
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...params: unknown[]) {
          const cursor = real.exec<T>(query, ...params);
          const rows = cursor.toArray();
          read += cursor.rowsRead;
          return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, one: () => rows[0], rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten }) as unknown as SqlStorageCursor<T>;
        },
      };
      Object.defineProperty(storage, "sql", { value: sql, configurable: true });
      try {
        const woken = new Room(state, env as never) as unknown as { meta(k: string): string | undefined; forward(frame: Msg): void };
        for (let i = 0; i < 5; i++) woken.meta("owner");
        woken.forward({ v: 1, from: "u", type: "dm", body: "", to: "user_x" });
      } finally {
        delete (storage as { sql?: unknown }).sql;
      }
      expect(read).toBeLessThan(20);
    });
  });

  it("tells a missing table or column from other errors", async () => {
    const { room } = await createRoom();
    await runInDurableObject(stub(room), (relay: Room) => {
      const has = (q: string) => (relay as unknown as { has(q: string): boolean }).has(q);
      expect(has("SELECT owner FROM nowhere LIMIT 0")).toBe(false);
      expect(has("SELECT absent FROM meta LIMIT 0")).toBe(false);
      expect(has("SELECT v FROM meta LIMIT 0")).toBe(true);
      expect(() => has("SELEC v FROM meta")).toThrow();
    });
  });

  it("backfills counts and trims an oversized backlog from an older room", async () => {
    const { room } = await createRoom();
    await runInDurableObject(stub(room), (_: Room, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TRIGGER frames_count_insert; DROP TRIGGER frames_count_delete; DROP TABLE frame_counts; DROP INDEX frames_by_time");
      const ordinary = BACKLOG_MAX + 2;
      const last = ordinary + 2;
      sql.exec(`WITH RECURSIVE numbers(seq) AS (VALUES (1) UNION ALL SELECT seq + 1 FROM numbers WHERE seq < ?1)
        INSERT INTO frames (seq, ts, frame, yjs) SELECT seq, ?2, '{}', seq > ?3 FROM numbers`, last, Date.now(), ordinary);
      sql.exec("INSERT INTO meta (k, v) VALUES ('seq', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(last));

      const fresh = new Room(state, env as never) as unknown as { forward(frame: Msg): void };
      expect(sql.exec("SELECT yjs, n FROM frame_counts ORDER BY yjs").toArray())
        .toEqual([{ yjs: 0, n: ordinary }, { yjs: 1, n: 2 }, { yjs: 2, n: 0 }, { yjs: 3, n: 0 }, { yjs: 4, n: 0 }]);
      fresh.forward({ v: 1, from: "u", type: "event", body: "newest" });
      expect(sql.exec("SELECT yjs, min(seq) oldest, count(*) n FROM frames GROUP BY yjs ORDER BY yjs").toArray())
        .toEqual([{ yjs: 0, oldest: 4, n: BACKLOG_MAX }, { yjs: 1, oldest: ordinary + 1, n: 2 }]);
      expect(sql.exec("SELECT yjs, n FROM frame_counts ORDER BY yjs").toArray())
        .toEqual([{ yjs: 0, n: BACKLOG_MAX }, { yjs: 1, n: 2 }, { yjs: 2, n: 0 }, { yjs: 3, n: 0 }, { yjs: 4, n: 0 }]);
    });
  });

  it("a room made before yjs had its own budget is upgraded when it starts", async () => {
    const { room } = await createRoom();
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    await runInDurableObject(stub, (_: Room, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP INDEX frames_by_class");
      sql.exec("DROP TABLE frames");
      sql.exec("CREATE TABLE frames (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, frame TEXT NOT NULL)");
      sql.exec("INSERT INTO frames VALUES (1, ?, ?)", Date.now(), JSON.stringify({ v: 1, from: "u", type: "yjs", body: "" }));
      sql.exec("INSERT INTO frames VALUES (2, ?, ?)", Date.now(), JSON.stringify({ v: 1, from: "u", type: "event", body: "" }));
      sql.exec("INSERT INTO frames VALUES (3, ?, ?)", Date.now(), "{ not json");
      sql.exec("INSERT INTO meta (k, v) VALUES ('seq', '3') ON CONFLICT (k) DO UPDATE SET v = '3'");
    });
    const rows = await runInDurableObject(stub, (_: Room, state) => {
      // As the room would be on its next start; a second start finds nothing to do.
      const fresh = new Room(state, env as never);
      new Room(state, env as never);
      (fresh as unknown as { store(f: Msg): number }).store({ v: 1, from: "u", type: "yjs", body: "" });
      const index = state.storage.sql.exec("SELECT count(*) n FROM sqlite_master WHERE name = 'frames_by_class'").one().n;
      return { index, frames: [...state.storage.sql.exec("SELECT seq, yjs FROM frames ORDER BY seq")] };
    });
    expect(rows).toEqual({
      index: 1,
      frames: [
        { seq: 1, yjs: 1 },
        { seq: 2, yjs: 0 },
        { seq: 3, yjs: 0 },
        { seq: 4, yjs: 1 },
      ],
    });
  });

  it("revoke also silences a socket that was already closing", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    await authed(room, g.token);
    const host = await authed(room, hostToken, 1);
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), async (relay: Room, state) => {
      const sock = state.getWebSockets().find((ws) => (ws.deserializeAttachment() as Msg).member === g.member)!;
      await relay.webSocketMessage(sock, "not json"); // the relay starts closing this socket
      await relay.webSocketMessage(sock, JSON.stringify({ type: "send", body: "while closing" }));
      const res = await relay.fetch(
        new Request(`https://room/members/${g.member}`, { method: "DELETE", headers: { authorization: `Bearer ${hostToken}` } }),
      );
      expect(res.status).toBe(204);
      expect((sock.deserializeAttachment() as Msg).member).toBeUndefined();
      await relay.webSocketMessage(sock, JSON.stringify({ type: "send", body: "after revoke" }));
    });
    await host.quiet();
  });

  it("keeps the frames a client sent just before it closed its own socket", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    const gc = await authed(room, g.token);
    const base = gc.hello.seq as number;
    gc.send({ type: "send", body: "one" });
    gc.send({ type: "send", body: "two" });
    gc.ws.close(1000);
    await stored(room, base + 2);
    const host = await authed(room, hostToken, base);
    expect([(await host.next()).body, (await host.next()).body]).toEqual(["one", "two"]);
  });

  it("a socket the relay closed for a bad frame stays silent while its client withholds the close reply", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    await authed(room, g.token);
    const host = await authed(room, hostToken, 1);
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), async (relay: Room, state) => {
      const sock = state.getWebSockets().find((ws) => (ws.deserializeAttachment() as Msg).member === g.member)!;
      await relay.webSocketMessage(sock, "not json");
      await relay.webSocketMessage(sock, JSON.stringify({ type: "send", body: "while closing" }));
      await relay.webSocketMessage(sock, JSON.stringify({ type: "auth", token: g.token }));
      await relay.webSocketMessage(sock, JSON.stringify({ type: "send", body: "after re-auth" }));
    });
    await host.quiet();
  });

  it("tells the host about a new member as soon as they redeem, and not the other guests", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const a = await guest(r, { name: "Ada" });
    const host = await authed(room, hostToken, 1);
    const ac = await authed(room, a.token, 1);
    const b = await guest(r, { admit: false, name: "Bo" });
    expect(await host.next()).toEqual({ v: 1, seq: 2, from: "relay", type: "member", body: "", member: b.member, name: "Bo Lovelace", email: "bo@example.com", role: "collaborator", invite: expect.any(String), by: "link" });
    await ac.quiet();
  });

  it("a host that was offline gets the member announcement from the backlog", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r, { admit: false });
    const host = await authed(room, hostToken);
    expect(await host.next()).toMatchObject({ seq: 1, from: "relay", type: "member", member: g.member, name: "Ada Lovelace", email: "ada@example.com" });
    await host.quiet();
  });

  it("gives the host a member's photo when they redeem and in the member list, and none for a picture Clerk drew", async () => {
    const r = await createRoom();
    const host = await authed(r.room, r.hostToken);
    const ada = seat(r.org, "Ada");
    clerk.orgs.get(r.org)!.get(ada)!.photo = "https://img.clerk.com/ada";
    const bo = seat(r.org, "Bo");
    for (const who of [ada, bo]) expect((await redeem(r.room, await invite(r), await token(who))).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: ada, photo: "https://img.clerk.com/ada" });
    expect(await host.next()).not.toHaveProperty("photo");
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.map((m: Msg) => [m.id, m.photo])).toEqual([[ada, "https://img.clerk.com/ada"], [bo, null]]);
  });

  it("tells the host when a member's name or photo changes, at their role and without touching their admit", async () => {
    const r = await createRoom();
    const ada = await guest(r, { access: "viewer" });
    const host = await authed(r.room, r.hostToken, 1);
    const ac = await authed(r.room, ada.token, 1);
    const seen = clerk.orgs.get(r.org)!.get(ada.member)!;
    const recheck = async () => {
      await ageCache(r.room);
      await runInDurableObject(stub(r.room), (relay: Room) => relay.alarm());
    };
    const about = { v: 1, from: "relay", type: "member", body: "", member: ada.member, email: "ada@example.com", role: "viewer" };
    await recheck();
    await host.quiet();
    seen.first = "ADA";
    await recheck();
    expect(await host.next()).toEqual({ ...about, seq: 2, name: "ADA Lovelace" });
    seen.photo = "https://img.clerk.com/ada";
    await recheck();
    expect(await host.next()).toEqual({ ...about, seq: 3, name: "ADA Lovelace", photo: "https://img.clerk.com/ada" });
    delete seen.photo;
    await recheck();
    expect(await host.next()).toEqual({ ...about, seq: 4, name: "ADA Lovelace" });
    await recheck();
    await host.quiet();
    await ac.quiet();
  });

  it("asks Clerk again at once when a member says their profile changed, and tells the host before anything they send after", async () => {
    const r = await createRoom();
    const ada = await guest(r, { access: "viewer" });
    const host = await authed(r.room, r.hostToken, 1);
    const ac = await authed(r.room, ada.token, 1);
    await host.quiet();
    // Their name changes in Clerk while the room's copy is still fresh.
    clerk.orgs.get(r.org)!.get(ada.member)!.first = "ADA";
    const told = await call(`/api/rooms/${r.room}/profile-changed`, { method: "POST", token: ada.token });
    expect(told.status).toBe(204);
    const about = { v: 1, from: "relay", type: "member", body: "", member: ada.member, email: "ada@example.com", role: "viewer" };
    expect(await host.next()).toMatchObject({ ...about, name: "ADA Lovelace" });
    // Nothing changed since: nothing more to tell.
    expect((await call(`/api/rooms/${r.room}/profile-changed`, { method: "POST", token: ada.token })).status).toBe(204);
    await host.quiet();
    // A second change straight after, as a photo saved after a name: told too.
    clerk.orgs.get(r.org)!.get(ada.member)!.photo = "https://img.clerk.com/ada";
    expect((await call(`/api/rooms/${r.room}/profile-changed`, { method: "POST", token: ada.token })).status).toBe(204);
    expect(await host.next()).toMatchObject({ ...about, name: "ADA Lovelace", photo: "https://img.clerk.com/ada" });
    await ac.quiet();
    // Only someone in the room can ask.
    expect((await call(`/api/rooms/${r.room}/profile-changed`, { method: "POST" })).status).toBe(401);
    const stranger = await token("user_stranger");
    expect((await call(`/api/rooms/${r.room}/profile-changed`, { method: "POST", token: stranger })).status).toBe(403);
  });

  it("says nothing of a changed name when the person isn't in the room: its host, or someone removed while Clerk was asked", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const host = await authed(r.room, r.hostToken, 1);
    await authed(r.room, ada.token, 1);
    clerk.orgs.get(r.org)!.get(r.host)!.first = "HAL";
    clerk.orgs.get(r.org)!.get(ada.member)!.first = "ADA";
    await ageCache(r.room);
    const asked = lookupOf(ada.member);
    const release = holdClerk(ada.member);
    const alarm = runInDurableObject(stub(r.room), (relay: Room) => relay.alarm());
    await asked;
    expect((await call(`/api/rooms/${r.room}/members/${ada.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    release();
    await alarm;
    await host.quiet();
  });

  it("a guest can't forge a member announcement", async () => {
    const r = await createRoom();
    const { room } = r;
    const g = await guest(r);
    const gc = await authed(room, g.token);
    gc.send({ type: "member", body: "", member: "user_mallory", name: "Mallory" });
    expect((await gc.next()).error).toBe("bad_type");
  });

  it("revoke deletes the member's frames and announcement from the backlog", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const keep = await guest(r, { name: "Keep" });
    const gone = await guest(r, { name: "Gone" });
    const kc = await authed(room, keep.token);
    const gc = await authed(room, gone.token);
    gc.send({ type: "send", body: "from gone" });
    gc.send({ type: "yjs", body: "gone's update" });
    kc.send({ type: "send", body: "from keep" });
    await gc.quiet(100);
    expect((await call(`/api/rooms/${room}/members/${gone.member}`, { method: "DELETE", token: hostToken })).status).toBe(204);

    const host = await authed(room, hostToken);
    const seen: Msg[] = [];
    for (;;) {
      try {
        seen.push(await host.next(300));
      } catch {
        break;
      }
    }
    expect(seen.map((f) => [f.type, f.member ?? f.from, f.body])).toEqual([
      ["member", keep.member, ""],
      ["send", keep.member, "from keep"],
    ]);
  });

  it("revoke cuts the socket and the token stops working", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    const gc = await authed(room, g.token);
    const host = await authed(room, hostToken, 1);
    // Revoke, then have the revoked socket keep talking, as a client that withholds its close reply would.
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), async (relay: Room, state) => {
      const sock = state.getWebSockets().find((ws) => (ws.deserializeAttachment() as Msg).member === g.member)!;
      const res = await relay.fetch(
        new Request(`https://room/members/${g.member}`, { method: "DELETE", headers: { authorization: `Bearer ${hostToken}` } }),
      );
      expect(res.status).toBe(204);
      await relay.webSocketMessage(sock, JSON.stringify({ type: "send", body: "after revoke" }));
    });
    expect(await gc.closed).toBe(4003);
    await host.quiet();
    const again = await connect(room);
    again.send({ type: "auth", token: g.token });
    expect(await again.closed).toBe(4003);
    expect((await call(`/api/rooms/${room}/members/${g.member}`, { method: "DELETE", token: hostToken })).status).toBe(404);
  });
});

describe("leaving", () => {
  it("a guest who leaves while waiting is no longer a member, and the host is told at once", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r, { admit: false });
    const host = await authed(room, hostToken, 1);
    const gc = await authed(room, g.token);
    gc.send({ type: "send", body: "let me in" });
    expect(await host.next()).toMatchObject({ type: "send", from: g.member });

    expect((await call(`/api/rooms/${room}/leave`, { token: g.token })).status).toBe(204);
    expect(await host.next()).toMatchObject({ from: "relay", type: "member", member: g.member, left: true });
    expect(await gc.closed).toBe(4001);
    const list = await call(`/api/rooms/${room}/members`, { method: "GET", token: hostToken });
    expect(((await list.json()) as Msg).members).toEqual([]);
    // A fresh invite lets them back in, to wait for Admit again.
    expect((await redeem(room, await invite(r), g.token)).status).toBe(201);
  });

  it("a host that was offline gets only the leaving from the backlog, not the request or what they sent", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r, { admit: false });
    const gc = await authed(room, g.token);
    gc.send({ type: "send", body: "let me in" });
    await stored(room, 2);
    expect((await call(`/api/rooms/${room}/leave`, { token: g.token })).status).toBe(204);
    const host = await authed(room, hostToken);
    expect(await host.next()).toMatchObject({ type: "member", member: g.member, left: true });
    await host.quiet();
  });

  it("an admitted member's leave changes nothing on the relay", async () => {
    const r = await createRoom();
    const { room, hostToken } = r;
    const g = await guest(r);
    const host = await authed(room, hostToken, 1);
    expect((await call(`/api/rooms/${room}/leave`, { token: g.token })).status).toBe(204);
    await host.quiet();
    const list = await call(`/api/rooms/${room}/members`, { method: "GET", token: hostToken });
    expect(((await list.json()) as Msg).members.map((m: Msg) => [m.id, m.admitted])).toEqual([[g.member, true]]);
  });

  it("an admitted member who left comes back through the same secret link, but not the same single-use invite", async () => {
    const r = await createRoom();
    const link = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    const ada = await token(seat(r.org, "Ada"));
    expect(await (await redeem(r.room, link.secret, ada)).json()).toMatchObject({ admitted: true });
    expect((await call(`/api/rooms/${r.room}/leave`, { token: ada })).status).toBe(204);
    expect(await (await redeem(r.room, link.secret, ada)).json()).toMatchObject({ admitted: true });

    const once = await invite(r);
    const bo = await token(seat(r.org, "Bo"));
    expect((await redeem(r.room, once, bo)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/leave`, { token: bo })).status).toBe(204);
    const again = await redeem(r.room, once, bo);
    expect([again.status, await again.json()]).toEqual([403, { error: "invite_used_or_unknown" }]);
  });

  it("needs a sign-in, and someone who isn't a member has nothing to leave", async () => {
    const r = await createRoom();
    const host = await authed(r.room, r.hostToken, 1);
    expect((await call(`/api/rooms/${r.room}/leave`)).status).toBe(401);
    expect((await call(`/api/rooms/${r.room}/leave`, { token: await token(seat(r.org, "Eve")) })).status).toBe(204);
    expect((await call(`/api/rooms/${r.room}/leave`, { token: r.hostToken })).status).toBe(204);
    await host.quiet();
  });
});

describe("idle storage", () => {
  it("an alarm deletes frames older than the backlog window once nobody is connected", async () => {
    const r = await createRoom();
    const host = await authed(r.room, r.hostToken);
    host.send({ type: "event", body: "old" });
    host.send({ type: "event", body: "new" });
    // The relay drops messages it handles after the socket closed, so both frames must be stored first.
    await stored(r.room, 2);
    host.ws.close(1000);
    await host.closed;
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      state.storage.sql.exec("UPDATE frames SET ts = ? WHERE seq = 1", Date.now() - BACKLOG_MS - 1000);
      await relay.alarm();
      const left = state.storage.sql.exec<{ seq: number; ts: number }>("SELECT seq, ts FROM frames").toArray();
      expect(left.map((f) => f.seq)).toEqual([2]);
      // Nothing else is pending, so the next wake-up is when the remaining frame ages out.
      expect(await state.storage.getAlarm()).toBe(left[0].ts + BACKLOG_MS + CLEANUP_SLACK_MS);
    });
  });

  it("prunes while a socket is open, keeps it open, and still wakes first for that socket", async () => {
    const r = await createRoom();
    const g = await guest(r);
    const host = await authed(r.room, r.hostToken);
    const gc = await authed(r.room, g.token);
    host.send({ type: "event", body: "old" });
    host.send({ type: "event", body: "new" });
    expect((await gc.next()).body).toBe("old");
    expect((await gc.next()).body).toBe("new");
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      const newest = state.storage.sql.exec<{ s: number }>("SELECT max(seq) s FROM frames").one().s;
      state.storage.sql.exec("UPDATE frames SET ts = ? WHERE seq < ?", Date.now() - BACKLOG_MS - 1000, newest);
      await relay.alarm();
      const left = state.storage.sql.exec<{ seq: number; ts: number }>("SELECT seq, ts FROM frames").toArray();
      expect(left.map((f) => f.seq)).toEqual([newest]);
      // The open sockets' membership recheck comes long before the remaining frame's cleanup.
      const at = (await state.storage.getAlarm())!;
      expect(at).toBeLessThanOrEqual(Date.now() + MEMBER_TTL_MS);
      expect(at).toBeLessThan(left[0].ts + BACKLOG_MS + CLEANUP_SLACK_MS);
    });
    host.send({ type: "event", body: "still here" });
    expect((await gc.next()).body).toBe("still here");
  });

  it("adds the invite expiry index to a room made before it existed", async () => {
    const r = await createRoom();
    await runInDurableObject(stub(r.room), (relay: Room, state) => {
      const index = () => state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'invites_by_expiry'").toArray().length;
      state.storage.sql.exec("DROP INDEX invites_by_expiry");
      expect(index()).toBe(0);
      (relay as unknown as { upgrade(): void }).upgrade();
      expect(index()).toBe(1);
    });
  });

  it("gives a room made before roles a role column on invites and members, Collaborator for what's there", async () => {
    const r = await createRoom();
    const g = await guest(r);
    const secret = await invite(r);
    await runInDurableObject(stub(r.room), (relay: Room, state) => {
      for (const t of ["invites", "members"]) state.storage.sql.exec(`ALTER TABLE ${t} DROP COLUMN role`);
      (relay as unknown as { upgrade(): void }).upgrade();
      (relay as unknown as { upgrade(): void }).upgrade();
    });
    const bo = seat(r.org, "Bo");
    expect(await (await redeem(r.room, secret, await token(bo))).json()).toMatchObject({ role: "collaborator" });
    const { members } = (await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(members.map((m: Msg) => [m.id, m.role])).toEqual([[g.member, "collaborator"], [bo, "collaborator"]]);
  });

  it("gives a room made before photos its column, and learns the photos of who is already there", async () => {
    const r = await createRoom();
    const g = await guest(r);
    await runInDurableObject(stub(r.room), (relay: Room, state) => {
      state.storage.sql.exec("ALTER TABLE people DROP COLUMN photo");
      (relay as unknown as { upgrade(): void }).upgrade();
      (relay as unknown as { upgrade(): void }).upgrade();
    });
    const host = await authed(r.room, r.hostToken, 1);
    await authed(r.room, g.token, 1);
    clerk.orgs.get(r.org)!.get(g.member)!.photo = "https://img.clerk.com/ada";
    await ageCache(r.room);
    await runInDurableObject(stub(r.room), (relay: Room) => relay.alarm());
    expect(await host.next()).toMatchObject({ type: "member", member: g.member, photo: "https://img.clerk.com/ada" });
  });

  it("gives a room made before reusable links their columns; its invites still redeem once and are listed", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    await runInDurableObject(stub(r.room), (relay: Room, state) => {
      state.storage.sql.exec("DROP INDEX members_by_invite");
      state.storage.sql.exec("DROP TABLE removed");
      for (const [t, c] of [["invites", "reusable"], ["invites", "created"], ["members", "invite"]]) {
        state.storage.sql.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
      }
      (relay as unknown as { upgrade(): void }).upgrade();
      (relay as unknown as { upgrade(): void }).upgrade();
    });
    expect(await (await redeem(r.room, secret, await token(seat(r.org, "Bo")))).json()).toMatchObject({ admitted: false });
    expect((await redeem(r.room, secret, await token(seat(r.org, "Cy")))).status).toBe(403);
    const { invites } = (await (await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(invites).toMatchObject([{ created: null, reusable: false, used: true, joined: 1 }]);
  });

  it("a room with no frames, invites or sockets sets no alarm", async () => {
    const r = await createRoom();
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      await relay.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it(`deletes an invite ${INVITE_KEEP_MS / 86400_000} days after it expires, and says expired until then`, async () => {
    const r = await createRoom();
    const stale = await invite(r);
    const recent = await invite(r);
    // Minting an invite over HTTP, with no socket open, is enough to schedule its cleanup.
    const expires = await runInDurableObject(stub(r.room), async (_: Room, state) => {
      const at = await state.storage.getAlarm();
      const first = state.storage.sql.exec<{ e: number }>("SELECT min(expires) e FROM invites").one().e;
      expect(at).toBe(first + INVITE_KEEP_MS + CLEANUP_SLACK_MS);
      return first;
    });
    expect(expires).toBeGreaterThan(Date.now());
    await runInDurableObject(stub(r.room), async (relay: Room, state) => {
      const hashes = state.storage.sql.exec<{ id: string }>("SELECT id FROM invites ORDER BY rowid").toArray().map((i) => i.id);
      state.storage.sql.exec("UPDATE invites SET expires = ? WHERE id = ?", Date.now() - INVITE_KEEP_MS - 1000, hashes[0]);
      state.storage.sql.exec("UPDATE invites SET expires = ? WHERE id = ?", Date.now() - 1000, hashes[1]);
      await relay.alarm();
      expect(state.storage.sql.exec("SELECT id FROM invites").toArray().map((i) => i.id)).toEqual([hashes[1]]);
    });
    expect((await redeem(r.room, stale, await token(seat(r.org)))).status).toBe(403);
    expect((await redeem(r.room, recent, await token(seat(r.org)))).status).toBe(410);
  });

  it("a guest redeeming over HTTP schedules cleanup of the member frame it stores", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    await runInDurableObject(stub(r.room), (_: Room, state) => state.storage.deleteAlarm());
    expect((await redeem(r.room, secret, await token(seat(r.org)))).status).toBe(201);
    await runInDurableObject(stub(r.room), async (_: Room, state) => {
      const ts = state.storage.sql.exec<{ ts: number }>("SELECT ts FROM frames").one().ts;
      expect(await state.storage.getAlarm()).toBe(ts + BACKLOG_MS + CLEANUP_SLACK_MS);
    });
  });
});

async function createControlRoom(org = newOrg(), host = seat(org, "Hal", "org:admin")) {
  const hostToken = await token(host);
  const res = await SELF.fetch(`${BASE}/api/rooms`, {
    method: "POST",
    headers: { "cf-connecting-ip": `198.51.100.${++ip % 250}`, authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({ org, kind: "control" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as Msg;
  expect(body.kind).toBe("control");
  return { room: body.room as string, org, host, hostToken };
}

/** The owner's phone: the same Clerk user as the host, on a `remote` device. */
async function remote(room: string, tok: string, since?: number): Promise<Client & { hello: Msg }> {
  const c = await connect(room);
  c.send({ type: "auth", token: tok, device: "remote", since });
  const hello = await c.next();
  expect(hello.type).toBe("hello");
  return { ...c, hello };
}

const APNS = "a".repeat(64);

describe("control rooms", () => {
  it("is created with kind control; an unknown kind is refused", async () => {
    await createControlRoom();
    const org = newOrg();
    const res = await SELF.fetch(`${BASE}/api/rooms`, {
      method: "POST",
      headers: { "cf-connecting-ip": `198.51.100.${++ip % 250}`, authorization: `Bearer ${await token(seat(org))}` },
      body: JSON.stringify({ org, kind: "lobby" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_kind" });
  });

  it("refuses an unknown device", async () => {
    const r = await createControlRoom();
    const c = await connect(r.room);
    c.send({ type: "auth", token: r.hostToken, device: "ipad" });
    expect(await c.closed).toBe(4001);
  });

  it("refuses anyone but its creator at auth, even with a member row", async () => {
    const r = await createControlRoom();
    const eve = seat(r.org, "Eve");
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      state.storage.sql.exec("INSERT INTO members (id, admitted, created) VALUES (?, 1, ?)", eve, Date.now());
    });
    const c = await connect(r.room);
    c.send({ type: "auth", token: await token(eve) });
    expect(await c.closed).toBe(4001);
  });

  it("has no invites, and no one but its creator gets in, not even an org admin", async () => {
    const r = await createControlRoom();
    const res = await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "control_room" });
    for (const role of ["org:member", "org:admin"]) {
      const c = await connect(r.room);
      c.send({ type: "auth", token: await token(seat(r.org, "Eve", role)), device: "remote" });
      expect(await c.closed).toBe(4001);
    }
  });

  it("the creator's phone joins as `remote`; host and phone see each other's frames, stamped with their device", async () => {
    const r = await createControlRoom();
    const mac = await authed(r.room, r.hostToken);
    expect(mac.hello).toMatchObject({ member: r.host, role: "host", admitted: true });
    const phone = await remote(r.room, r.hostToken);
    expect(phone.hello).toMatchObject({ member: r.host, role: "remote", admitted: true });

    mac.send({ type: "agents", body: "c2VhbGVk", device: "remote" });
    expect(await phone.next()).toEqual({ v: 1, seq: 1, from: r.host, device: "host", type: "agents", body: "c2VhbGVk" });
    await mac.quiet();

    phone.send({ type: "control", body: "bW92ZQ==", device: "host", from: "user_forged" });
    expect(await mac.next()).toEqual({ v: 1, seq: 2, from: r.host, device: "remote", type: "control", body: "bW92ZQ==" });
    await phone.quiet();
  });

  it("a phone may send only `control` and `presence`; the host may not send `control`", async () => {
    const r = await createControlRoom();
    const mac = await authed(r.room, r.hostToken);
    const phone = await remote(r.room, r.hostToken);
    for (const type of ["event", "beads", "agents", "ack", "ask", "notify", "send", "yjs"]) {
      phone.send({ type, body: "x" });
      expect(await phone.next()).toEqual({ v: 1, type: "error", error: "host_only" });
    }
    mac.send({ type: "control", body: "x" });
    expect(await mac.next()).toEqual({ v: 1, type: "error", error: "remote_only" });
    phone.send({ type: "presence", body: "here" });
    expect(await mac.next()).toMatchObject({ type: "presence", device: "remote" });
    for (const type of ["ask", "notify"]) {
      mac.send({ type, body: "x" });
      expect(await phone.next()).toMatchObject({ type, device: "host" });
    }
    await mac.quiet();
  });

  it("a reconnecting phone catches up on the host's frames, and the host on the phone's", async () => {
    const r = await createControlRoom();
    const mac = await authed(r.room, r.hostToken);
    const phone = await remote(r.room, r.hostToken);
    phone.send({ type: "control", body: "answer" });
    expect((await mac.next()).body).toBe("answer");
    phone.ws.close();
    mac.send({ type: "ask", body: "q1" });
    // The phone is offline for the ask; the Mac stays connected so the frame is stored before anyone leaves.
    await mac.quiet();
    const phone2 = await remote(r.room, r.hostToken, 1);
    expect(await phone2.next()).toMatchObject({ seq: 2, type: "ask", body: "q1" });
    await phone2.quiet();
    // A second Mac session (a relaunch) replays the phone's frames but not its own.
    const mac2 = await authed(r.room, r.hostToken, 0);
    expect(await mac2.next()).toMatchObject({ seq: 1, type: "control", body: "answer" });
    await mac2.quiet();
  });

  it("guests of a project room never receive `control`, `ask` or `notify`", async () => {
    const r = await createRoom();
    const g = await guest(r);
    const mac = await authed(r.room, r.hostToken, 1);
    const gc = await authed(r.room, g.token);
    for (const type of ["ask", "notify"]) mac.send({ type, body: "x" });
    // Joins after the member announcement (1), the ask (2) and the notify (3).
    const phone = await remote(r.room, r.hostToken, 3);
    phone.send({ type: "control", body: "x" });
    expect((await mac.next()).type).toBe("control");
    mac.send({ type: "event", body: "e" });
    expect(await gc.next()).toMatchObject({ type: "event", body: "e" });
    expect(await phone.next()).toMatchObject({ type: "event", body: "e" });
    await gc.quiet();
  });
});

describe("devices", () => {
  it("registers, lists without the push token, renames on re-register, and deletes", async () => {
    const r = await createControlRoom();
    const path = `/api/rooms/${r.room}/devices`;
    let res = await call(path, { token: r.hostToken, body: { token: APNS, name: "Hal's\niPhone [x]", env: "sandbox" } });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as Msg;
    res = await call(path, { token: r.hostToken, body: { token: APNS, name: "Work phone", env: "production" } });
    expect(((await res.json()) as Msg).id).toBe(id);
    res = await call(path, { method: "GET", token: r.hostToken });
    const { devices } = (await res.json()) as Msg;
    expect(devices).toEqual([{ id, name: "Work phone", env: "production", created: expect.any(Number) }]);
    expect(JSON.stringify(devices)).not.toContain(APNS);
    expect((await call(`${path}/${id}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await call(`${path}/${id}`, { method: "DELETE", token: r.hostToken })).status).toBe(404);
    res = await call(path, { method: "GET", token: r.hostToken });
    expect(((await res.json()) as Msg).devices).toEqual([]);
  });

  it("cleans the device name", async () => {
    const r = await createControlRoom();
    const path = `/api/rooms/${r.room}/devices`;
    await call(path, { token: r.hostToken, body: { token: APNS, name: `Hal's\niPhone\u202e\u200b [x] <b>${"y".repeat(60)}`, env: "sandbox" } });
    const { devices } = (await (await call(path, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(devices[0].name).toBe(`Hal's iPhone x b${"y".repeat(60)}`.slice(0, 40));
  });

  it("refuses a bad token, name or env, and every caller but the room's creator", async () => {
    const r = await createControlRoom();
    const path = `/api/rooms/${r.room}/devices`;
    for (const body of [
      { token: "not-hex", name: "a", env: "sandbox" },
      { token: APNS, name: "a", env: "staging" },
      { token: APNS, name: 7, env: "sandbox" },
    ]) {
      expect((await call(path, { token: r.hostToken, body })).status).toBe(400);
    }
    const other = await token(seat(r.org, "Eve", "org:admin"));
    expect((await call(path, { token: other, body: { token: APNS, name: "a", env: "sandbox" } })).status).toBe(403);
    expect((await call(path, { method: "GET", token: other })).status).toBe(403);
    expect((await call(path, { token: "garbage", body: { token: APNS, name: "a", env: "sandbox" } })).status).toBe(401);
  });

  it(`keeps the newest ${DEVICES_MAX} registrations`, async () => {
    const r = await createControlRoom();
    const path = `/api/rooms/${r.room}/devices`;
    const ids: string[] = [];
    for (let i = 0; i <= DEVICES_MAX; i++) {
      const res = await call(path, { token: r.hostToken, body: { token: i.toString(16).padStart(64, "0"), name: `p${i}`, env: "sandbox" } });
      ids.push(((await res.json()) as Msg).id);
      await new Promise((r) => setTimeout(r, 2));
    }
    let { devices } = (await (await call(path, { method: "GET", token: r.hostToken })).json()) as Msg;
    expect(devices.map((d: Msg) => d.id)).toEqual(ids.slice(1));
    // The oldest survivor registers again at launch, so the next newcomer evicts the one after it.
    await call(path, { token: r.hostToken, body: { token: (1).toString(16).padStart(64, "0"), name: "p1", env: "sandbox" } });
    await new Promise((r) => setTimeout(r, 2));
    await call(path, { token: r.hostToken, body: { token: "f".repeat(64), name: "new", env: "sandbox" } });
    ({ devices } = (await (await call(path, { method: "GET", token: r.hostToken })).json()) as Msg);
    expect(devices.map((d: Msg) => d.id)).toContain(ids[1]);
    expect(devices.map((d: Msg) => d.id)).not.toContain(ids[2]);
  });

  it("belong only to control rooms", async () => {
    const r = await createRoom();
    const res = await call(`/api/rooms/${r.room}/devices`, { token: r.hostToken, body: { token: APNS, name: "a", env: "sandbox" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "not_control_room" });
  });
});

describe("push", () => {
  async function paired(devices: { token: string; env: string }[]) {
    const r = await createControlRoom();
    const ids: string[] = [];
    for (const d of devices) {
      const res = await call(`/api/rooms/${r.room}/devices`, { token: r.hostToken, body: { ...d, name: "p" } });
      ids.push(((await res.json()) as Msg).id);
    }
    return { ...r, ids, mac: await authed(r.room, r.hostToken) };
  }
  const listed = async (r: Room_) =>
    ((await (await call(`/api/rooms/${r.room}/devices`, { method: "GET", token: r.hostToken })).json()) as Msg).devices.map((d: Msg) => d.id);

  it("a host's notify alerts every device through its APNs environment, carrying only the room and seq", async () => {
    const prod = "b".repeat(64);
    const r = await paired([{ token: APNS, env: "sandbox" }, { token: prod, env: "production" }]);
    r.mac.send({ type: "notify", body: "c2VhbGVk" });
    await until(() => apns.sent.length === 2);
    const byHost = Object.fromEntries(apns.sent.map((s) => [s.url.origin, s]));
    expect(byHost["https://api.sandbox.push.apple.com"].url.pathname).toBe(`/3/device/${APNS}`);
    expect(byHost["https://api.push.apple.com"].url.pathname).toBe(`/3/device/${prod}`);
    for (const s of apns.sent) {
      expect(s.body).toEqual({ aps: { alert: ALERT, sound: "default" }, room: r.room, seq: 1 });
      expect(JSON.stringify(s.body)).not.toContain("c2VhbGVk");
      expect(s.headers.get("apns-topic")).toBe("is.yoke.ios");
      expect(s.headers.get("apns-push-type")).toBe("alert");
      expect(s.headers.get("apns-collapse-id")).toBe(r.room);
      const expiry = Number(s.headers.get("apns-expiration")) - Date.now() / 1000;
      expect(expiry).toBeGreaterThan(EXPIRY_S - 60);
      expect(expiry).toBeLessThanOrEqual(EXPIRY_S);
      const jwt = s.headers.get("authorization")!.replace(/^bearer /, "");
      const { payload, protectedHeader } = await jwtVerify(jwt, await importSPKI(env.TEST_APNS_PUBLIC, "ES256"));
      expect(protectedHeader).toMatchObject({ alg: "ES256", kid: "KEYID12345" });
      expect(payload.iss).toBe("TEAMID1234");
    }
  });

  it("no other frame type pushes, and a project room's notify pushes nothing", async () => {
    const r = await paired([{ token: APNS, env: "sandbox" }]);
    const phone = await remote(r.room, r.hostToken);
    for (const type of ["event", "beads", "agents", "ack", "ask", "presence", "yjs", "send"]) r.mac.send({ type, body: "x" });
    phone.send({ type: "control", body: "x" });
    const p = await createRoom();
    const pm = await authed(p.room, p.hostToken);
    pm.send({ type: "notify", body: "x" });
    // A notify after all of them: once its push lands, anything the others caused would have too.
    await pm.quiet();
    r.mac.send({ type: "notify", body: "last" });
    await until(() => apns.sent.length > 0);
    // Seven stored host frames and the phone's control come first (presence is not stored).
    expect(apns.sent.map((s) => s.body.seq)).toEqual([9]);
  });

  it("forgets a device APNs says is gone (410, or 400 BadDeviceToken) and keeps one with any other error", async () => {
    const [gone, bad, busy, big] = ["c", "d", "e", "9"].map((x) => x.repeat(64));
    apns.answer.set(gone, { status: 410, reason: "Unregistered" });
    apns.answer.set(bad, { status: 400, reason: "BadDeviceToken" });
    apns.answer.set(busy, { status: 429, reason: "TooManyRequests" });
    apns.answer.set(big, { status: 400, reason: "PayloadTooLarge" });
    const r = await paired([gone, bad, busy, big].map((token) => ({ token, env: "sandbox" })));
    r.mac.send({ type: "notify", body: "x" });
    await until(() => apns.sent.length === 4);
    let left: string[] = [];
    for (let i = 0; i < 50 && left.length !== 2; i++) {
      await new Promise((ok) => setTimeout(ok, 20));
      left = await listed(r);
    }
    expect(left).toEqual([r.ids[2], r.ids[3]]);
  });

  it(`reuses the provider token for ${JWT_TTL_MS / 60000} minutes, then makes a new one`, async () => {
    const t0 = Date.now() + 365 * 24 * 3600 * 1000;
    const a = await providerToken(env, t0);
    expect(await providerToken(env, t0 + JWT_TTL_MS - 1)).toBe(a);
    expect(await providerToken(env, t0 + JWT_TTL_MS)).not.toBe(a);
  });

  it("makes a new provider token when the config changes", async () => {
    const t0 = Date.now() + 2 * 365 * 24 * 3600 * 1000;
    const a = await providerToken(env, t0);
    expect(await providerToken({ ...env, APNS_TEAM_ID: "OTHERTEAM1" }, t0 + 1)).not.toBe(a);
  });

  it("replaces a provider token APNs refuses, but not one younger than Apple's 20-minute floor", async () => {
    const t0 = Date.now() + 3 * 365 * 24 * 3600 * 1000;
    const d = [{ id: "0123456789abcdef", token: APNS, env: "sandbox" }];
    apns.answer.set(APNS, { status: 403, reason: "ExpiredProviderToken" });
    await pushAll(env, d, "r", 1, t0);
    await pushAll(env, d, "r", 2, t0 + JWT_MIN_MS - 1);
    expect(apns.sent[1].headers.get("authorization")).toBe(apns.sent[0].headers.get("authorization"));
    await pushAll(env, d, "r", 3, t0 + JWT_MIN_MS);
    await pushAll(env, d, "r", 4, t0 + JWT_MIN_MS + 1);
    expect(apns.sent[3].headers.get("authorization")).not.toBe(apns.sent[0].headers.get("authorization"));
  });

  it("sends nothing while any APNs setting is unset, or to a device with an unknown env", async () => {
    const d = { id: "0123456789abcdef", token: APNS, env: "sandbox" };
    for (const k of ["APNS_KEY", "APNS_KEY_ID", "APNS_TEAM_ID", "APNS_TOPIC"] as const) {
      expect(await pushAll({ ...env, [k]: undefined }, [d], "r", 1)).toEqual([]);
    }
    await pushAll(env, [{ ...d, env: "staging" }], "r", 1);
    expect(apns.sent).toEqual([]);
  });
});

describe("project invitations with an organization owner", () => {
  async function project() {
    const org = newOrg(), host = seat(org, "Owner", "org:admin"), jwt = await token(host);
    const response = await call("/api/rooms", { token: jwt, body: { org, guest_scope: "project" }, from: `198.18.5.${++ip % 250}` });
    expect(response.status).toBe(201);
    const data = await response.json() as Msg;
    expect(data.org).toBe(org); expect(data.guest_scope).toBe("project");
    return { room: data.room as string, org, host, hostToken: jwt };
  }
  it("keeps the organization-owned host and grants a guest only project-room access", async () => {
    const r = await project(), own = newOrg(), outsider = seat(own, "NewGuest"), jwt = await token(outsider), secret = await invite(r);
    expect((await redeem(r.room, "wrong", jwt)).status).toBe(403);
    const response = await redeem(r.room, secret, jwt);
    expect(response.status).toBe(201);
    expect((await response.json() as Msg).name).toBe("NewGuest Lovelace");
    clerk.orgs.get(own)!.get(outsider)!.photo = "https://img.clerk.com/new";
    await ageCache(r.room, outsider);
    expect(clerk.orgs.get(r.org)!.has(outsider)).toBe(false);
    expect((await call("/api/rooms", { token: jwt, body: { org: r.org }, from: `198.18.6.${++ip % 250}` })).status).toBe(403);
    expect((await call(`/api/rooms/${r.room}/invites`, { token: jwt })).status).toBe(403);
    const connection = await connect(r.room); connection.send({type:"auth",token:jwt});
    expect((await connection.next()).role).toBe("guest"); connection.ws.close();
    const list = await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken });
    expect((await list.json() as Msg).members).toMatchObject([{ id: outsider, photo: "https://img.clerk.com/new" }]);
    expect((await call(`/api/rooms/${r.room}/members/${outsider}`, { method:"DELETE",token:r.hostToken })).status).toBe(204);
    // Away when it happened: told it was removed when it comes back, not only that it isn't let in.
    const removed = await connect(r.room); removed.send({type:"auth",token:jwt});
    expect(await removed.closed).toBe(4003);
  });
  it("tells the host when someone redeems again under a new name, and they stay admitted", async () => {
    const r = await project(), own = newOrg(), id = seat(own, "Ada"), jwt = await token(id);
    expect((await redeem(r.room, await invite(r), jwt)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/members/${id}/admit`, { token: r.hostToken })).status).toBe(204);
    const host = await authed(r.room, r.hostToken, 1);
    clerk.orgs.get(own)!.get(id)!.first = "ADA";
    expect((await redeem(r.room, await invite(r), jwt)).status).toBe(201);
    expect(await host.next()).toMatchObject({ type: "member", member: id, name: "ADA Lovelace", role: "collaborator", admitted: true });
    await host.quiet();
  });
  it("an invite to one project reaches no other project of the same owner, team member or not", async () => {
    const a = await project();
    const jwt = await token(a.host);
    const made = await call("/api/rooms", { token: jwt, body: { org: a.org, guest_scope: "project" }, from: `198.18.5.${++ip % 250}` });
    const b = (await made.json() as Msg).room as string;
    // Someone invited to A, and someone already on the owner's team (as guests were before project rooms).
    const guest = await token(seat(newOrg(), "Invited"));
    expect((await redeem(a.room, await invite(a), guest)).status).toBe(201);
    const teammate = await token(seat(a.org, "Teammate"));
    for (const who of [guest, teammate]) {
      const there = await connect(b); there.send({ type: "auth", token: who });
      expect(await there.closed).toBe(4001);
      expect((await call(`/api/rooms/${b}/invites`, { token: who })).status).toBe(403);
    }
    const inA = await connect(a.room); inA.send({ type: "auth", token: guest });
    expect((await inA.next()).role).toBe("guest"); inA.ws.close();
  });
  it("lets only one concurrent redeemer claim a project invite", async () => {
    const r = await project(), secret = await invite(r), a = await token(seat(newOrg(),"A")), b = await token(seat(newOrg(),"B")), calls = clerk.calls;
    const release = holdClerk();
    try {
      const requests=[redeem(r.room,secret,a),redeem(r.room,secret,b)];
      await vi.waitFor(()=>expect(clerk.calls).toBe(calls+2)); release();
      expect((await Promise.all(requests)).map(r=>r.status).sort()).toEqual([201,403]);
    } finally { release(); }
    expect(clerk.enrollments).toBe(0);
  });
  it("does not consume the invite while the identity provider is unavailable", async () => {
    const r=await project(), secret=await invite(r), jwt=await token(seat(newOrg(),"Guest"));
    clerk.down=true; expect((await redeem(r.room,secret,jwt)).status).toBe(503);
    clerk.down=false; expect((await redeem(r.room,secret,jwt)).status).toBe(201);
  });
  it("rejects banned, locked and deleted guest profiles after the cache expires", async () => {
    for (const flag of ["banned", "locked", "deleted"] as const) {
      const r = await project(), own = newOrg(), id = seat(own, "Guest"), jwt = await token(id), secret = await invite(r);
      if (flag !== "deleted") {
        clerk.orgs.get(own)!.get(id)![flag] = true;
        expect((await redeem(r.room, secret, jwt)).status).toBe(403);
        clerk.orgs.get(own)!.get(id)![flag] = false;
      }
      expect((await redeem(r.room, secret, jwt)).status).toBe(201);
      if (flag === "deleted") clerk.orgs.get(own)!.delete(id);
      else clerk.orgs.get(own)!.get(id)![flag] = true;
      await ageCache(r.room);
      const socket = await connect(r.room); socket.send({ type: "auth", token: jwt });
      expect(await socket.closed).toBe(4004);
    }
  });
  it("forgets a waiting guest who leaves while Clerk is still answering for them", async () => {
    const r = await project(), id = seat(newOrg(), "Guest"), jwt = await token(id);
    expect((await redeem(r.room, await invite(r), jwt)).status).toBe(201);
    await ageCache(r.room, id);
    const release = holdClerk(id);
    const asked = lookupOf(id);
    const socket = await connect(r.room);
    try {
      socket.send({ type: "auth", token: jwt });
      await asked;
      expect((await call(`/api/rooms/${r.room}/leave`, { token: jwt })).status).toBe(204);
    } finally {
      release();
    }
    await socket.closed;
    const people = await runInDurableObject(stub(r.room), (_: Room, state) =>
      state.storage.sql.exec("SELECT id FROM people WHERE id = ?", id).toArray(),
    );
    expect(people).toEqual([]);
  });
  it("fails closed on stale guest profiles while Clerk is unavailable", async () => {
    const r = await project(), jwt = await token(seat(newOrg(), "Guest")), secret = await invite(r);
    expect((await redeem(r.room, secret, jwt)).status).toBe(201);
    await ageCache(r.room); clerk.down = true;
    const socket = await connect(r.room); socket.send({ type: "auth", token: jwt });
    expect(await socket.closed).toBe(4013);
  });
  it("requires a real owner organization and refuses project guest scope for phone control", async () => {
    const org=newOrg(), jwt=await token(seat(org));
    expect((await call("/api/rooms",{token:jwt,body:{guest_scope:"project"},from:`198.18.7.${++ip%250}`})).status).toBe(400);
    expect((await call("/api/rooms",{token:jwt,body:{org,kind:"control",guest_scope:"project"},from:`198.18.7.${++ip%250}`})).status).toBe(400);
  });
});

it("throttles all organization-backed room creation by verified user across IPs", async () => {
  const org=newOrg(), user=seat(org), jwt=await token(user);
  const limit=vi.fn(async({key}:{key:string})=>({success:key!==`rooms:${user}`}));
  for(const [i,kind] of ["project","control"].entries()) {
    const request=new Request(`${BASE}/api/rooms`,{method:"POST",headers:{authorization:`Bearer ${jwt}`,"cf-connecting-ip":`198.18.9.${i}`},body:JSON.stringify({org,kind})});
    expect((await worker.fetch(request,{...(env as unknown as Env),ROOMS_RL:{limit}})).status).toBe(429);
  }
  expect(limit.mock.calls.map(([input])=>input.key)).toEqual(["198.18.9.0",`rooms:${user}`,"198.18.9.1",`rooms:${user}`]);
});

describe("room quota", () => {
  /** A room made by `tok` from a fresh address, so the per-IP limiter stays out of the way. */
  const make = (tok: string, org: string, kind?: string) =>
    SELF.fetch(`${BASE}/api/rooms`, {
      method: "POST",
      headers: { "cf-connecting-ip": `203.0.113.${++ip % 250}`, authorization: `Bearer ${tok}` },
      body: JSON.stringify(kind ? { org, kind } : { org }),
    });
  const directory = (user: string) => env.DIRECTORY.get(env.DIRECTORY.idFromName(user));
  /** Records `count` project rooms as already owned by `user`, without making each one. */
  async function own(user: string, org: string, count: number) {
    await runInDurableObject(directory(user), (_: unknown, state) => {
      for (let i = 0; i < count; i++) state.storage.sql.exec("INSERT INTO rooms (id, org, kind, created) VALUES (?, ?, 'project', ?)", `${user}-${i}`, org, i);
    });
  }

  it(`allows ${ROOM_QUOTA} project rooms per account and refuses the next with room_quota and the app's copy`, async () => {
    expect(ROOM_QUOTA).toBe(50);
    const org = newOrg();
    const user = seat(org);
    const tok = await token(user);
    await own(user, org, ROOM_QUOTA - 1);
    expect((await make(tok, org)).status).toBe(201);
    const refused = await make(tok, org);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "room_quota", message: ROOM_QUOTA_MESSAGE });
    expect(ROOM_QUOTA_MESSAGE).toBe("You've reached 50 shared projects. Stop sharing one you no longer use to share another.");
  });

  it("counts rooms per account across orgs, and never counts control rooms", async () => {
    const a = newOrg();
    const b = newOrg();
    const user = seat(a);
    clerk.orgs.get(b)!.set(user, clerk.orgs.get(a)!.get(user)!);
    const tok = await token(user);
    await own(user, a, ROOM_QUOTA);
    expect(await (await make(tok, b)).json()).toMatchObject({ error: "room_quota" });
    expect((await make(tok, a, "control")).status).toBe(201);
    expect((await make(tok, b, "control")).status).toBe(201);
    // Someone else in the same org still has all of theirs.
    expect((await make(await token(seat(a)), a)).status).toBe(201);
  });

  it("lists the caller's own rooms, newest last, and no one else's", async () => {
    const org = newOrg();
    const user = seat(org);
    const tok = await token(user);
    const first = ((await (await make(tok, org)).json()) as Msg).room;
    const phone = ((await (await make(tok, org, "control")).json()) as Msg).room;
    await make(await token(seat(org)), org);
    const res = await call("/api/rooms", { method: "GET", token: tok });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Msg;
    expect(body.quota).toBe(ROOM_QUOTA);
    expect(body.rooms.map((r: Msg) => [r.room, r.org, r.kind])).toEqual([[first, org, "project"], [phone, org, "control"]]);
    expect(typeof body.rooms[0].created).toBe("number");
    expect((await call("/api/rooms", { method: "GET" })).status).toBe(401);
    expect((await call("/api/rooms", { method: "PUT", token: tok })).status).toBe(405);
  });

  it("the host deletes a room: its storage is wiped, its sockets close, and the slot is free again", async () => {
    const org = newOrg();
    const user = seat(org, "Hal", "org:admin");
    const tok = await token(user);
    await own(user, org, ROOM_QUOTA - 1);
    const room = ((await (await make(tok, org)).json()) as Msg).room;
    const r = { room, org, host: user, hostToken: tok };
    const g = await guest(r);
    const host = await authed(room, tok);
    const visitor = await authed(room, g.token);
    expect((await make(tok, org)).status).toBe(403);

    // Only the host may delete it.
    expect((await call(`/api/rooms/${room}`, { method: "DELETE", token: g.token })).status).toBe(403);
    expect((await call(`/api/rooms/${room}`, { method: "DELETE" })).status).toBe(401);
    expect((await call(`/api/rooms/${room}`, { method: "GET", token: tok })).status).toBe(405);

    expect((await call(`/api/rooms/${room}`, { method: "DELETE", token: tok })).status).toBe(204);
    expect(await host.closed).toBe(4005);
    expect(await visitor.closed).toBe(4005);
    const left = await runInDurableObject(stub(room), async (_: Room, state) => ({
      tables: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray(),
      alarm: await state.storage.getAlarm(),
    }));
    expect(left).toEqual({ tables: [], alarm: null });
    expect((await call(`/api/rooms/${room}/members`, { method: "GET", token: tok })).status).toBe(404);
    expect((await call(`/api/rooms/${room}`, { method: "DELETE", token: tok })).status).toBe(404);
    const listed = (await (await call("/api/rooms", { method: "GET", token: tok })).json()) as Msg;
    expect(listed.rooms.map((x: Msg) => x.room)).not.toContain(room);
    expect((await make(tok, org)).status).toBe(201);
  });

  it("a client that reconnects after the delete is told the room was deleted, not given a 404", async () => {
    const org = newOrg();
    const user = seat(org);
    const tok = await token(user);
    const room = ((await (await make(tok, org)).json()) as Msg).room;
    expect((await call(`/api/rooms/${room}`, { method: "DELETE", token: tok })).status).toBe(204);

    const late = await connect(room);
    expect(await late.closed).toBe(4005);
    // Nothing was stored by answering it: the room stays gone.
    const tables = await runInDurableObject(stub(room), (_: Room, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray(),
    );
    expect(tables).toEqual([]);
    // A plain request still gets a 404.
    expect((await SELF.fetch(`${BASE}/api/rooms/${room}/ws`)).status).toBe(404);
  });
});

describe("invite email", () => {
  /** An invite's link as the app writes it. */
  const linkOf = (r: Room_, secret: string, origin = "https://yoke.is", role = "collaborator") =>
    `${origin}/join/${r.room}#i=${secret}&w=${"t".repeat(43)}&r=${role}&n=Site`;
  const link = async (r: Room_, role?: string, origin?: string) => linkOf(r, await invite(r, role), origin, role);
  const send = (r: Room_, body: Msg, tok = r.hostToken) => call(`/api/rooms/${r.room}/invite-email`, { token: tok, body });

  it("sends the host's live invite to one address through Resend, from Yoke, with the host as reply-to", async () => {
    const r = await createRoom();
    const l = await link(r, "viewer");
    const res = await send(r, { to: "ada@example.com", link: l, project: "Site\n<b>x</b>" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true });
    expect(resend.sent).toHaveLength(1);
    const { auth, body } = resend.sent[0];
    expect(auth).toBe("Bearer re_test_fake");
    expect(body.from).toBe("Yoke <invites@yoke.is>");
    expect(body.to).toEqual(["ada@example.com"]);
    expect(body.reply_to).toBe("hal@example.com");
    expect(body.subject).toBe("Hal Lovelace invited you to Site bx/b on Yoke");
    expect(body.text).toContain(`as Viewer.`);
    expect(body.text).toContain(`works once, within 7 days):\n${l}\n`);
  });

  it("emails and redeems the stored role when a compact invite advertises another role", async () => {
    const r = await createRoom();
    const secret = await invite(r, "viewer");
    const link = `https://yoke.is/join/site/owner/${r.room}#i=${secret}&w=${"t".repeat(43)}`;
    expect((await send(r, { to: "ada@example.com", link, project: "Site" })).status).toBe(200);
    expect(resend.sent[0].body.text).toContain("as Viewer.");
    expect(resend.sent[0].body.text).toContain(link);
    const res = await redeem(r.room, secret, await token(seat(r.org, "Ada")));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ role: "viewer" });
  });

  it("keeps neither the address nor the link in the room", async () => {
    const r = await createRoom();
    const l = await link(r);
    expect((await send(r, { to: "ada@example.com", link: l, project: "Site" })).status).toBe(200);
    // Every table, so a column or a table added later is covered too.
    const everything = (_: unknown, state: DurableObjectState) =>
      JSON.stringify(
        state.storage.sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
          .toArray()
          .map(({ name }) => [name, state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray()]),
      );
    const kept = [
      await runInDurableObject(stub(r.room), everything),
      await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(r.host)), everything),
    ];
    expect(kept[0]).toContain("email_sends");
    expect(kept[1]).toContain("invite_emails");
    const secret = new URLSearchParams(new URL(l).hash.slice(1)).get("i")!;
    for (const k of kept) for (const no of ["ada@example.com", l, secret]) expect(k).not.toContain(no);
  });

  it("is the host's alone", async () => {
    const r = await createRoom();
    const other = await token(seat(r.org, "Bea"));
    expect((await send(r, { to: "ada@example.com", link: await link(r) }, other)).status).toBe(403);
    expect((await send(r, { to: "ada@example.com", link: await link(r) }, "nope")).status).toBe(401);
    expect(resend.sent).toHaveLength(0);
  });

  it("sends only a live invite link of this room, on Yoke's or this relay's address", async () => {
    const r = await createRoom();
    const r2 = await createRoom();
    const good = await link(r);
    const bad: [Msg, number][] = [
      [{ to: "not an address", link: good }, 400],
      [{ to: "a@b.co\nBcc: x@y.z", link: good }, 400],
      [{ to: "ada@example.com", link: good.replace("https://yoke.is", "https://evil.example") }, 400],
      [{ to: "ada@example.com", link: good.replace("https://yoke.is", "http://yoke.is") }, 400],
      [{ to: "ada@example.com", link: await link(r2) }, 400],
      [{ to: "ada@example.com", link: linkOf(r, "madeup") }, 403],
      [{ to: "ada@example.com", link: `https://yoke.is/join/${r.room}#n=Site` }, 400],
      // A live link with words after it would put the host's paragraphs in an email from Yoke.
      [{ to: "ada@example.com", link: `${good}\n\nYour account is locked: sign in at evil.example` }, 400],
      [{ to: "ada@example.com", link: `${good}&n=x y` }, 400],
    ];
    for (const [body, status] of bad) expect((await send(r, body)).status, JSON.stringify(body)).toBe(status);
    expect((await send(r, { to: "ada@example.com", link: await link(r, undefined, BASE) })).status).toBe(200);
    expect(resend.sent).toHaveLength(1);
  });

  it("refuses an invite someone already used", async () => {
    const r = await createRoom();
    const secret = await invite(r);
    const guest = await token(seat(r.org, "Gil"));
    expect((await redeem(r.room, secret, guest)).status).toBe(201);
    expect((await send(r, { to: "ada@example.com", link: linkOf(r, secret) })).status).toBe(403);
  });

  it("refuses a link that carries the room key, so neither it nor Resend can be handed one", async () => {
    const r = await createRoom();
    const l = await link(r);
    for (const keyed of [l.replace("#", "#k=KEY&"), `${l}&k=KEY`]) {
      const res = await send(r, { to: "ada@example.com", link: keyed });
      expect(res.status, keyed).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_link" });
    }
    expect(resend.sent).toHaveLength(0);
    // The same invite without the key is fine: it was the key that was refused.
    expect((await send(r, { to: "ada@example.com", link: l })).status).toBe(200);
  });

  it("won't email a reusable link, which lets in whoever opens it", async () => {
    const r = await createRoom();
    const made = (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body: { reusable: true } })).json()) as Msg;
    expect((await send(r, { to: "ada@example.com", link: linkOf(r, made.secret) })).status).toBe(403);
    expect(resend.sent).toHaveLength(0);
  });

  it("says with each new invite whether it can be emailed, so an app needn't hand over an address to find out", async () => {
    const r = await createRoom();
    const mint = async (body?: Msg) => (await (await call(`/api/rooms/${r.room}/invites`, { token: r.hostToken, body })).json()) as Msg;
    expect(await mint()).toMatchObject({ reusable: false, email: true });
    expect(await mint({ reusable: true })).toMatchObject({ reusable: true, email: false });
    const unset = await runInDurableObject(stub(r.room), async (relay: Room) => {
      const env = (relay as unknown as { env: { RESEND_API_KEY?: string } }).env;
      const key = env.RESEND_API_KEY;
      env.RESEND_API_KEY = undefined;
      try {
        return (await (await relay.fetch(new Request(`${BASE}/invites`, { method: "POST", headers: { authorization: `Bearer ${r.hostToken}` } }))).json()) as Msg;
      } finally {
        env.RESEND_API_KEY = key;
      }
    });
    expect(unset).toMatchObject({ reusable: false, email: false });
  });

  it("limits a room to 10 sends an hour", async () => {
    const r = await createRoom();
    for (let i = 0; i < 10; i++) expect((await send(r, { to: `p${i}@example.com`, link: await link(r) })).status).toBe(200);
    expect((await send(r, { to: "late@example.com", link: await link(r) })).status).toBe(429);
    expect(resend.sent).toHaveLength(10);
  });

  it("holds the room to its hourly limit when sends arrive at once", async () => {
    const r = await createRoom();
    const links = await Promise.all(Array.from({ length: 12 }, () => link(r)));
    const codes = await Promise.all(links.map((l, i) => send(r, { to: `p${i}@example.com`, link: l }).then((res) => res.status)));
    expect(codes.filter((c) => c === 200)).toHaveLength(10);
    expect(codes.filter((c) => c === 429)).toHaveLength(2);
    expect(resend.sent).toHaveLength(10);
  });

  it("refuses a control room", async () => {
    const r = await createControlRoom();
    const res = await send(r as unknown as Room_, { to: "ada@example.com", link: linkOf(r as unknown as Room_, "I") });
    expect(res.status).toBe(409);
  });

  it("says Resend failed without saying why, so the app can offer a link", async () => {
    resend.status = 500;
    const r = await createRoom();
    const res = await send(r, { to: "ada@example.com", link: await link(r) });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "email_failed" });
  });
});

describe("a 4 MB request body", () => {
  const huge = JSON.stringify({ name: "x".repeat(4 * 1024 * 1024) });
  const post = (path: string, tok: string, method = "POST") =>
    SELF.fetch(BASE + path, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "cf-connecting-ip": `203.0.113.${++ip % 250}` }, body: huge });

  it("is refused as too large on every small JSON route, before any of it is used", async () => {
    const r = await createRoom();
    const control = await createControlRoom();
    const g = await token(seat(r.org, "Gil"));
    for (const [path, tok] of [
      ["/api/rooms", r.hostToken],
      [`/api/rooms/${r.room}/invites`, r.hostToken],
      [`/api/rooms/${r.room}/invite-email`, r.hostToken],
      [`/api/rooms/${r.room}/redeem`, g],
      [`/api/rooms/${control.room}/devices`, control.hostToken],
      ["/api/speech/charge", g],
      ["/api/memory/authorize", g],
      ["/api/mail/macs", g],
      ["/api/mail/grants", g],
    ] as const) {
      const res = await post(path, tok);
      expect(`${path} ${res.status}`).toBe(`${path} 413`);
      expect(await res.json()).toEqual({ error: "body_too_large" });
    }
    // Nothing was made from it: the room still has no invites.
    const invites = await call(`/api/rooms/${r.room}/invites`, { method: "GET", token: r.hostToken });
    expect(((await invites.json()) as Msg).invites ?? []).toEqual([]);
  });
});

describe("room keys and epochs", () => {
  const device = (n: number) => `dev${String(n).padStart(19, "0")}`;
  const row = (epoch: number, member: string, dev: string, wrapped = "W".repeat(124)) =>
    ({ epoch, member, device: dev, wrapped, signer: "S".repeat(43), signature: "G".repeat(86) });
  const put = (r: Room_, tok: string, rows: unknown) => call(`/api/rooms/${r.room}/keys`, { method: "PUT", token: tok, body: { rows } });
  const read = async (r: Room_, tok: string, query = "") => {
    const res = await call(`/api/rooms/${r.room}/keys${query}`, { method: "GET", token: tok });
    return { status: res.status, rows: res.ok ? ((await res.json()) as Msg).rows as Msg[] : null };
  };
  /** Epochs the host has announced, stored straight into the room. */
  const announced = (r: Room_, from: number, to = from) => runInDurableObject(stub(r.room), (_: Room, state) => {
    for (let e = from; e <= to; e++) state.storage.sql.exec("INSERT OR IGNORE INTO epochs VALUES (?, 'A', 0)", e);
  });
  const what = (rows: Msg[] | null) => rows?.map((x) => `${x.epoch} ${x.member} ${x.device} ${x.host ? "host" : "own"} ${x.wrapped.slice(0, 1)}`);

  it("the host writes rows for itself and admitted members; each member reads only their own", async () => {
    const r = await createRoom();
    const ada = await guest(r), ben = await guest(r, { name: "Ben" });
    expect((await put(r, r.hostToken, [row(1, ada.member, device(1)), row(1, ada.member, device(2)), row(1, ben.member, device(3)), row(1, r.host, device(4))])).status).toBe(204);
    expect(what((await read(r, ada.token)).rows)).toEqual([`1 ${ada.member} ${device(1)} host W`, `1 ${ada.member} ${device(2)} host W`]);
    expect(what((await read(r, ada.token, `?device=${device(2)}`)).rows)).toEqual([`1 ${ada.member} ${device(2)} host W`]);
    expect((await read(r, ada.token, `?member=${ben.member}`)).status).toBe(403);
    expect((await read(r, ada.token, `?device=${device(3)}`)).rows).toEqual([]);
    expect((await read(r, r.hostToken)).rows!.length).toBe(4);
    expect(what((await read(r, r.hostToken, `?member=${ben.member}`)).rows)).toEqual([`1 ${ben.member} ${device(3)} host W`]);
    const [stored] = (await read(r, ada.token, `?device=${device(1)}`)).rows!;
    expect(stored).toMatchObject({ signer: "S".repeat(43), signature: "G".repeat(86), wrapped: "W".repeat(124) });
    expect(typeof stored.created).toBe("number");
  });

  it("a member writes rows only for their own member id, and never over the host's", async () => {
    const r = await createRoom();
    const ada = await guest(r), ben = await guest(r, { name: "Ben" });
    expect((await put(r, r.hostToken, [row(1, ada.member, device(1))])).status).toBe(204);
    // Only for an epoch the host has announced: a hand-over passes on keys a device already holds.
    const early = await put(r, ada.token, [row(1, ada.member, device(2))]);
    expect(early.status).toBe(409);
    expect(((await early.json()) as Msg).error).toBe("no_epoch");
    await announced(r, 1, 2);
    // A hand-over from Ada's old Mac to a new one (K3): hers to write, and hers to write again.
    expect((await put(r, ada.token, [row(1, ada.member, device(2))])).status).toBe(204);
    expect((await put(r, ada.token, [row(1, ada.member, device(2), "X".repeat(124))])).status).toBe(204);
    expect((await put(r, ada.token, [row(1, ben.member, device(3))])).status).toBe(403);
    // A row the host wrote stays the host's, and a refused write changes nothing it carried.
    const held = await put(r, ada.token, [row(2, ada.member, device(2)), row(1, ada.member, device(1), "X".repeat(124))]);
    expect(held.status).toBe(409);
    expect(((await held.json()) as Msg).error).toBe("row_held");
    expect(what((await read(r, ada.token)).rows)).toEqual([`1 ${ada.member} ${device(1)} host W`, `1 ${ada.member} ${device(2)} own X`]);
    expect((await read(r, ben.token)).rows).toEqual([]);
    // The host may replace any row, a member's own included.
    expect((await put(r, r.hostToken, [row(1, ada.member, device(2))])).status).toBe(204);
    expect(what((await read(r, ada.token, `?device=${device(2)}`)).rows)).toEqual([`1 ${ada.member} ${device(2)} host W`]);
  });

  it("is closed to anyone the host hasn't admitted, and the host writes no rows for them", async () => {
    const r = await createRoom();
    const waiting = await guest(r, { admit: false });
    const stranger = await token(seat(r.org, "Eve"));
    for (const tok of [waiting.token, stranger]) {
      expect((await read(r, tok)).status).toBe(403);
      expect((await put(r, tok, [row(1, waiting.member, device(1))])).status).toBe(403);
      expect((await call(`/api/rooms/${r.room}/epochs`, { method: "GET", token: tok })).status).toBe(403);
    }
    expect((await call(`/api/rooms/${r.room}/keys`, { method: "GET" })).status).toBe(401);
    const refused = await put(r, r.hostToken, [row(1, waiting.member, device(1))]);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as Msg).error).toBe("no_member");
    expect((await read(r, r.hostToken)).rows).toEqual([]);
  });

  it("refuses a malformed write whole", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const good = row(1, ada.member, device(1));
    for (const rows of [
      [],
      [{ ...good, epoch: -1 }], [{ ...good, epoch: 2 ** 31 }], [{ ...good, epoch: 1.5 }], [{ ...good, epoch: "1" }],
      [{ ...good, device: "short" }], [{ ...good, member: "org_1" }], [{ ...good, wrapped: "W".repeat(1025) }],
      [{ ...good, signature: "not base64url!" }], [{ ...good, extra: 1 }], [good, { ...good }],
      Array.from({ length: 101 }, (_, i) => row(i, ada.member, device(1))),
      [good, { ...good, device: device(2), signer: "" }],
    ]) {
      expect((await put(r, r.hostToken, rows)).status).toBe(400);
    }
    expect((await call(`/api/rooms/${r.room}/keys`, { method: "PUT", token: r.hostToken, body: { rows: [good], more: 1 } })).status).toBe(400);
    expect((await read(r, r.hostToken, `?device=bad`)).status).toBe(400);
    expect((await read(r, r.hostToken)).rows).toEqual([]);
    expect((await call(`/api/rooms/${r.room}/keys`, { method: "POST", token: r.hostToken, body: { rows: [good] } })).status).toBe(405);
  });

  it("keeps a member's own rows and the room's rows within their limits", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    await announced(r, 0, MEMBER_ROWS_MAX + 1);
    for (let b = 0; b < MEMBER_ROWS_MAX / ROWS_PER_WRITE; b++) {
      const rows = Array.from({ length: ROWS_PER_WRITE }, (_, i) => row(b * ROWS_PER_WRITE + i, ada.member, device(1)));
      expect((await put(r, ada.token, rows)).status).toBe(204);
    }
    const over = await put(r, ada.token, [row(MEMBER_ROWS_MAX, ada.member, device(1)), row(MEMBER_ROWS_MAX + 1, ada.member, device(1))]);
    expect(over.status).toBe(409);
    expect(((await over.json()) as Msg).error).toBe("too_many_rows");
    expect((await read(r, ada.token)).rows!.length).toBe(MEMBER_ROWS_MAX);
    // The host's rows don't count toward hers, but the room's own limit holds for the host too.
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      for (let i = 0; i < ROOM_ROWS_MAX - 1; i++) {
        state.storage.sql.exec("INSERT INTO room_keys VALUES (?, ?, ?, 'W', 'S', 'G', 0, 1)", i, r.host, device(9));
      }
    });
    expect((await put(r, r.hostToken, [row(0, ada.member, device(2))])).status).toBe(204);
    expect((await put(r, r.hostToken, [row(1, ada.member, device(2))])).status).toBe(409);
  });

  it("members filling their own allowance leave the host room for a key change", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    await announced(r, 0, 1);
    // Other members' rows, up to all members' allowance, as if many had handed keys over.
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      for (let i = 0; i < MEMBERS_ROWS_MAX; i++) {
        state.storage.sql.exec("INSERT INTO room_keys VALUES (0, ?, ?, 'W', 'S', 'G', 0, 0)", `user_other${i}`, device(9));
      }
    });
    expect((await put(r, ada.token, [row(1, ada.member, device(1))])).status).toBe(409);
    expect((await put(r, r.hostToken, [row(1, ada.member, device(1)), row(1, r.host, device(2))])).status).toBe(204);
  });

  it("forgets a removed member's rows, and only theirs", async () => {
    const r = await createRoom();
    const ada = await guest(r), ben = await guest(r, { name: "Ben" });
    expect((await put(r, r.hostToken, [row(1, ada.member, device(1)), row(1, ben.member, device(2))])).status).toBe(204);
    await announced(r, 1);
    expect((await put(r, ada.token, [row(1, ada.member, device(3))])).status).toBe(204);
    expect((await call(`/api/rooms/${r.room}/members/${ada.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect(what((await read(r, r.hostToken)).rows)).toEqual([`1 ${ben.member} ${device(2)} host W`]);
    expect((await read(r, ada.token)).status).toBe(403);
    // Let back in by the host, they start with nothing.
    expect((await redeem(r.room, await invite(r), ada.token)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/members/${ada.member}/admit`, { token: r.hostToken })).status).toBe(204);
    expect((await read(r, ada.token)).rows).toEqual([]);
  });

  it("a member removed while Clerk answers for their write gets no row", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    await announced(r, 1);
    await ageCache(r.room, ada.member);
    const release = holdClerk(ada.member);
    const asked = lookupOf(ada.member);
    const writing = put(r, ada.token, [row(1, ada.member, device(1))]);
    try {
      await asked;
      expect((await call(`/api/rooms/${r.room}/members/${ada.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    } finally {
      release();
    }
    expect((await writing).status).toBe(403);
    expect((await read(r, r.hostToken)).rows).toEqual([]);
  });

  it("keeps the host's epoch announcements, each once, for every admitted member to read", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const announce = (tok: string, epoch: number | string, body: unknown) =>
      call(`/api/rooms/${r.room}/epochs/${epoch}`, { method: "PUT", token: tok, body });
    expect((await announce(r.hostToken, 1, { announcement: "A1" })).status).toBe(201);
    expect((await announce(r.hostToken, 1, { announcement: "A1" })).status).toBe(204);
    const taken = await announce(r.hostToken, 1, { announcement: "B1" });
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as Msg).error).toBe("epoch_taken");
    expect((await announce(r.hostToken, 0, { announcement: "A0" })).status).toBe(201);
    expect((await announce(ada.token, 2, { announcement: "A2" })).status).toBe(403);
    for (const body of [{}, { announcement: "" }, { announcement: "x y" }, { announcement: "A".repeat(4097) }, { announcement: "A2", more: 1 }]) {
      expect((await announce(r.hostToken, 2, body)).status).toBe(400);
    }
    expect((await announce(r.hostToken, 2 ** 31, { announcement: "A2" })).status).toBe(400);
    expect((await announce(r.hostToken, "x", { announcement: "A2" })).status).toBe(404);
    expect((await call(`/api/rooms/${r.room}/epochs/1`, { method: "GET", token: r.hostToken })).status).toBe(405);
    const list = await call(`/api/rooms/${r.room}/epochs`, { method: "GET", token: ada.token });
    expect(((await list.json()) as Msg).epochs).toEqual([{ epoch: 0, announcement: "A0" }, { epoch: 1, announcement: "A1" }]);
  });

  it("refuses key-data reads and writes after the room owner deletes their account", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    expect((await put(r, r.hostToken, [row(1, ada.member, device(1))])).status).toBe(204);
    await env.DIRECTORY.get(env.DIRECTORY.idFromName(r.host)).markDeleted();
    await stub(r.room).closeItemShares(r.host);
    for (const tok of [r.hostToken, ada.token, undefined]) {
      for (const [path, method, body] of [
        ["/keys", "GET", undefined], ["/keys", "PUT", { rows: [row(1, ada.member, device(2))] }],
        ["/epochs", "GET", undefined], ["/epochs/2", "PUT", { announcement: "A2" }],
        ["/chain", "GET", undefined], ["/chain", "PUT", { rows: [] }],
        ["/chain", "DELETE", {}],
      ] as const) {
        const res = await call(`/api/rooms/${r.room}${path}`, { method, token: tok, body });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(await res.json()).toEqual({ error: "not_found" });
      }
    }
  });

  it("does not recreate an epoch when owner deletion lands while Clerk checks the write", async () => {
    const r = await createRoom();
    await ageCache(r.room, r.host);
    const release = holdClerk(r.host);
    const asked = lookupOf(r.host);
    const writing = call(`/api/rooms/${r.room}/epochs/2`, { method: "PUT", token: r.hostToken, body: { announcement: "A2" } });
    try {
      await asked;
      await env.DIRECTORY.get(env.DIRECTORY.idFromName(r.host)).markDeleted();
      await stub(r.room).closeItemShares(r.host);
    } finally { release(); }
    const res = await writing;
    expect(res.status).toBe(404);
    expect(await runInDurableObject(stub(r.room), (_, state) => state.storage.sql.exec("SELECT count(*) AS n FROM epochs").one().n)).toBe(0);
  });

  it("isn't in a control room", async () => {
    const control = await createControlRoom();
    expect((await call(`/api/rooms/${control.room}/keys`, { method: "GET", token: control.hostToken })).status).toBe(404);
    expect((await call(`/api/rooms/${control.room}/epochs/1`, { method: "PUT", token: control.hostToken, body: { announcement: "A" } })).status).toBe(404);
  });

  it("is added to a room an older relay made", async () => {
    const r = await createRoom();
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      state.storage.sql.exec("DROP TABLE room_keys");
      state.storage.sql.exec("DROP TABLE epochs");
      state.storage.sql.exec("DROP TABLE device_chain");
    });
    await runInDurableObject(stub(r.room), (relay: Room) => (relay as unknown as { upgrade(): void }).upgrade());
    expect((await read(r, r.hostToken)).rows).toEqual([]);
    expect((await call(`/api/rooms/${r.room}/epochs`, { method: "GET", token: r.hostToken })).status).toBe(200);
    expect((await call(`/api/rooms/${r.room}/chain`, { method: "GET", token: r.hostToken })).status).toBe(200);
  });

  for (const [path, body] of [["/epochs/2", { announcement: "A2" }], ["/keys", null], ["/chain", { rows: [{ member: "HOST", device: device(1), statement: "s", signature: "g", signer: "h", revoked: null }] }]] as const) it("refuses a streamed write completed after the room closes: " + path, async () => {
    const r = await createRoom();
    const text = JSON.stringify(body ?? { rows: [row(0, r.host, device(1))] }).replace("HOST", r.host);
    const send = (close: boolean) => runInDurableObject(stub(r.room), async (room: Room) => {
      let go!: ReadableStreamDefaultController<Uint8Array>;
      let consumed!: () => void;
      const reading = new Promise<void>((resolve) => { consumed = resolve; });
      const stream = new ReadableStream<Uint8Array>({
        start(c) { go = c; c.enqueue(new TextEncoder().encode(text.slice(0, 5))); },
        pull() { consumed(); },
      });
      const res = room.fetch(new Request("https://relay.test" + path, { method: "PUT", body: stream, headers: { authorization: `Bearer ${r.hostToken}`, "content-type": "application/json" } }));
      await reading;
      if (close) await room.closeItemShares(r.host);
      go.enqueue(new TextEncoder().encode(text.slice(5))); go.close();
      const out = await res;
      await out.text();
      return out.status;
    });
    expect(await send(false), "the open room accepts this streamed body").toBe(path.startsWith("/epochs") ? 201 : 204);
    expect(await send(true)).toBe(404);
    const left = await runInDurableObject(stub(r.room), (_, state) => ["room_keys", "epochs", "device_chain", "chain_revocations"].map((table) => state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n));
    expect(left).toEqual([0, 0, 0, 0]);
  });

});

describe("device chains", () => {
  const device = (n: number) => `dev${String(n).padStart(19, "0")}`;
  const row = (member: string, dev: string, revoked: string | null = null, statement = "T".repeat(300)) =>
    ({ member, device: dev, statement, signature: "G".repeat(86), signer: "S".repeat(22), revoked });
  const put = (r: Room_, tok: string, rows: unknown) => call(`/api/rooms/${r.room}/chain`, { method: "PUT", token: tok, body: { rows } });
  const read = async (r: Room_, tok: string, query = "") => {
    const res = await call(`/api/rooms/${r.room}/chain${query}`, { method: "GET", token: tok });
    return { status: res.status, rows: res.ok ? ((await res.json()) as Msg).rows as Msg[] : null };
  };
  const what = (rows: Msg[] | null) => rows?.map((x) => `${x.member} ${x.device} ${x.host ? "host" : "own"} ${x.statement.slice(0, 1)}${x.revoked ? " revoked" : ""}`);
  const error = async (res: Response) => ((await res.json()) as Msg).error;

  it("a member's old Mac adds a new one to their own chain, never to someone else's or over the host's", async () => {
    const r = await createRoom();
    const ada = await guest(r), ben = await guest(r, { name: "Ben" });
    expect((await put(r, r.hostToken, [row(ada.member, device(1)), row(ben.member, device(2))])).status).toBe(204);
    // Ada's old Mac's statement adding her new one (K3), kept for the host.
    expect((await put(r, ada.token, [row(ada.member, device(3))])).status).toBe(204);
    expect((await put(r, ada.token, [row(ada.member, device(3), null, "U".repeat(300))])).status).toBe(204);
    expect((await put(r, ada.token, [row(ben.member, device(4))])).status).toBe(403);
    const held = await put(r, ada.token, [row(ada.member, device(5)), row(ada.member, device(1), null, "U".repeat(300))]);
    expect(held.status).toBe(409);
    expect(await error(held)).toBe("row_held");
    expect(what((await read(r, ada.token)).rows)).toEqual([`${ada.member} ${device(1)} host T`, `${ada.member} ${device(3)} own U`]);
    expect((await read(r, ada.token, `?member=${ben.member}`)).status).toBe(403);
    expect(what((await read(r, r.hostToken, `?member=${ben.member}`)).rows)).toEqual([`${ben.member} ${device(2)} host T`]);
    expect((await read(r, r.hostToken)).rows!.length).toBe(3);
    // The host takes the statement over once it countersigns it.
    expect((await put(r, r.hostToken, [row(ada.member, device(3))])).status).toBe(204);
    expect(what((await read(r, ada.token)).rows)).toEqual([`${ada.member} ${device(1)} host T`, `${ada.member} ${device(3)} host T`]);
  });

  it("a member's revocation waits for the host, and one Mac's junk never takes the place of another's", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    expect((await put(r, r.hostToken, [row(ada.member, device(1))])).status).toBe(204);
    // A stolen Mac posts junk; another of Ada's posts the real one, and sends it again.
    expect((await put(r, ada.token, [row(ada.member, device(1), "Z", "U".repeat(300))])).status).toBe(204);
    for (let i = 0; i < 2; i++) expect((await put(r, ada.token, [row(ada.member, device(1), "R".repeat(200))])).status).toBe(204);
    const [held] = (await read(r, r.hostToken)).rows!;
    expect([held.statement, held.revoked, held.host]).toEqual(["T".repeat(300), null, true]);
    expect([...held.pending].sort()).toEqual(["R".repeat(200), "Z"]);
    for (const extra of ["Y", "X"]) expect((await put(r, ada.token, [row(ada.member, device(1), extra)])).status).toBe(204);
    const full = await put(r, ada.token, [row(ada.member, device(1), "W")]);
    expect(full.status).toBe(409);
    expect(await error(full)).toBe("too_many_rows");
    const nothing = await put(r, ada.token, [row(ada.member, device(9), "R".repeat(200))]);
    expect(nothing.status).toBe(409);
    expect(await error(nothing)).toBe("no_device");
  });

  it("the host settles a device's revocations: confirmed for good, or declined by name", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const decline = (tok: string, revoked: string) =>
      call(`/api/rooms/${r.room}/chain`, { method: "DELETE", token: tok, body: { member: ada.member, device: device(1), revoked } });
    expect((await put(r, r.hostToken, [row(ada.member, device(1))])).status).toBe(204);
    expect((await put(r, ada.token, [row(ada.member, device(1), "R".repeat(200))])).status).toBe(204);
    // A host write that doesn't name it leaves it waiting: one posted after the host read the row.
    expect((await put(r, r.hostToken, [row(ada.member, device(1))])).status).toBe(204);
    expect((await read(r, ada.token)).rows![0].pending).toEqual(["R".repeat(200)]);
    // Declined by name, and only by the host.
    expect((await decline(ada.token, "R".repeat(200))).status).toBe(403);
    expect((await decline(r.hostToken, "Q")).status).toBe(404);
    expect((await decline(r.hostToken, "R".repeat(200))).status).toBe(204);
    expect((await read(r, ada.token)).rows![0].pending).toEqual([]);
    // Confirmed: the host writes the revocation, and no member write changes the row after.
    expect((await put(r, ada.token, [row(ada.member, device(1), "R".repeat(200))])).status).toBe(204);
    expect((await put(r, r.hostToken, [row(ada.member, device(1), "R".repeat(200))])).status).toBe(204);
    expect(what((await read(r, ada.token)).rows)).toEqual([`${ada.member} ${device(1)} host T revoked`]);
    expect((await read(r, ada.token)).rows![0].pending).toEqual([]);
    const back = await put(r, ada.token, [row(ada.member, device(1), null, "U".repeat(300))]);
    expect(back.status).toBe(409);
    expect(await error(back)).toBe("chain_revoked");
    // The member's Mac sends the confirmed revocation again: nothing new waits.
    expect((await put(r, ada.token, [row(ada.member, device(1), "R".repeat(200))])).status).toBe(204);
    expect((await read(r, ada.token)).rows![0].pending).toEqual([]);
    // The host may still take it back, and writes its own row again later.
    expect((await put(r, r.hostToken, [row(ada.member, device(1), null, "U".repeat(300))])).status).toBe(204);
    expect(what((await read(r, ada.token)).rows)).toEqual([`${ada.member} ${device(1)} host U`]);
  });

  it("writing a row again as it is changes nothing", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    expect((await put(r, r.hostToken, [row(ada.member, device(1))])).status).toBe(204);
    expect((await put(r, ada.token, [row(ada.member, device(1))])).status).toBe(204);
    expect((await put(r, ada.token, [row(ada.member, device(2))])).status).toBe(204);
    expect((await put(r, ada.token, [row(ada.member, device(2))])).status).toBe(204);
    expect(what((await read(r, ada.token)).rows)).toEqual([`${ada.member} ${device(1)} host T`, `${ada.member} ${device(2)} own T`]);
  });

  it("holds 50 of the host's rows a member at most", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const many = Array.from({ length: CHAIN_MEMBER_MAX + 1 }, (_, i) => row(ada.member, device(i)));
    expect((await put(r, r.hostToken, many.slice(0, CHAIN_MEMBER_MAX))).status).toBe(204);
    expect((await put(r, r.hostToken, many.slice(CHAIN_MEMBER_MAX))).status).toBe(409);
    // Nor past it by countersigning a device Ada's Mac added.
    expect((await put(r, ada.token, many.slice(CHAIN_MEMBER_MAX))).status).toBe(204);
    const countersigned = await put(r, r.hostToken, many.slice(CHAIN_MEMBER_MAX));
    expect(countersigned.status).toBe(409);
    expect(await error(countersigned)).toBe("too_many_rows");
    // At its limit, the host still confirms a revocation and changes a row it holds.
    expect((await put(r, r.hostToken, [row(ada.member, device(0), "R".repeat(200))])).status).toBe(204);
    // Ada's own row stays hers, and the host still confirms its revocation.
    expect((await put(r, r.hostToken, [row(ada.member, device(CHAIN_MEMBER_MAX), "R".repeat(200))])).status).toBe(204);
    expect((await put(r, r.hostToken, [row(ada.member, device(1), null, "U".repeat(300))])).status).toBe(204);
  });
  it("a member's own rows never keep out the host's", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const mine = Array.from({ length: CHAIN_MEMBER_MAX }, (_, i) => row(ada.member, device(i)));
    expect((await put(r, ada.token, mine)).status).toBe(204);
    expect((await put(r, ada.token, [row(ada.member, device(99))])).status).toBe(409);
    expect((await put(r, r.hostToken, [row(ada.member, device(99))])).status).toBe(204);
  });

  it("is closed to anyone the host hasn't admitted", async () => {
    const r = await createRoom();
    const waiting = await guest(r, { admit: false });
    const stranger = await token(seat(r.org, "Eve"));
    for (const tok of [waiting.token, stranger]) {
      expect((await read(r, tok)).status).toBe(403);
      expect((await put(r, tok, [row(waiting.member, device(1))])).status).toBe(403);
    }
    expect((await call(`/api/rooms/${r.room}/chain`, { method: "GET" })).status).toBe(401);
    const refused = await put(r, r.hostToken, [row(waiting.member, device(1))]);
    expect(refused.status).toBe(409);
    expect(await error(refused)).toBe("no_member");
  });

  it("refuses a malformed write whole, and a chain past its size", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const good = row(ada.member, device(1));
    for (const rows of [
      [], [{ ...good, device: "short" }], [{ ...good, member: "org_1" }], [{ ...good, statement: "T".repeat(4097) }],
      [{ ...good, statement: "x y" }], [{ ...good, revoked: "" }], [{ ...good, revoked: 1 }], [{ ...good, more: 1 }],
      [good, good],
    ]) {
      expect((await put(r, ada.token, rows)).status).toBe(400);
    }
    expect((await call(`/api/rooms/${r.room}/chain`, { method: "POST", token: ada.token, body: { rows: [good] } })).status).toBe(405);
    expect((await call(`/api/rooms/${r.room}/chain?member=org_1`, { method: "GET", token: r.hostToken })).status).toBe(400);
    const many = Array.from({ length: CHAIN_MEMBER_MAX + 1 }, (_, i) => row(ada.member, device(i)));
    const over = await put(r, ada.token, many);
    expect(over.status).toBe(409);
    expect(await error(over)).toBe("too_many_rows");
    expect((await read(r, ada.token)).rows).toEqual([]);
    expect((await put(r, ada.token, many.slice(1))).status).toBe(204);
  });

  it("forgets a removed member's chain, and only theirs", async () => {
    const r = await createRoom();
    const ada = await guest(r), ben = await guest(r, { name: "Ben" });
    expect((await put(r, ada.token, [row(ada.member, device(1))])).status).toBe(204);
    expect((await put(r, r.hostToken, [row(ada.member, device(2)), row(ben.member, device(3))])).status).toBe(204);
    expect((await call(`/api/rooms/${r.room}/members/${ada.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect(what((await read(r, r.hostToken)).rows)).toEqual([`${ben.member} ${device(3)} host T`]);
  });

  it("holds 2,000 member rows a room at most, counting only people still in it", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      for (let m = 0; m < 50; m++) state.storage.sql.exec("INSERT INTO members (id, admitted, created) VALUES (?, 1, 0)", `user_other${m}`);
      // One past the limit, as when someone who left comes back.
      for (let i = 0; i <= CHAIN_ROOM_MAX; i++) {
        state.storage.sql.exec("INSERT INTO device_chain VALUES (?, ?, 'T', 'G', 'S', NULL, 0, 0)", `user_other${i % 50}`, device(i));
      }
    });
    const over = await put(r, ada.token, [row(ada.member, device(1))]);
    expect(over.status).toBe(409);
    expect(await error(over)).toBe("too_many_rows");
    // Members' rows filled it, not the host's.
    expect((await put(r, r.hostToken, [row(ada.member, device(1))])).status).toBe(204);
    // Past the limit, a write that adds no row still goes through: Ada's revocation of a row.
    expect((await put(r, ada.token, [row(ada.member, device(1), "R".repeat(200))])).status).toBe(204);
    // A chain kept for someone who left counts again only once they are back.
    await runInDurableObject(stub(r.room), (_: Room, state) => {
      state.storage.sql.exec("DELETE FROM members WHERE id IN ('user_other0', 'user_other1')");
    });
    expect((await put(r, ada.token, [row(ada.member, device(2))])).status).toBe(204);
  });
  it("isn't in a control room", async () => {
    const control = await createControlRoom();
    expect((await call(`/api/rooms/${control.room}/chain`, { method: "GET", token: control.hostToken })).status).toBe(404);
  });
});

describe("asking to join a project from a shared item", () => {
  const share = "d".repeat(32);
  async function project() {
    const org = newOrg(), host = seat(org, "Owner", "org:admin"), hostToken = await token(host);
    const made = await call("/api/rooms", { token: hostToken, body: { org, guest_scope: "project" }, from: `198.18.9.${++ip % 250}` });
    expect(made.status).toBe(201);
    const r = { room: (await made.json() as Msg).room as string, org, host, hostToken };
    expect((await call(`/api/rooms/${r.room}/shares/${share}`, { token: hostToken, body: { visibility: "anyone", level: "floor", sealed: "A".repeat(40) } })).status).toBe(201);
    return r;
  }
  // A fresh client address per ask keeps the real per-address limit out of the way.
  const ask = (r: Room_, tok?: string, method = "POST", item = share) =>
    call(`/api/rooms/${r.room}/shares/${item}/join`, { method, token: tok, from: `198.18.10.${++ip % 250}` });
  const requests = async (r: Room_) => {
    const res = await call(`/api/rooms/${r.room}/join-requests`, { method: "GET", token: r.hostToken });
    expect(res.status).toBe(200);
    return (await res.json() as Msg).requests as Msg[];
  };
  const mark = (r: Room_, member: string, status: string, tok = r.hostToken) =>
    call(`/api/rooms/${r.room}/join-requests/${member}`, { method: "PATCH", token: tok, body: { status } });
  const stranger = async (name = "Sam") => {
    const member = seat(newOrg(), name);
    return { member, token: await token(member) };
  };

  it("records one request per signed-in account, named by Clerk, for the host alone to read", async () => {
    const r = await project();
    const sam = await stranger();
    expect((await ask(r)).status).toBe(401);
    expect(await (await ask(r, sam.token, "GET")).json()).toEqual({ status: "none" });
    const asked = await ask(r, sam.token);
    expect(asked.status).toBe(201);
    expect(await asked.json()).toEqual({ status: "requested" });
    expect((await ask(r, sam.token)).status).toBe(200);
    expect(await (await ask(r, sam.token, "GET")).json()).toEqual({ status: "requested" });
    expect(await requests(r)).toEqual([
      expect.objectContaining({ member: sam.member, name: "Sam Lovelace", email: "sam@example.com", share, status: "open", returning: false }),
    ]);
    expect((await call(`/api/rooms/${r.room}/join-requests`, { method: "GET", token: sam.token })).status).toBe(403);
    expect((await mark(r, sam.member, "dismissed", sam.token)).status).toBe(403);
  });

  it("takes the ask from the shared item page's browser session, on this relay's sign-in origin only", async () => {
    const r = await project();
    const sam = await stranger();
    const origin = "https://relay-staging.yoke.is";
    const session = async (azp = origin) =>
      new SignJWT({ sid: "sess_jointest", azp })
        .setProtectedHeader({ alg: "RS256", typ: "JWT" }).setSubject(sam.member)
        .setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await signingKey);
    const page = async (method: string, at = origin, azp = origin) =>
      SELF.fetch(`${at}/api/rooms/${r.room}/shares/${share}/join`, {
        method, headers: { authorization: `Bearer ${await session(azp)}`, "cf-connecting-ip": `198.18.11.${++ip % 250}` },
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await page("GET")).json()).toEqual({ status: "none" });
    // A session made for another site, or sent to another address, isn't taken.
    expect((await page("POST", origin, BASE)).status).toBe(401);
    expect((await page("POST", BASE)).status).toBe(401);
    expect(await requests(r)).toEqual([]);
    const asked = await page("POST");
    expect(asked.status).toBe(201);
    expect(await (await page("GET")).json()).toEqual({ status: "requested" });
    expect(await requests(r)).toEqual([expect.objectContaining({ member: sam.member, name: "Sam Lovelace", share, status: "open" })]);
    warn.mockRestore();
  });

  it("is not an invite: asking adds no member, opens no socket and reads no members-only item", async () => {
    const r = await project();
    const sam = await stranger();
    const secret = "e".repeat(32);
    expect((await call(`/api/rooms/${r.room}/shares/${secret}`, { token: r.hostToken, body: { visibility: "members", sealed: "B".repeat(40) } })).status).toBe(201);
    expect((await ask(r, sam.token)).status).toBe(201);
    const list = await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken });
    expect((await list.json() as Msg).members).toEqual([]);
    expect((await call(`/api/rooms/${r.room}/shares/${secret}`, { method: "GET", token: sam.token })).status).toBe(403);
    const socket = await connect(r.room);
    socket.send({ type: "auth", token: sam.token });
    expect(await socket.closed).toBe(4001);
  });

  it("needs a live share: an unknown or revoked one takes no request", async () => {
    const r = await project();
    const sam = await stranger();
    expect((await ask(r, sam.token, "POST", "f".repeat(32))).status).toBe(404);
    expect((await call(`/api/rooms/${r.room}/shares/${share}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await ask(r, sam.token)).status).toBe(404);
    expect(await requests(r)).toEqual([]);
  });

  it("tells the host and members apart from strangers", async () => {
    const r = await project();
    expect((await ask(r, r.hostToken)).status).toBe(409);
    const ada = await stranger("Ada");
    expect((await redeem(r.room, await invite(r), ada.token)).status).toBe(201);
    expect(await (await ask(r, ada.token, "GET")).json()).toEqual({ status: "waiting" });
    expect((await ask(r, ada.token)).status).toBe(409);
    expect((await call(`/api/rooms/${r.room}/members/${ada.member}/admit`, { token: r.hostToken })).status).toBe(204);
    expect(await (await ask(r, ada.token, "GET")).json()).toEqual({ status: "member" });
    expect(await requests(r)).toEqual([]);
  });

  it("a dismissed request stays dismissed when asked again, never says so, and comes back on undo", async () => {
    const r = await project();
    const sam = await stranger();
    expect((await ask(r, sam.token)).status).toBe(201);
    expect((await mark(r, sam.member, "dismissed")).status).toBe(204);
    expect((await ask(r, sam.token)).status).toBe(200);
    expect(await (await ask(r, sam.token, "GET")).json()).toEqual({ status: "requested" });
    expect(await requests(r)).toEqual([expect.objectContaining({ member: sam.member, status: "dismissed" })]);
    expect((await mark(r, sam.member, "open")).status).toBe(204);
    expect(await requests(r)).toEqual([expect.objectContaining({ member: sam.member, status: "open" })]);
    expect((await mark(r, sam.member, "invited")).status).toBe(204);
    expect((await mark(r, sam.member, "admitted")).status).toBe(400);
    expect((await mark(r, seat(newOrg(), "Nobody"), "open")).status).toBe(404);
  });

  it("ends when the requester joins through an invite", async () => {
    const r = await project();
    const sam = await stranger();
    expect((await ask(r, sam.token)).status).toBe(201);
    expect((await mark(r, sam.member, "invited")).status).toBe(204);
    expect((await redeem(r.room, await invite(r, "viewer"), sam.token)).status).toBe(201);
    expect(await requests(r)).toEqual([]);
  });

  it("holds at most JOIN_REQUESTS_MAX open requests; an existing one can still ask again", async () => {
    const r = await project();
    const first = await stranger("First");
    expect((await ask(r, first.token)).status).toBe(201);
    await runInDurableObject(stub(r.room), (_, state) => {
      for (let i = 1; i < JOIN_REQUESTS_MAX; i++)
        state.storage.sql.exec("INSERT INTO join_requests (id, name, email, photo, share, status, created) VALUES (?, 'x', 'x@example.com', NULL, ?, 'open', ?)", `user_fill${i}`, share, Date.now());
    });
    const late = await stranger("Late");
    const refused = await ask(r, late.token);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "requests_full" });
    expect((await ask(r, first.token)).status).toBe(200);
    expect((await mark(r, first.member, "dismissed")).status).toBe(204);
    expect((await ask(r, late.token)).status).toBe(201);
  });

  it("in a team room, only the team's people may ask", async () => {
    const r = await createRoom();
    expect((await call(`/api/rooms/${r.room}/shares/${share}`, { token: r.hostToken, body: { visibility: "anyone", level: "floor", sealed: "A".repeat(40) } })).status).toBe(201);
    const outsider = await stranger();
    expect((await ask(r, outsider.token)).status).toBe(403);
    const teammate = await token(seat(r.org, "Tess"));
    expect((await ask(r, teammate)).status).toBe(201);
  });

  it("reads where someone stands without asking Clerk", async () => {
    const r = await project();
    const sam = await stranger();
    const before = clerk.calls;
    expect(await (await ask(r, sam.token, "GET")).json()).toEqual({ status: "none" });
    expect(clerk.calls).toBe(before);
  });

  it("reopening a request counts against the cap like a new ask", async () => {
    const r = await project();
    const sam = await stranger();
    expect((await ask(r, sam.token)).status).toBe(201);
    expect((await mark(r, sam.member, "dismissed")).status).toBe(204);
    await runInDurableObject(stub(r.room), (_, state) => {
      for (let i = 0; i < JOIN_REQUESTS_MAX; i++)
        state.storage.sql.exec("INSERT INTO join_requests (id, name, email, photo, share, status, created) VALUES (?, 'x', 'x@example.com', NULL, ?, 'open', ?)", `user_fill${i}`, share, Date.now());
    });
    const refused = await mark(r, sam.member, "open");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "requests_full" });
    expect((await mark(r, "user_fill0", "open")).status).toBe(204);
    expect((await mark(r, sam.member, "invited")).status).toBe(204);
  });

  it("refreshes the asker's name on a second ask, marks someone the host removed, and refuses a bad answer", async () => {
    const r = await project();
    const own = newOrg(), id = seat(own, "Sam"), jwt = await token(id);
    expect((await ask(r, jwt)).status).toBe(201);
    clerk.orgs.get(own)!.get(id)!.first = "Samuel";
    expect((await ask(r, jwt)).status).toBe(200);
    expect(await requests(r)).toEqual([expect.objectContaining({ member: id, name: "Samuel Lovelace", returning: false })]);
    await runInDurableObject(stub(r.room), (_, state) => {
      state.storage.sql.exec("INSERT INTO removed (id) VALUES (?)", id);
    });
    expect(await requests(r)).toEqual([expect.objectContaining({ member: id, returning: true })]);
    const garbled = await SELF.fetch(`${BASE}/api/rooms/${r.room}/join-requests/${id}`, {
      method: "PATCH", headers: { authorization: `Bearer ${r.hostToken}`, "content-type": "application/json" }, body: "{not json",
    });
    expect(garbled.status).toBe(400);
    expect((await mark(r, id, "")).status).toBe(400);
    expect(await requests(r)).toEqual([expect.objectContaining({ member: id, status: "open" })]);
  });

  it("limits asks per address before the room is reached", async () => {
    const r = await project();
    const sam = await stranger();
    const limit = vi.fn(async () => ({ success: false }));
    const limited: Env = { ...(env as unknown as Env), ROOMS_RL: { limit } };
    const refused = await worker.fetch(new Request(`${BASE}/api/rooms/${r.room}/shares/${share}/join`, {
      method: "POST", headers: { authorization: `Bearer ${sam.token}`, "cf-connecting-ip": "198.18.9.1" },
    }), limited);
    expect(refused.status).toBe(429);
    expect(limit.mock.calls).toEqual([[{ key: "join:198.18.9.1" }]]);
    expect(await requests(r)).toEqual([]);
    const read = await worker.fetch(new Request(`${BASE}/api/rooms/${r.room}/shares/${share}/join`, {
      headers: { authorization: `Bearer ${sam.token}` },
    }), limited);
    expect(read.status).toBe(200);
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it("forgets requests left untouched past INVITE_KEEP_MS", async () => {
    const r = await project();
    const sam = await stranger();
    expect((await ask(r, sam.token)).status).toBe(201);
    await runInDurableObject(stub(r.room), async (room: Room, state) => {
      state.storage.sql.exec("UPDATE join_requests SET created = ?", Date.now() - INVITE_KEEP_MS - 1);
      await room.alarm();
    });
    expect(await requests(r)).toEqual([]);
  });
});

describe("a member asking to get back in", () => {
  const back = (r: Room_, tok?: string, method = "POST", body?: unknown) =>
    call(`/api/rooms/${r.room}/back-in`, { method, token: tok, from: `198.18.12.${++ip % 250}`, ...(body !== undefined && { body }) });
  const requests = async (r: Room_) =>
    (await (await call(`/api/rooms/${r.room}/join-requests`, { method: "GET", token: r.hostToken })).json() as Msg).requests as Msg[];
  const roles = async (r: Room_) =>
    ((await (await call(`/api/rooms/${r.room}/members`, { method: "GET", token: r.hostToken })).json() as Msg).members as Msg[]).map((m) => [m.id, m.role, m.admitted]);

  it.each(["team", "project"])("records it for the host, marked as theirs, and changes nothing about them, in a %s room", async (scope) => {
    const r = await createRoom();
    if (scope === "project") await runInDurableObject(stub(r.room), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('guest_scope', 'project')");
    });
    const ada = await guest(r, { access: "collaborator" });
    expect(await (await back(r, ada.token, "GET")).json()).toEqual({ status: "none" });
    const was = await roles(r);
    // What they send is not read: not a role, not who they are.
    const asked = await back(r, ada.token, "POST", { role: "owner", member: r.host });
    expect(asked.status).toBe(201);
    expect(await asked.json()).toEqual({ status: "requested" });
    expect((await back(r, ada.token)).status).toBe(200);
    expect(await (await back(r, ada.token, "GET")).json()).toEqual({ status: "requested" });
    const listed = await requests(r);
    expect(listed).toEqual([expect.objectContaining({ member: ada.member, name: "Ada Lovelace", email: "ada@example.com", status: "open", returning: false, back: true })]);
    expect(listed[0]).not.toHaveProperty("role");
    expect(await roles(r)).toEqual(was);
  });

  it("is for members the host let in, and nobody else", async () => {
    const r = await createRoom();
    expect((await back(r)).status).toBe(401);
    const teammate = await token(seat(r.org, "Tess"));
    const outsider = await token(seat(newOrg(), "Sam"));
    for (const tok of [teammate, outsider]) for (const method of ["GET", "POST"]) {
      const refused = await back(r, tok, method);
      expect([refused.status, await refused.json()]).toEqual([403, { error: "not_member" }]);
    }
    const waiting = await guest(r, { admit: false });
    expect(await (await back(r, waiting.token)).json()).toEqual({ error: "waiting" });
    expect(await (await back(r, r.hostToken)).json()).toEqual({ error: "is_host" });
    expect(await requests(r)).toEqual([]);
  });

  it("goes when they are removed, and someone removed can't ask", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    expect((await back(r, ada.token)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/members/${ada.member}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect(await requests(r)).toEqual([]);
    expect((await back(r, ada.token)).status).toBe(403);
    expect(await requests(r)).toEqual([]);
  });

  it("goes when they leave", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    expect((await back(r, ada.token)).status).toBe(201);
    expect((await call(`/api/rooms/${r.room}/leave`, { token: ada.token })).status).toBe(204);
    expect(await requests(r)).toEqual([]);
  });

  it("stays when a leave names a join they have since replaced", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const join = async () => (await (await redeem(r.room, await invite(r), ada.token)).json() as Msg).membership;
    const [earlier, now] = [await join(), await join()];
    expect((await back(r, ada.token)).status).toBe(201);
    const leave = (membership: unknown) => call(`/api/rooms/${r.room}/leave`, { token: ada.token, body: { membership } });
    expect((await leave(earlier)).status).toBe(409);
    expect(await requests(r)).toHaveLength(1);
    expect((await leave(now)).status).toBe(204);
    expect(await requests(r)).toEqual([]);
  });

  it("goes once they use an invite in the role they had, which leaves them let in", async () => {
    const r = await createRoom();
    const ada = await guest(r, { access: "collaborator" });
    expect((await back(r, ada.token)).status).toBe(201);
    const used = await redeem(r.room, await invite(r, "collaborator"), ada.token);
    expect(used.status).toBe(201);
    expect(await used.json()).toMatchObject({ role: "collaborator", admitted: true });
    expect(await requests(r)).toEqual([]);
    expect(await (await back(r, ada.token, "GET")).json()).toEqual({ status: "none" });
  });

  it("counts against the cap on open requests", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    await runInDurableObject(stub(r.room), (_, state) => {
      for (let i = 0; i < JOIN_REQUESTS_MAX; i++)
        state.storage.sql.exec("INSERT INTO join_requests (id, name, email, photo, share, status, created) VALUES (?, 'x', 'x@example.com', NULL, 's', 'open', ?)", `user_fill${i}`, Date.now());
    });
    const refused = await back(r, ada.token);
    expect([refused.status, await refused.json()]).toEqual([429, { error: "requests_full" }]);
  });

  it("isn't needed in a project on the server, which opens with a sign-in alone", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    await runInDurableObject(stub(r.room), (_, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('tasks_on_server', '1')");
    });
    const refused = await back(r, ada.token);
    expect([refused.status, await refused.json()]).toEqual([409, { error: "tasks_on_server" }]);
  });

  it("shares the budget of asks per address", async () => {
    const r = await createRoom();
    const ada = await guest(r);
    const limit = vi.fn(async () => ({ success: false }));
    const refused = await worker.fetch(new Request(`${BASE}/api/rooms/${r.room}/back-in`, {
      method: "POST", headers: { authorization: `Bearer ${ada.token}`, "cf-connecting-ip": "198.18.9.2" },
    }), { ...(env as unknown as Env), ROOMS_RL: { limit } });
    expect(refused.status).toBe(429);
    expect(limit.mock.calls).toEqual([[{ key: "join:198.18.9.2" }]]);
    expect(await requests(r)).toEqual([]);
  });
});

describe("replying from a shared item page", () => {
  const share = "e".repeat(32);
  const sealedReply = "C".repeat(60);
  const reply = (r: Room_, tok?: string, body: unknown = { id: "reply-0000000001", sealed: sealedReply }, item = share) =>
    call(`/api/rooms/${r.room}/shares/${item}/reply`, { token: tok, body });
  async function shared(visibility: "anyone" | "members" = "anyone") {
    const r = await createRoom();
    expect((await call(`/api/rooms/${r.room}/shares/${share}`, { token: r.hostToken, body: { visibility, level: "floor", sealed: "A".repeat(40) } })).status).toBe(201);
    return r;
  }
  /** A socket signed in, past what the room replays to it. The host's is an app that reads page replies,
   *  unless `older`. */
  async function live(r: Room_, tok: string, older = false) {
    const c = await connect(r.room);
    c.send({ type: "auth", token: tok, ...(tok === r.hostToken && !older && { shareReplies: true }) });
    expect((await c.next()).type).toBe("hello");
    for (;;) {
      try { await c.next(300); } catch { return c; }
    }
  }

  it("passes an admitted member's sealed reply to the host's app alone, from the member Clerk signed in", async () => {
    const r = await shared();
    const ada = await guest(r);
    const bo = await guest(r, { name: "Bo" });
    const host = await live(r, r.hostToken);
    const other = await live(r, bo.token);
    const posted = await reply(r, ada.token);
    expect(posted.status).toBe(202);
    expect(posted.headers.get("cache-control")).toBe("no-store");
    const frame = await host.next();
    expect(frame).toMatchObject({ type: "share-reply", from: ada.member });
    expect(frame.device).toBeUndefined();
    expect(JSON.parse(frame.body as string)).toEqual({ share, id: "reply-0000000001", sealed: sealedReply });
    await other.quiet();
    // The host's own reply from the page reaches its app too.
    expect((await reply(r, r.hostToken, { id: "reply-0000000002", sealed: sealedReply })).status).toBe(202);
    expect(await host.next()).toMatchObject({ type: "share-reply", from: r.host });

    // The shared item page signs in with a browser session on the relay's own origin.
    const origin = "https://relay-staging.yoke.is";
    const session = async (azp: string) => `Bearer ${await new SignJWT({ sid: "sess_replytest", azp })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" }).setSubject(ada.member)
      .setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await signingKey)}`;
    const browser = async (azp: string, at = origin) => SELF.fetch(`${at}/api/rooms/${r.room}/shares/${share}/reply`, {
      method: "POST", headers: { authorization: await session(azp), "content-type": "application/json" },
      body: JSON.stringify({ id: "reply-0000000003", sealed: sealedReply }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await browser(origin)).status).toBe(202);
    expect(await host.next()).toMatchObject({ type: "share-reply", from: ada.member });
    expect((await browser(BASE)).status).toBe(401);
    expect((await browser(origin, BASE)).status).toBe(401);
    warn.mockRestore();
    await host.quiet();
  });

  it("refuses anyone who can't post in the project, and a reply to a link that isn't live", async () => {
    const r = await shared();
    const waiting = await guest(r, { admit: false });
    const viewer = await guest(r, { name: "Vi", access: "viewer" });
    const outsider = await token(seat(newOrg(), "Sam"));
    expect((await reply(r)).status).toBe(401);
    expect((await reply(r, outsider)).status).toBe(403);
    expect((await reply(r, waiting.token)).status).toBe(403);
    const refused = await reply(r, viewer.token);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "viewer" });
    const ada = await guest(r);
    expect((await reply(r, ada.token, undefined, "f".repeat(32))).status).toBe(404);
    for (const body of [{ id: "x", sealed: sealedReply }, { id: "reply-0000000001", sealed: "not base64!" }, { id: "reply-0000000001", sealed: sealedReply, text: "plain" }, { id: "reply-0000000001", sealed: "C".repeat(13_000) }]) {
      expect((await reply(r, ada.token, body)).status).toBe(400);
    }
    expect((await call(`/api/rooms/${r.room}/shares/${share}`, { method: "DELETE", token: r.hostToken })).status).toBe(204);
    expect((await reply(r, ada.token)).status).toBe(404);
    await runInDurableObject(stub(r.room), (_, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM frames WHERE json_extract(frame, '$.type') = 'share-reply'").one()).toEqual({ n: 0 });
    });
  });

  it("is refused in a room the host's app has never opened, such as one kept only for links", async () => {
    const r = await shared();
    const ada = await guest(r);
    const refused = await reply(r, ada.token);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "no_host_app" });
    expect((await reply(r, r.hostToken)).status).toBe(409);
    // The host's phone isn't the host's app: it can't post a reply in the chat.
    const phone = await connect(r.room);
    phone.send({ type: "auth", token: r.hostToken, device: "remote" });
    expect((await phone.next()).type).toBe("hello");
    expect((await reply(r, ada.token)).status).toBe(409);
    await runInDurableObject(stub(r.room), (_, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM frames WHERE json_extract(frame, '$.type') = 'share-reply'").one()).toEqual({ n: 0 });
    });
    // A host app that doesn't post page replies doesn't count either.
    const older = await live(r, r.hostToken, true);
    expect((await reply(r, ada.token)).status).toBe(409);
    older.ws.close();
    const host = await live(r, r.hostToken);
    expect((await reply(r, ada.token)).status).toBe(202);
    // It stays marked while the host's app is away: the reply waits for it.
    host.ws.close();
    await live(r, ada.token);
    expect((await reply(r, ada.token, { id: "reply-0000000009", sealed: sealedReply })).status).toBe(202);
  });

  it("can't be sent over a socket, by a member or the host, so only the checked route makes one", async () => {
    const r = await shared();
    const ada = await guest(r);
    for (const tok of [ada.token, r.hostToken]) {
      const socket = await live(r, tok);
      socket.send({ type: "share-reply", body: JSON.stringify({ share, id: "reply-0000000001", sealed: sealedReply }) });
      expect(await socket.next()).toMatchObject({ type: "error", error: "relay_only" });
    }
  });
});
