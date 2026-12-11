import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";
import { AUTH_TIMEOUT_MS, BACKLOG_MAX, BACKLOG_MS, HELD_MAX, Room } from "../src/room";

const BASE = "https://relay.test";
type Msg = Record<string, any>;

async function call(path: string, { method = "POST", token, body }: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return SELF.fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

let ip = 0;
async function createRoom(): Promise<{ room: string; hostToken: string }> {
  // A fresh client address per room keeps the real per-IP rate limit out of the way.
  const res = await SELF.fetch(`${BASE}/api/rooms`, { method: "POST", headers: { "cf-connecting-ip": `198.51.100.${++ip}` } });
  expect(res.status).toBe(201);
  return res.json();
}

async function invite(room: string, hostToken: string): Promise<string> {
  const res = await call(`/api/rooms/${room}/invites`, { token: hostToken });
  expect(res.status).toBe(201);
  return ((await res.json()) as Msg).secret;
}

async function redeem(room: string, secret: string, name = "Ada") {
  return call(`/api/rooms/${room}/redeem`, { body: { invite: secret, name } });
}

async function guest(room: string, hostToken: string, { admit = true, name = "Ada" } = {}) {
  const res = await redeem(room, await invite(room, hostToken), name);
  expect(res.status).toBe(201);
  const g = (await res.json()) as { member: string; token: string };
  if (admit) expect((await call(`/api/rooms/${room}/members/${g.member}/admit`, { token: hostToken })).status).toBe(204);
  return g;
}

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

async function authed(room: string, token: string, since?: number): Promise<Client> {
  const c = await connect(room);
  c.send({ type: "auth", token, since });
  const hello = await c.next();
  expect(hello.type).toBe("hello");
  return c;
}

describe("rooms", () => {
  it("creates a room with a host token; only POST", async () => {
    const { room, hostToken } = await createRoom();
    expect(room).toMatch(/^[0-9a-f]{32}$/);
    expect(hostToken.length).toBeGreaterThanOrEqual(43);
    expect((await call("/api/rooms", { method: "GET" })).status).toBe(405);
  });

  it("rate-limits room creation", async () => {
    let n = 0;
    const limited: Env = { ...(env as unknown as Env), ROOMS_RL: { limit: async () => ({ success: ++n <= 1 }) } };
    const req = () => new Request(`${BASE}/api/rooms`, { method: "POST" });
    expect((await worker.fetch(req(), limited)).status).toBe(201);
    expect((await worker.fetch(req(), limited)).status).toBe(429);
  });

  it("an unknown room is 404", async () => {
    expect((await call(`/api/rooms/${"0".repeat(32)}/invites`, { token: "x" })).status).toBe(404);
    expect((await call(`/api/rooms/not-a-room/invites`)).status).toBe(404);
  });

  it("a request for a room that doesn't exist creates no storage", async () => {
    const id = "f".repeat(32);
    expect((await call(`/api/rooms/${id}/redeem`, { body: { invite: "x", name: "A" } })).status).toBe(404);
    const tables = await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(id)), (_: Room, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master").toArray(),
    );
    expect(tables).toEqual([]);
  });

  it("stores tokens and invites hashed", async () => {
    const { room, hostToken } = await createRoom();
    const secret = await invite(room, hostToken);
    const g = (await (await redeem(room, secret)).json()) as Msg;
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    const dump = await runInDurableObject(stub, (_: Room, state) =>
      JSON.stringify([
        state.storage.sql.exec("SELECT * FROM meta").toArray(),
        state.storage.sql.exec("SELECT * FROM invites").toArray(),
        state.storage.sql.exec("SELECT * FROM members").toArray(),
      ]),
    );
    for (const s of [hostToken, secret, g.token]) expect(dump).not.toContain(s);
  });
});

describe("invites", () => {
  it("redeems once; a second redeem fails", async () => {
    const { room, hostToken } = await createRoom();
    const secret = await invite(room, hostToken);
    const first = await redeem(room, secret);
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ member: expect.stringMatching(/^m_[0-9a-f]{16}$/), name: "Ada" });
    expect((await redeem(room, secret, "Eve")).status).toBe(403);
  });

  it("an expired invite fails", async () => {
    const { room, hostToken } = await createRoom();
    const secret = await invite(room, hostToken);
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), (_: Room, state) => {
      state.storage.sql.exec("UPDATE invites SET expires = ?", Date.now() - 1);
    });
    expect((await redeem(room, secret)).status).toBe(410);
  });

  it("expires in 7 days and can be revoked", async () => {
    const { room, hostToken } = await createRoom();
    const res = (await (await call(`/api/rooms/${room}/invites`, { token: hostToken })).json()) as Msg;
    expect(res.expires - Date.now()).toBeGreaterThan(7 * 86400_000 - 60_000);
    expect(res.expires - Date.now()).toBeLessThanOrEqual(7 * 86400_000);
    expect((await call(`/api/rooms/${room}/invites/${res.id}`, { method: "DELETE", token: hostToken })).status).toBe(204);
    expect((await redeem(room, res.secret)).status).toBe(403);
  });

  it("rejects display names with newlines, brackets or over 40 characters", async () => {
    const { room, hostToken } = await createRoom();
    for (const name of ["a\nb", "[host]", "<b>", "x".repeat(41), "  ", 7]) {
      expect((await redeem(room, await invite(room, hostToken), name as string)).status).toBe(400);
    }
    expect((await redeem(room, await invite(room, hostToken), "é".repeat(40))).status).toBe(201);
  });
});

describe("host-only routes", () => {
  it("a guest token can't call invite, revoke, admit or members; no token is 401", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken, { admit: false });
    const routes: [string, string][] = [
      ["POST", "/invites"],
      ["POST", `/members/${g.member}/admit`],
      ["DELETE", `/members/${g.member}`],
      ["GET", "/members"],
    ];
    for (const [method, path] of routes) {
      expect((await call(`/api/rooms/${room}${path}`, { method, token: g.token })).status).toBe(403);
      expect((await call(`/api/rooms/${room}${path}`, { method })).status).toBe(401);
      expect((await call(`/api/rooms/${room}${path}`, { method, token: "forged" })).status).toBe(401);
    }
    const members = (await (await call(`/api/rooms/${room}/members`, { method: "GET", token: hostToken })).json()) as Msg;
    expect(members.members).toMatchObject([{ id: g.member, name: "Ada", admitted: false }]);
  });

  it("the host token of one room is nothing in another", async () => {
    const a = await createRoom();
    const b = await createRoom();
    expect((await call(`/api/rooms/${b.room}/invites`, { token: a.hostToken })).status).toBe(401);
  });
});

describe("sockets", () => {
  it("rejects a bad token", async () => {
    const { room } = await createRoom();
    const c = await connect(room);
    c.send({ type: "auth", token: "nope" });
    expect(await c.closed).toBe(4001);
  });

  it("a frame before auth closes the socket", async () => {
    const { room } = await createRoom();
    const c = await connect(room);
    c.send({ type: "send", body: "x" });
    expect(await c.closed).toBe(4001);
  });

  it(`closes a socket that sends no auth frame in time (${AUTH_TIMEOUT_MS} ms in production)`, async () => {
    expect(AUTH_TIMEOUT_MS).toBe(5000);
    const { room, hostToken } = await createRoom();
    const idle = await connect(room);
    const host = await authed(room, hostToken);
    const t0 = Date.now();
    expect(await idle.closed).toBe(4001);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    expect(Date.now() - t0).toBeLessThan(2000);
    // The authenticated socket is still open and working.
    const g = await guest(room, hostToken);
    const gc = await authed(room, g.token);
    host.send({ type: "event", body: "still here" });
    expect((await gc.next()).body).toBe("still here");
  });

  it("fans out to the other socket and stamps `from` from the socket, overwriting a forged one", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken);
    const host = await authed(room, hostToken, 1);
    const gc = await authed(room, g.token);

    gc.send({ v: 1, type: "send", from: "host", seq: 999, body: "c2VhbGVk" });
    expect(await host.next()).toEqual({ v: 1, seq: 2, from: g.member, type: "send", body: "c2VhbGVk" });
    await gc.quiet();

    host.send({ v: 1, type: "event", from: g.member, body: "ZXZlbnQ=" });
    expect(await gc.next()).toEqual({ v: 1, seq: 3, from: "host", type: "event", body: "ZXZlbnQ=" });
    await host.quiet();
  });

  it("a guest can't send host frame types, and `send` reaches only the host", async () => {
    const { room, hostToken } = await createRoom();
    const a = await guest(room, hostToken, { name: "Ada" });
    const b = await guest(room, hostToken, { name: "Bo" });
    const host = await authed(room, hostToken, 2);
    const ac = await authed(room, a.token);
    const bc = await authed(room, b.token);
    for (const type of ["event", "beads", "agents", "ack"]) {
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

  it("holds an un-admitted member until the host admits them", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken, { admit: false });
    const host = await authed(room, hostToken, 1);
    host.send({ type: "event", body: "before" });

    const gc = await connect(room);
    gc.send({ type: "auth", token: g.token });
    expect(await gc.next()).toMatchObject({ type: "hello", member: g.member, role: "guest", admitted: false });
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
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken);
    const host = await authed(room, hostToken, 1);
    for (const body of ["one", "two", "three"]) host.send({ type: "event", body });
    host.send({ type: "presence", body: "online" });
    await host.quiet(100);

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
    await gc.quiet(100);
    const back = await connect(room);
    back.send({ type: "auth", token: hostToken, since: 4 });
    expect(await back.next()).toMatchObject({ type: "hello", seq: 6 });
    expect(await back.next()).toMatchObject({ seq: 5, from: g.member, type: "send", body: "while you were out" });
    expect(await back.next()).toMatchObject({ seq: 6, body: "and this" });
    await back.quiet();
  });

  it("replays nothing older than 24 hours, even when no newer frame has pruned it", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken);
    const host = await authed(room, hostToken, 1);
    host.send({ type: "event", body: "old" });
    host.send({ type: "event", body: "new" });
    await host.quiet(100);
    await runInDurableObject(env.ROOMS.get(env.ROOMS.idFromName(room)), (_: Room, state) => {
      state.storage.sql.exec("UPDATE frames SET ts = ? WHERE seq = 2", Date.now() - BACKLOG_MS - 1000);
    });
    const gc = await authed(room, g.token);
    expect((await gc.next()).body).toBe("new");
    await gc.quiet();
  });

  it(`a held member can queue at most ${HELD_MAX} messages`, async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken, { admit: false });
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
    const { room, hostToken } = await createRoom();
    const host = await authed(room, hostToken);
    for (let i = 0; i < BACKLOG_MAX + 3; i++) host.send({ type: "event", body: String(i) });
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    let span: Msg = {};
    for (let tries = 0; tries < 50 && span.hi !== BACKLOG_MAX + 3; tries++) {
      await new Promise((r) => setTimeout(r, 20));
      span = await runInDurableObject(stub, (_: Room, state) =>
        state.storage.sql.exec("SELECT min(seq) lo, max(seq) hi, count(*) n FROM frames").one(),
      );
    }
    expect(span).toEqual({ lo: 4, hi: BACKLOG_MAX + 3, n: BACKLOG_MAX });
  });

  it("revoke also silences a socket that was already closing", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken);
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

  it("tells the host about a new member as soon as they redeem, and not the other guests", async () => {
    const { room, hostToken } = await createRoom();
    const a = await guest(room, hostToken, { name: "Ada" });
    const host = await authed(room, hostToken, 1);
    const ac = await authed(room, a.token, 1);
    const b = await guest(room, hostToken, { admit: false, name: "Bo" });
    expect(await host.next()).toEqual({ v: 1, seq: 2, from: "relay", type: "member", body: "", member: b.member, name: "Bo" });
    await ac.quiet();
  });

  it("a host that was offline gets the member announcement from the backlog", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken, { admit: false });
    const host = await authed(room, hostToken);
    expect(await host.next()).toMatchObject({ seq: 1, from: "relay", type: "member", member: g.member, name: "Ada" });
    await host.quiet();
  });

  it("a guest can't forge a member announcement", async () => {
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken);
    const gc = await authed(room, g.token);
    gc.send({ type: "member", body: "", member: "m_0000000000000000", name: "Mallory" });
    expect((await gc.next()).error).toBe("bad_type");
  });

  it("revoke deletes the member's frames and announcement from the backlog", async () => {
    const { room, hostToken } = await createRoom();
    const keep = await guest(room, hostToken, { name: "Keep" });
    const gone = await guest(room, hostToken, { name: "Gone" });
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
    const { room, hostToken } = await createRoom();
    const g = await guest(room, hostToken);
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
    expect(await again.closed).toBe(4001);
    expect((await call(`/api/rooms/${room}/members/${g.member}`, { method: "DELETE", token: hostToken })).status).toBe(404);
  });
});
