import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { BASE, call, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";
import { connect, nodeKey, pair, upgrade, type Key } from "./nodeFixture";
import { dataConnecting, dataName, PART_BYTES, type NodeDataEnv } from "../src/nodeData";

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
  expect(await conn.until("ack")).toEqual({ type: "ack", bytes: 1000 });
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

  const parts = 64;
  const part = new Uint8Array(PART_BYTES);
  for (let i = 0; i < parts; i++) transfer.ws.send(part);
  const asked = Date.now();
  expect((await p.api(p.host, "POST", "/requests/stop", {})).body.expired).toEqual([id]);
  const stop = await control.until("event", (m) => m.kind === "request" && m.data.state === "expired");
  const took = Date.now() - asked;
  const acked = transfer.acks();
  expect(stop.data).toEqual({ id, state: "expired", reason: "stopped" });
  // The Stop arrived while most of the transfer was still on its way.
  expect(acked, `${acked} of ${parts} parts acknowledged when the Stop arrived after ${took} ms`).toBeLessThan(parts);
  await vi.waitFor(() => expect(transfer.acks()).toBe(parts), { timeout: 20_000, interval: 20 });
}, 30_000);
