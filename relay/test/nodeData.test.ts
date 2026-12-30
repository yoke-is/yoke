import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { BASE, call, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";
import { connect, holdVerify, kept, SIGN_IN_MS, nodeKey, pair, upgrade, type Key } from "./nodeFixture";
import { dataConnecting, dataName, PART_BYTES, RECHECK_MS, type NodeData, type NodeDataEnv } from "../src/nodeData";

beforeEach(mockClerk);

/** The data connection of `user`'s node `node`, signed with `k`, dialed as `server`. */
async function data(user: string, node: string, k: Key, server = BASE) {
  const res = await SELF.fetch(`${BASE}/api/nodes/data?user=${user}&node=${node}`, { headers: upgrade() });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const got: Msg[] = [];
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
  const until = (type: string) => vi.waitFor(() => {
    const m = got.find((m) => m.type === type);
    if (!m) throw new Error(`no ${type} among ${JSON.stringify(got)}`);
    return m;
  }, { timeout: 5000, interval: 5 });
  const { nonce } = await until("challenge");
  ws.send(JSON.stringify({ type: "auth", sig: await k.sign(dataConnecting(server, user, node, nonce)) }));
  return { ws, got, closed, until, acks: () => got.filter((m) => m.type === "ack").length };
}

/** A data connection that has its challenge and hasn't answered it. */
async function unanswered(user: string, node: string) {
  const res = await SELF.fetch(`${BASE}/api/nodes/data?user=${user}&node=${node}`, { headers: upgrade() });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  return { ws, closed: new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code))) };
}

const dataObject = (user: string, node: string) => env.NODE_DATA.get(env.NODE_DATA.idFromName(dataName(env, user, node)));

async function paired(who: Someone) {
  const k = await nodeKey();
  const { body: { node } } = await pair(who, k);
  return { k, node: node.id as string };
}

it("signs in with the node's key alone, and ends when the key is revoked", async () => {
  const ana = await person("ana"), ben = await person("ben");
  const { k, node } = await paired(ana);
  expect(await (await data(ana.user, node, await nodeKey())).closed).toBe(4001);
  expect(await (await data(ben.user, node, k)).closed).toBe(4001);
  const conn = await data(ana.user, node, k);
  expect(await conn.until("hello")).toEqual({ type: "hello", node, part_bytes: PART_BYTES });
  conn.ws.send(new Uint8Array(1000));
  expect(await conn.until("ack")).toMatchObject({ type: "ack", bytes: 1000 });
  await call(ana, "DELETE", `/api/nodes/${node}`);
  expect(await conn.closed).toBe(4003);
  expect(await (await data(ana.user, node, k)).closed).toBe(4001);
});

it("refuses its challenge signed for another server, so no server can sign in here as the node", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  expect(await (await data(ana.user, node, k, "https://evil.example")).closed).toBe(4001);
  // src-tauri/src/yoked/pairing.rs `data_connecting` gives the same text.
  expect(dataConnecting("https://yoke.is", "user_abc", "n-0123456789abcdef", "nonce")).toBe("yoke-node-data/1\nhttps://yoke.is\nuser_abc\nn-0123456789abcdef\nnonce");
});

it("goes by NODE_SERVER_ORIGIN where that is set, not by the host a caller asks for", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  await runInDurableObject(env.NODE_DATA.get(env.NODE_DATA.idFromName(dataName(env, ana.user, node))), (hub) => {
    const it = hub as unknown as { env: NodeDataEnv };
    it.env = { ...it.env, NODE_SERVER_ORIGIN: "https://yoke.example" };
  });
  expect(await (await data(ana.user, node, k)).closed).toBe(4001);
  await (await data(ana.user, node, k, "https://yoke.example")).until("hello");
});

it("refuses a part larger than it says", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  const conn = await data(ana.user, node, k);
  await conn.until("hello");
  conn.ws.send(new Uint8Array(PART_BYTES + 2048));
  expect(await conn.closed).toBe(1009);
});

it("doesn't hold up a Stop on the control connection while a large transfer is under way", async () => {
  const p = await project();
  const { k, node } = await paired(p.host);
  const control = await connect(p.host.user, node, k);
  await control.until("hello");
  control.send({ type: "attach", project: p.room, since: 0 });
  await control.until("live");
  const { body: { id } } = await p.api(p.host, "POST", "/messages", { text: "build it", to: { member: p.host.user, agent: "app" } });
  const transfer = await data(p.host.user, node, k);
  await transfer.until("hello");

  // The data connection is held up on purpose: it acknowledges nothing until the Stop has arrived.
  const held = { open: false };
  await runInDurableObject(dataObject(p.host.user, node), (it: NodeData) => {
    const take = it.webSocketMessage.bind(it);
    it.webSocketMessage = async (ws, message) => {
      while (!held.open) await scheduler.wait(5);
      return take(ws, message);
    };
  });
  const parts = 64;
  const part = new Uint8Array(PART_BYTES);
  for (let i = 0; i < parts; i++) transfer.ws.send(part);
  expect((await p.api(p.host, "POST", "/requests/stop", {})).body.expired).toEqual([id]);
  const stop = await control.until("event", (m) => m.kind === "request" && m.data.state === "expired");
  expect(stop.data).toEqual({ id, state: "expired", reason: "stopped" });
  // Held, not merely slow: still nothing a while later.
  await scheduler.wait(200);
  expect(transfer.acks()).toBe(0);
  held.open = true;
  await vi.waitFor(() => expect(transfer.acks()).toBe(parts), { timeout: 20_000, interval: 20 });
}, 30_000);

it("closes the node's earlier data connection when another signs in", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  const first = await data(ana.user, node, k);
  await first.until("hello");
  const second = await data(ana.user, node, k);
  await second.until("hello");
  expect(await first.closed).toBe(4009);
  second.ws.send(new Uint8Array(10));
  expect(await second.until("ack")).toMatchObject({ type: "ack", bytes: 10 });
});

it("ends a data connection whose key was revoked even when the revoke never told it", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  const conn = await data(ana.user, node, k);
  await conn.until("hello");
  // Revoked in the person's NodeHub alone, as when its call to the data connection fails.
  await runInDurableObject(env.NODES.get(env.NODES.idFromName(ana.user)), (_, state) => {
    state.storage.sql.exec("UPDATE nodes SET revoked = ?, reason = 'revoked' WHERE id = ?", Date.now(), node);
  });
  expect(await runDurableObjectAlarm(dataObject(ana.user, node))).toBe(true);
  expect(await conn.closed).toBe(4003);
});

it("keeps a data connection whose key is still accepted when it checks again", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  const conn = await data(ana.user, node, k);
  await conn.until("hello");
  const checked = Date.now();
  expect(await runDurableObjectAlarm(dataObject(ana.user, node))).toBe(true);
  // And checks again a minute on, not at once.
  const next = await runInDurableObject(dataObject(ana.user, node), (_, state) => state.storage.getAlarm());
  expect(next! - checked).toBeGreaterThanOrEqual(RECHECK_MS);
  conn.ws.send(new Uint8Array(10));
  expect(await conn.until("ack")).toMatchObject({ type: "ack", bytes: 10 });
});

it("closes a connection that never signs in, having stored nothing, and keeps one that did", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  // Of someone else's making: this node's id under a person who has none.
  const stranger = await unanswered("user_nobody", node);
  expect(await kept(dataObject("user_nobody", node))).toEqual({ tables: [], alarm: null });
  const conn = await data(ana.user, node, k);
  await conn.until("hello");
  expect(await stranger.closed).toBe(4001);
  expect(await kept(dataObject("user_nobody", node))).toEqual({ tables: [], alarm: null });
  await scheduler.wait(SIGN_IN_MS);
  conn.ws.send(new Uint8Array(10));
  expect(await conn.until("ack")).toEqual({ type: "ack", bytes: 10, refused: "bad_part" });
});

it("isn't let in with a key revoked while its signature was being checked", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  const message = dataConnecting(BASE, ana.user, node, "nonce");
  const sig = await k.sign(message);
  const hub = env.NODES.get(env.NODES.idFromName(ana.user));
  expect(await hub.admits(node, message, sig)).toBe(true);
  const held = holdVerify();
  try {
    const admitted = hub.admits(node, message, sig);
    await held.asked();
    expect((await call(ana, "DELETE", `/api/nodes/${node}`)).status).toBe(200);
    held.release();
    expect(await admitted).toBe(false);
  } finally {
    held.release();
  }
});

it("refuses a user id too long to be one before it reaches a Durable Object", async () => {
  const ana = await person("ana");
  const { node } = await paired(ana);
  const long = `user_${"a".repeat(2000)}`;
  const res = await SELF.fetch(`${BASE}/api/nodes/data?user=${long}&node=${node}`, { headers: upgrade() });
  expect(res.status).toBe(400);
  expect((await SELF.fetch(`${BASE}/api/nodes/connect?user=${long}`, { headers: upgrade() })).status).toBe(400);
});

it("refuses a large frame before signing in without reading it", async () => {
  const ana = await person("ana");
  const { node } = await paired(ana);
  const text = await unanswered(ana.user, node);
  text.ws.send(JSON.stringify({ type: "auth", sig: "x".repeat(100_000) }));
  expect(await text.closed).toBe(1009);
  const binary = await unanswered(ana.user, node);
  binary.ws.send(new Uint8Array(100_000));
  expect(await binary.closed).toBe(1009);
  const small = await unanswered(ana.user, node);
  small.ws.send(new Uint8Array(10));
  expect(await small.closed).toBe(4001);
});

it("checks the key again later when its NodeHub can't be asked", async () => {
  const ana = await person("ana");
  const { k, node } = await paired(ana);
  const conn = await data(ana.user, node, k);
  await conn.until("hello");
  // RPC doesn't call an instance's own property, so the call fails, as an unreachable hub's would.
  await runInDurableObject(env.NODES.get(env.NODES.idFromName(ana.user)), (hub: { accepts: (node: string) => boolean }) => {
    hub.accepts = () => {
      throw new Error("hub unavailable");
    };
  });
  const checked = Date.now();
  await runDurableObjectAlarm(dataObject(ana.user, node));
  const next = await runInDurableObject(dataObject(ana.user, node), (_, state) => state.storage.getAlarm());
  expect(next! - checked).toBeGreaterThanOrEqual(RECHECK_MS);
  conn.ws.send(new Uint8Array(10));
  expect(await conn.until("ack")).toMatchObject({ type: "ack", bytes: 10 });
});
