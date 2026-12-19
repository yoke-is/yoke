import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { call, mockClerk, project, requestId, type Msg, type Someone } from "./projectFixture";
import { connect, nodeKey, pair } from "./nodeFixture";

beforeEach(mockClerk);

/** `who`'s Mac, paired and connected. */
async function mac(who: Someone) {
  const k = await nodeKey();
  const { body: { node } } = await pair(who, k);
  const open = async () => {
    const conn = await connect(who.user, node.id, k);
    await conn.until("hello");
    const attach = async (project: string, since = 0) => {
      conn.send({ type: "attach", project, since });
      return conn.until("live", (m) => m.project === project);
    };
    /** The project's events it was sent, but for who joined: every member a test adds sends one. */
    const events = (project: string) => conn.got.filter((m) => m.type === "event" && m.project === project && m.kind !== "member");
    return { ...conn, attach, events };
  };
  return { node: node.id as string, open };
}

/** Another project made by `host`, its tasks on the server. */
async function another(host: Someone) {
  const { body: { room } } = await call(host, "POST", "/api/rooms", { org: "org_t", guest_scope: "project" });
  const sent = await call(host, "POST", `/api/projects/${room}/import`, { id: requestId(), tasks: [], first: true });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  expect((await call(host, "POST", `/api/projects/${room}/import/finish`, { id: requestId(), ...sent.body })).status).toBe(200);
  return room as string;
}

const task = (p: { api: Function }, who: Someone, title: string) => p.api(who, "POST", "/tasks", { title });
const titles = (events: Msg[]) => events.filter((e) => e.kind === "task").map((e) => e.data.title);

it("carries every project of the person's on one connection, each event once", async () => {
  const p = await project();
  const second = await another(p.host);
  await task(p, p.host, "before");
  const conn = await (await mac(p.host)).open();
  expect(await conn.attach(p.room)).toMatchObject({ type: "live", project: p.room });
  await conn.attach(second);
  expect(titles(conn.events(p.room))).toEqual(["before"]);
  await task(p, p.host, "after");
  await call(p.host, "POST", `/api/projects/${second}/tasks`, { id: requestId(), title: "elsewhere" });
  await vi.waitFor(() => expect(titles(conn.events(second))).toEqual(["elsewhere"]), { timeout: 3000 });
  await vi.waitFor(() => expect(titles(conn.events(p.room))).toEqual(["before", "after"]), { timeout: 3000 });
  // Nothing comes twice, however the pokes fell.
  await task(p, p.host, "last");
  await vi.waitFor(() => expect(titles(conn.events(p.room))).toEqual(["before", "after", "last"]), { timeout: 3000 });
  const seqs = conn.events(p.room).map((e) => e.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
});

it("sends a reconnecting node exactly what it missed, from the number it gives", async () => {
  const p = await project();
  const m = await mac(p.host);
  const first = await m.open();
  await first.attach(p.room);
  await task(p, p.host, "seen");
  const { seq } = await first.until("event", (e) => e.data?.title === "seen");
  first.ws.close(1000);
  await first.closed;
  await task(p, p.host, "missed 1");
  await task(p, p.host, "missed 2");
  const again = await m.open();
  await again.attach(p.room, seq);
  expect(titles(again.events(p.room))).toEqual(["missed 1", "missed 2"]);
  await task(p, p.host, "live");
  await vi.waitFor(() => expect(titles(again.events(p.room))).toEqual(["missed 1", "missed 2", "live"]), { timeout: 3000 });
});

it("follows only projects the person is let in to, and stops when they are removed", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const outsider = await (await mac(await p.member("wim", "collaborator", false))).open();
  outsider.send({ type: "attach", project: p.room, since: 0 });
  expect(await outsider.until("detached")).toEqual({ type: "detached", project: p.room, reason: "not_member" });

  const conn = await (await mac(ada)).open();
  await conn.attach(p.room);
  await task(p, p.host, "for ada");
  await conn.until("event", (e) => e.data?.title === "for ada");
  await p.rooms("DELETE", `/members/${ada.user}`);
  expect(await conn.until("detached")).toEqual({ type: "detached", project: p.room, reason: "not_member" });
  await task(p, p.host, "not for ada");
  await new Promise((r) => setTimeout(r, 100));
  expect(titles(conn.events(p.room))).toEqual(["for ada"]);
});

it("keeps a private channel's messages from a node whose person isn't in it", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const conn = await (await mac(ada)).open();
  await conn.attach(p.room);
  const { body: { id: secret } } = await p.api(p.host, "POST", "/channels", { name: "secret", people: [] });
  await p.api(p.host, "POST", "/messages", { channel: secret, text: "hush" });
  await p.api(p.host, "POST", "/messages", { text: "hello all" });
  await conn.until("event", (e) => e.kind === "message");
  await new Promise((r) => setTimeout(r, 100));
  expect(conn.events(p.room).filter((e) => e.kind === "message" || e.kind === "channel").map((e) => e.data.text ?? e.kind)).toEqual(["hello all"]);
});

it("tells a following node about the tasks an import brings", async () => {
  const p = await project({ moved: false });
  const conn = await (await mac(p.host)).open();
  await conn.attach(p.room);
  await p.move([{ id: "t1", title: "moved over" }]);
  await vi.waitFor(() => expect(titles(conn.events(p.room))).toEqual(["moved over"]), { timeout: 3000 });
});

it("tells a following node when the project is deleted", async () => {
  const p = await project();
  const conn = await (await mac(p.host)).open();
  await conn.attach(p.room);
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}`)).status).toBe(204);
  expect(await conn.until("detached")).toEqual({ type: "detached", project: p.room, reason: "no_project" });
});

it("stops telling a person's nodes once none follows the project", async () => {
  const p = await project();
  const conn = await (await mac(p.host)).open();
  await conn.attach(p.room);
  const followers = () => runInDurableObject(p.stub, (_, state) => state.storage.sql.exec("SELECT user FROM node_subs").toArray().map((r) => r.user));
  expect(await followers()).toEqual([p.host.user]);
  conn.ws.close(1000);
  await conn.closed;
  await task(p, p.host, "nobody listens");
  await vi.waitFor(async () => expect(await followers()).toEqual([]), { timeout: 3000 });
});

it("refuses an attach it can't read", async () => {
  const p = await project();
  const conn = await (await mac(p.host)).open();
  conn.send({ type: "attach", project: "not-a-room", since: 0 });
  expect(await conn.until("refused")).toEqual({ type: "refused", error: "bad_project" });
  conn.send({ type: "attach", project: p.room, since: -1 });
  expect(await conn.until("refused", (m) => m.error === "bad_since")).toMatchObject({ project: p.room });
  // A room that isn't a project, or doesn't exist.
  conn.send({ type: "attach", project: "0".repeat(32), since: 0 });
  expect(await conn.until("detached")).toEqual({ type: "detached", project: "0".repeat(32), reason: "no_project" });
});

/** Makes the next `n` project reads of `user`'s hub throw, as a failed room RPC would. */
function failReads(user: string, n: number) {
  return runInDurableObject(env.NODES.get(env.NODES.idFromName(user)), (hub) => {
    const h = hub as unknown as { env: { ROOMS: unknown } };
    const real = h.env.ROOMS as DurableObjectNamespace;
    h.env = { ...h.env, ROOMS: {
      idFromName: (name: string) => real.idFromName(name),
      get: (id: DurableObjectId) => {
        const room = real.get(id);
        const nodeSince = async (...a: unknown[]) => {
          if (n-- > 0) throw new Error("room unreachable (test)");
          return (room as unknown as { nodeSince: (...a: unknown[]) => Promise<unknown> }).nodeSince(...a);
        };
        // Every other RPC goes to the real room, so only the read under test fails.
        return new Proxy(room, { get: (t, k) => (k === "nodeSince" ? nodeSince : Reflect.get(t, k)) });
      },
    } };
  });
}

it("one node's failed read doesn't stop the others, and a failed attach is told", async () => {
  const p = await project();
  const [a, b] = [await (await mac(p.host)).open(), await (await mac(p.host)).open()];
  await a.attach(p.room);
  await b.attach(p.room);
  await failReads(p.host.user, 1);
  await task(p, p.host, "one");
  // Whichever node's read failed, the other is still sent the event.
  await vi.waitFor(() => expect([a, b].some((c) => titles(c.events(p.room)).includes("one"))).toBe(true), { timeout: 3000 });
  // The failed one was live, so it keeps following and catches up at the next change.
  await task(p, p.host, "two");
  for (const c of [a, b]) await vi.waitFor(() => expect(titles(c.events(p.room))).toEqual(["one", "two"]), { timeout: 3000 });

  const second = await another(p.host);
  await failReads(p.host.user, 1);
  a.send({ type: "attach", project: second, since: 0 });
  expect(await a.until("refused", (m) => m.project === second)).toEqual({ type: "refused", project: second, error: "read_failed" });
  expect(await a.attach(second)).toMatchObject({ type: "live", project: second });
});
