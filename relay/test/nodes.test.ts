import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { BASE, call, mockClerk, person, type Msg, type Someone } from "./projectFixture";
import { connect, holdVerify, kept, SIGN_IN_MS, machine, nodeKey, pair, upgrade } from "./nodeFixture";
import worker, { type Env } from "../src/index";
import { connecting, NodeHub, pairing, serverOrigin, timing } from "../src/nodes";

beforeEach(mockClerk);

const hub = (user: string) => env.NODES.get(env.NODES.idFromName(user));
const listed = async (who: Someone) => (await call(who, "GET", "/api/nodes")).body.nodes as Msg[];

describe("pairing", () => {
  it("ties a key to the signed-in person only with the node's signature over a fresh challenge", async () => {
    const ana = await person("ana"), k = await nodeKey(), other = await nodeKey();
    // Signed with another key, or not signed at all.
    const { body: { nonce } } = await call(ana, "POST", "/api/nodes/challenge");
    const mac = machine();
    const forged = await call(ana, "POST", "/api/nodes", { key: k.key, machine: mac, name: "x", nonce, sig: await other.sign(pairing(ana.user, nonce, mac, k.key)) });
    expect(forged).toEqual({ status: 403, body: { error: "bad_signature" } });
    // The challenge was spent by that try, so the real key can't use it either.
    expect((await call(ana, "POST", "/api/nodes", { key: k.key, machine: mac, name: "x", nonce, sig: await k.sign(pairing(ana.user, nonce, mac, k.key)) })).body.error).toBe("bad_nonce");
    expect(await listed(ana)).toEqual([]);

    const paired = await pair(ana, k);
    expect(paired.status).toBe(201);
    expect(paired.body).toMatchObject({ node: { key: k.key, name: "Ana's MacBook", online: false, seen: null }, ping_ms: 15_000, offline_ms: 45_000 });
    expect(paired.body.node.id).toMatch(/^n-[0-9a-f]{16}$/);
    expect(await listed(ana)).toEqual([paired.body.node]);
    expect((await call(null, "POST", "/api/nodes/challenge")).status).toBe(401);
  });

  it("is for the person the node signed for, and no one else sees or changes it", async () => {
    const ana = await person("ana"), ben = await person("ben"), k = await nodeKey();
    // Ana's node's signature, carried in Ben's sign-in.
    expect((await pair(ben, k, machine(), ana.user)).body.error).toBe("bad_signature");
    const { body: { node } } = await pair(ana, k);
    expect(await listed(ben)).toEqual([]);
    expect((await call(ben, "DELETE", `/api/nodes/${node.id}`)).body.error).toBe("no_node");
    expect((await listed(ana))[0].revoked).toBeUndefined();
  });

  it("revokes the old key when a reinstalled Mac pairs a new one, and the old key never comes back", async () => {
    const ana = await person("ana"), old = await nodeKey(), fresh = await nodeKey(), mac = machine();
    const { body: { node: was } } = await pair(ana, old, mac);
    const conn = await connect(ana.user, was.id, old);
    await conn.until("hello");
    const { body: { node: now } } = await pair(ana, fresh, mac);
    expect(await conn.closed).toBe(4003);
    const nodes = await listed(ana);
    expect(nodes.find((n) => n.id === now.id)?.revoked).toBeUndefined();
    expect(nodes.find((n) => n.id === was.id)?.revoked).toMatchObject({ reason: "replaced" });
    expect((await pair(ana, old, mac)).body.error).toBe("key_revoked");
    expect(await (await connect(ana.user, was.id, old)).closed).toBe(4003);
    // Another Mac's key is left alone.
    const { body: { node: laptop } } = await pair(ana, await nodeKey());
    await pair(ana, await nodeKey(), mac);
    expect((await listed(ana)).find((n) => n.id === laptop.id)?.revoked).toBeUndefined();
    expect((await call(ana, "GET", "/api/nodes/changes")).body.changes.map((c: Msg) => c.kind)).toEqual(["paired", "replaced", "paired", "paired", "replaced", "paired"]);
  });

  it("refuses a revoked key spelled another way", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    await call(ana, "DELETE", `/api/nodes/${node.id}`);
    // 32 bytes leave the last character two spare bits, so the next one decodes to the same key.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const respelled = k.key.slice(0, -1) + alphabet[alphabet.indexOf(k.key.at(-1)!) + 1];
    expect(await pair(ana, { ...k, key: respelled })).toEqual({ status: 400, body: { error: "bad_key" } });
    expect(await listed(ana)).toHaveLength(1);
  });

  it("refuses a key already paired to another Mac, and leaves that pairing as it was", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    expect(await pair(ana, k)).toEqual({ status: 409, body: { error: "key_on_another_machine" } });
    expect(await listed(ana)).toEqual([node]);
  });

  it("holds a person to 50 paired nodes, not counting revoked ones", async () => {
    const ana = await person("ana");
    const { body: { node } } = await pair(ana, await nodeKey());
    await runInDurableObject(hub(ana.user), (_, state) => {
      for (let i = 1; i < 50; i++) state.storage.sql.exec("INSERT INTO nodes (id, key, machine, name, paired) VALUES (?1, ?1, ?1, 'x', 1)", `filler-${i}`);
    });
    expect(await pair(ana, await nodeKey())).toEqual({ status: 409, body: { error: "too_many_nodes" } });
    await call(ana, "DELETE", `/api/nodes/${node.id}`);
    expect((await pair(ana, await nodeKey())).status).toBe(201);
    expect((await pair(ana, await nodeKey())).body.error).toBe("too_many_nodes");
  });

  it("is revoked by its person, which ends its connection", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    const conn = await connect(ana.user, node.id, k);
    await conn.until("hello");
    expect((await call(ana, "DELETE", `/api/nodes/${node.id}`)).body.node.revoked).toMatchObject({ reason: "revoked" });
    expect(await conn.closed).toBe(4003);
    expect(await (await connect(ana.user, node.id, k)).closed).toBe(4003);
    expect((await pair(ana, k)).body.error).toBe("key_revoked");
  });
});

describe("a node's connection", () => {
  it("is told the lease in whole milliseconds, all a node reads, when its minutes are a fraction", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    await runInDurableObject(hub(ana.user), (it) => {
      const set = it as unknown as { env: Env };
      set.env = { ...set.env, LEASE_MINUTES: "4.1" };
    });
    const conn = await connect(ana.user, node.id, k);
    expect((await conn.until("hello")).lease_ms).toBe(246_000);
  });

  it("signs in with its paired key alone, for its own person", async () => {
    const ana = await person("ana"), ben = await person("ben"), k = await nodeKey(), stranger = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    expect(await (await connect(ana.user, node.id, stranger)).closed).toBe(4001);
    // Ana's node, signing a connection to Ben's Macs, or naming a node Ben doesn't have.
    expect(await (await connect(ben.user, node.id, k)).closed).toBe(4001);
    expect(await (await connect(ana.user, node.id, k, ben.user)).closed).toBe(4001);
    const conn = await connect(ana.user, node.id, k);
    expect(await conn.until("hello")).toEqual({ type: "hello", node: node.id, ping_ms: 15_000, offline_ms: 45_000, lease_ms: 600_000 });
    expect((await listed(ana))[0]).toMatchObject({ online: true });
    conn.send({ type: "ping" });
    await conn.until("pong");
    // A second connection from the same node takes over: there is one per node.
    const again = await connect(ana.user, node.id, k);
    await again.until("hello");
    expect(await conn.closed).toBe(4009);
  });

  it("signs in with up to 16 KB, and is closed for more", async () => {
    const ana = await person("ana");
    const k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    const fits = await connect(ana.user, node.id, k, ana.user, undefined, 16_384);
    await fits.until("hello");
    expect(await (await connect(ana.user, node.id, k, ana.user, undefined, 16_385)).closed).toBe(1009);
    // Signed in, a frame may be longer.
    fits.ws.send(JSON.stringify({ type: "ping" }).padEnd(20_000));
    await fits.until("pong");
  });

  it("refuses its challenge signed for another server, so no server can sign in here as the node", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    // The node dialed another server, which passed on the challenge it got from this one.
    expect(await (await connect(ana.user, node.id, k, ana.user, "https://evil.example")).closed).toBe(4001);
    expect((await listed(ana))[0]).toMatchObject({ online: false, seen: null });
    // src-tauri/src/yoked/pairing.rs `connecting` gives the same text.
    expect(connecting("https://yoke.is", "user_abc", "n-0123456789abcdef", "nonce")).toBe("yoke-node-connect/1\nhttps://yoke.is\nuser_abc\nn-0123456789abcdef\nnonce");
  });

  it("is named by NODE_SERVER_ORIGIN where that is set, whatever host a caller asks for", () => {
    const asked = new Request("http://evil.example/api/nodes/connect?user=user_abc");
    expect(serverOrigin(asked, {})).toBe("http://evil.example");
    expect(serverOrigin(asked, { NODE_SERVER_ORIGIN: "https://Yoke.example/" })).toBe("https://yoke.example");
  });

  it("is offline after 45 seconds without a ping, and each ping keeps it online", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    const conn = await connect(ana.user, node.id, k);
    await conn.until("hello");
    const age = (ms: number) => runInDurableObject(hub(ana.user), async (_, state) => {
      for (const ws of state.getWebSockets()) ws.serializeAttachment({ ...ws.deserializeAttachment(), seen: Date.now() - ms });
    });
    const alarm = () => runInDurableObject(hub(ana.user), (_, state) => state.storage.getAlarm());
    conn.send({ type: "ping" });
    await conn.until("pong");
    const due = (await alarm())! - Date.now();
    expect(due).toBeGreaterThan(44_000);
    expect(due).toBeLessThanOrEqual(45_000);
    await age(44_000);
    await runDurableObjectAlarm(hub(ana.user));
    expect((await listed(ana))[0].online).toBe(true);
    await age(45_000);
    await runDurableObjectAlarm(hub(ana.user));
    expect(await conn.closed).toBe(4008);
    expect((await listed(ana))[0]).toMatchObject({ online: false, seen: expect.any(Number) });
  });

  it("isn't refused because of data connections from the same address", async () => {
    const used = new Map<string, number>();
    const limited = { ...env, ROOMS_RL: { limit: async ({ key }: { key: string }) => {
      used.set(key, (used.get(key) ?? 0) + 1);
      return { success: used.get(key)! <= 10 };
    } } } as unknown as Env;
    const open = (path: string) => worker.fetch(new Request(`${BASE}/api/nodes${path}`, { headers: { "cf-connecting-ip": "192.0.2.1" } }), limited).then((r) => r.status);
    const data = "/data?user=user_ana&node=n-0123456789abcdef";
    for (let i = 0; i < 10; i++) expect(await open(data)).toBe(426);
    expect(await open(data)).toBe(429);
    expect(await open("/connect?user=user_ana")).toBe(426);
  });

  it("closes a connection that never signs in", async () => {
    const res = await SELF.fetch(`${BASE}/api/nodes/connect?user=user_nobody`, { headers: upgrade() });
    const ws = res.webSocket!;
    ws.accept();
    const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
    expect(await closed).toBe(4001);
  });

  it("stays open past the sign-in deadline once signed in", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    const conn = await connect(ana.user, node.id, k);
    await conn.until("hello");
    await scheduler.wait(SIGN_IN_MS + 200);
    conn.send({ type: "ping" });
    await conn.until("pong");
  });

  it("stores nothing for a person until they, signed in, ask for a challenge", async () => {
    const ana = await person("ana"), k = await nodeKey(), none = { tables: [], alarm: null };
    const waiting = await SELF.fetch(`${BASE}/api/nodes/connect?user=${ana.user}`, { headers: upgrade() });
    waiting.webSocket!.accept();
    expect(await kept(hub(ana.user))).toEqual(none);
    expect(await (await connect(ana.user, "n-0123456789abcdef", k)).closed).toBe(4001);
    expect(await kept(hub(ana.user))).toEqual(none);
    // What reads or ends their nodes finds none, and stores nothing either.
    expect(await listed(ana)).toEqual([]);
    expect((await call(ana, "GET", "/api/nodes/changes")).body).toEqual({ changes: [] });
    expect((await call(ana, "DELETE", "/api/nodes/n-0123456789abcdef")).body.error).toBe("no_node");
    expect(await hub(ana.user).poke("0".repeat(32))).toBe(false);
    await hub(ana.user).revokeAll();
    expect(await kept(hub(ana.user))).toEqual(none);
    // Pairing with no challenge asked for is refused as any unknown one is.
    const mac = machine(), nonce = "A".repeat(43);
    expect((await call(ana, "POST", "/api/nodes", { key: k.key, machine: mac, name: "x", nonce, sig: await k.sign(pairing(ana.user, nonce, mac, k.key)) })).body.error).toBe("bad_nonce");
    expect((await pair(ana, k)).status).toBe(201);
  });

  it("gives a person's nodes, kept since before a table was added, that table", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    await runInDurableObject(hub(ana.user), (_, state) => {
      state.storage.sql.exec("DROP TABLE work");
      new NodeHub(state, env as unknown as ConstructorParameters<typeof NodeHub>[1]);
    });
    await (await connect(ana.user, node.id, k)).until("hello");
  });

  it("refuses a key revoked while its signature was being checked", async () => {
    const ana = await person("ana"), k = await nodeKey();
    const { body: { node } } = await pair(ana, k);
    const held = holdVerify();
    try {
      const conn = await connect(ana.user, node.id, k);
      await held.asked();
      expect((await call(ana, "DELETE", `/api/nodes/${node.id}`)).status).toBe(200);
      held.release();
      expect(await conn.closed).toBe(4003);
      expect(conn.got.map((m) => m.type)).toEqual(["challenge"]);
    } finally {
      held.release();
    }
  });
});

it("keeps offline at least two pings long, whatever it is set to", () => {
  expect(timing({})).toEqual({ ping: 15_000, offline: 45_000 });
  expect(timing({ NODE_PING_SECONDS: "5", NODE_OFFLINE_SECONDS: "20" })).toEqual({ ping: 5_000, offline: 20_000 });
  expect(timing({ NODE_PING_SECONDS: "15", NODE_OFFLINE_SECONDS: "20" })).toEqual({ ping: 15_000, offline: 45_000 });
  expect(timing({ NODE_PING_SECONDS: "soon" })).toEqual({ ping: 15_000, offline: 45_000 });
});
