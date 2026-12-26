import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Room } from "../src/room";
import { call, clerk, gone, mockClerk, project, requestId, type Msg, type Someone } from "./projectFixture";
import { connect, nodeKey, pair } from "./nodeFixture";

beforeEach(mockClerk);
afterEach(() => void vi.restoreAllMocks());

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
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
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

/** Makes the room ask Clerk about `user` again, as it does every 5 minutes. */
const askAgain = (p: { stub: DurableObjectStub<Room> }, user: string) =>
  runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", user));

it.each(["host", "member"])("stops following for a %s whose Clerk user is gone", async (who) => {
  const p = await project();
  const them = who === "host" ? p.host : await p.member("ada");
  const writer = await p.member("wim");
  const conn = await (await mac(them)).open();
  await conn.attach(p.room);
  gone.add(them.user);
  await askAgain(p, them.user);
  await task(p, writer, "not for them");
  expect(await conn.until("detached")).toEqual({ type: "detached", project: p.room, reason: "not_member" });
  expect(titles(conn.events(p.room))).toEqual([]);
});

it("still reads for a node while Clerk can't be reached, but not for someone it last said was gone", async () => {
  const p = await project();
  const ada = await p.member("ada");
  await task(p, p.host, "written");
  gone.add(ada.user);
  await askAgain(p, ada.user);
  expect(await p.stub.nodeSince(ada.user, 0, "n-0")).toEqual({ error: "not_member" });

  await askAgain(p, p.host.user);
  const down = vi.spyOn(globalThis, "fetch").mockClear().mockRejectedValue(new Error("down"));
  const read = (await p.stub.nodeSince(p.host.user, 0, "n-0")) as unknown as { page: { events: Msg[] } };
  expect(titles(read.page.events)).toEqual(["written"]);
  expect(await p.stub.nodeSince(ada.user, 0, "n-0")).toEqual({ error: "not_member" });
  // The host's membership and own record, and ada's record.
  expect(down).toHaveBeenCalledTimes(3);
});

it("drops only a project it can't read, so the node's other projects get their Stop", async () => {
  const p = await project();
  const broken = await another(p.host);
  const m = await mac(p.host);
  const conn = await m.open();
  await conn.attach(p.room);
  await conn.attach(broken);
  const { body: { id } } = await p.api(p.host, "POST", "/messages", { text: "build it", to: { member: p.host.user, agent: "app" } });
  await conn.until("event", (e) => e.kind === "message");
  // Every read of `broken` fails from now on.
  const real = Room.prototype.nodeSince;
  const brokenId = env.ROOMS.idFromName(broken);
  vi.spyOn(Room.prototype, "nodeSince").mockImplementation(function (this: Room, ...args: Parameters<Room["nodeSince"]>) {
    if ((this as unknown as { ctx: DurableObjectState }).ctx.id.equals(brokenId)) return Promise.reject(new Error("read failed"));
    return real.apply(this, args);
  });
  await call(p.host, "POST", `/api/projects/${broken}/tasks`, { id: requestId(), title: "unreadable" });
  expect(await conn.until("detached", (d) => d.project === broken)).toEqual({ type: "detached", project: broken, reason: "unread" });
  expect((await p.api(p.host, "POST", "/requests/stop", {})).body.expired).toEqual([id]);
  await vi.waitFor(() => expect(conn.events(p.room).map((e) => e.data)).toContainEqual({ id, state: "expired", reason: "stopped" }), { timeout: 3000 });
  // Readable again, the node attaches it once more and misses nothing; the connection stayed up.
  vi.mocked(Room.prototype.nodeSince).mockRestore();
  conn.send({ type: "attach", project: broken, since: 0 });
  await vi.waitFor(() => expect(titles(conn.events(broken))).toEqual(["unreadable"]), { timeout: 3000 });
  expect(conn.ws.readyState).toBe(WebSocket.OPEN);
});

it("reads again for a node that reconnected while a read for its old connection failed", async () => {
  const p = await project();
  const m = await mac(p.host);
  const first = await m.open();
  await first.attach(p.room);
  // The read waits for `fail`, then fails.
  let reading = false, fail!: () => void;
  const failing = new Promise<void>((r) => (fail = r));
  vi.spyOn(Room.prototype, "nodeSince").mockImplementationOnce(async () => {
    reading = true;
    await failing;
    throw new Error("read failed");
  });
  const { body: { id } } = await p.api(p.host, "POST", "/messages", { text: "build it", to: { member: p.host.user, agent: "app" } });
  await vi.waitFor(() => expect(reading).toBe(true));
  const second = await m.open();
  second.send({ type: "attach", project: p.room, since: 0 });
  // The new connection's cursor is in place before the old connection's read fails.
  const hub = env.NODES.get(env.NODES.idFromName(p.host.user));
  const since = () => runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT since FROM cursors WHERE node = ? AND project = ?", m.node, p.room).toArray().map((r) => r.since));
  await vi.waitFor(async () => expect(await since()).toEqual([0]), { timeout: 3000 });
  fail();
  await second.until("live", (x) => x.project === p.room);
  await p.api(p.host, "POST", "/requests/stop", {});
  await vi.waitFor(() => expect(second.events(p.room).map((e) => e.data)).toContainEqual({ id, state: "expired", reason: "stopped" }), { timeout: 3000 });
});

it("reads again when the node attaches again from another number while a read fails", async () => {
  const p = await project();
  const m = await mac(p.host);
  const conn = await m.open();
  await conn.attach(p.room);
  await task(p, p.host, "first");
  await vi.waitFor(() => expect(titles(conn.events(p.room))).toEqual(["first"]), { timeout: 3000 });
  // The read waits for `fail`, then fails.
  let reading = false, fail!: () => void;
  const failing = new Promise<void>((r) => (fail = r));
  vi.spyOn(Room.prototype, "nodeSince").mockImplementationOnce(async () => {
    reading = true;
    await failing;
    throw new Error("read failed");
  });
  await task(p, p.host, "second");
  await vi.waitFor(() => expect(reading).toBe(true));
  const lives = () => conn.got.filter((x) => x.type === "live" && x.project === p.room).length;
  const before = lives();
  // Same connection, a different number: the cursor the failed read was for is gone.
  conn.send({ type: "attach", project: p.room, since: 0 });
  const hub = env.NODES.get(env.NODES.idFromName(p.host.user));
  const since = () => runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT since FROM cursors WHERE node = ? AND project = ?", m.node, p.room).toArray().map((r) => r.since));
  await vi.waitFor(async () => expect(await since()).toEqual([0]), { timeout: 3000 });
  fail();
  await vi.waitFor(() => expect(lives()).toBe(before + 1), { timeout: 3000 });
  expect(conn.got.filter((x) => x.type === "detached")).toEqual([]);
  expect(titles(conn.events(p.room))).toEqual(["first", "first", "second"]);
});

it("says live again to a node that attaches again from the same number while a read is out", async () => {
  const p = await project();
  const m = await mac(p.host);
  const conn = await m.open();
  await conn.attach(p.room);
  const hub = env.NODES.get(env.NODES.idFromName(p.host.user));
  const cursor = () => runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT since, live FROM cursors WHERE node = ? AND project = ?", m.node, p.room).one());
  const { since } = await cursor();
  const real = Room.prototype.nodeSince;
  let reading = false, go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  vi.spyOn(Room.prototype, "nodeSince").mockImplementationOnce(async function (this: Room, ...args: Parameters<Room["nodeSince"]>) {
    reading = true;
    await gate;
    return real.apply(this, args);
  });
  await task(p, p.host, "meanwhile");
  await vi.waitFor(() => expect(reading).toBe(true));
  const lives = () => conn.got.filter((x) => x.type === "live" && x.project === p.room).length;
  expect(lives()).toBe(1);
  conn.send({ type: "attach", project: p.room, since });
  await vi.waitFor(async () => expect(await cursor()).toEqual({ since, live: 0 }), { timeout: 3000 });
  go();
  await vi.waitFor(() => expect(lives()).toBe(2), { timeout: 3000 });
  expect(titles(conn.events(p.room))).toEqual(["meanwhile"]);
});

const logTables = (p: { stub: DurableObjectStub<Room> }) => runInDurableObject(p.stub, (_, state) =>
  state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('events', 'requests')").toArray());

it("refuses a project whose creator deleted their account, and makes no log there", async () => {
  const p = await project({ moved: false });
  const ada = await p.member("ada");
  const conn = await (await mac(ada)).open();
  await env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user)).markDeleted();
  conn.send({ type: "attach", project: p.room, since: 0 });
  expect(await conn.until("detached")).toEqual({ type: "detached", project: p.room, reason: "no_project" });
  expect(await logTables(p)).toEqual([]);
});

it("makes no log when the creator's account is deleted while Clerk is asked", async () => {
  const p = await project({ moved: false });
  const ada = await p.member("ada");
  const conn = await (await mac(ada)).open();
  await askAgain(p, ada.user);
  let answer!: () => void;
  clerk.gate = new Promise((r) => (answer = r));
  const asked = clerk.asked;
  conn.send({ type: "attach", project: p.room, since: 0 });
  await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
  await p.stub.closeItemShares(p.host.user);
  answer();
  expect(await conn.until("detached")).toEqual({ type: "detached", project: p.room, reason: "no_project" });
  expect(await logTables(p)).toEqual([]);
});

it("refuses a moved project whose room has already erased its log", async () => {
  const p = await project();
  const ada = await p.member("ada");
  await task(p, p.host, "the secret plan");
  await env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user)).markDeleted();
  await p.stub.closeItemShares(p.host.user);
  const conn = await (await mac(ada)).open();
  conn.send({ type: "attach", project: p.room, since: 0 });
  expect(await conn.until("detached")).toEqual({ type: "detached", project: p.room, reason: "no_project" });
  expect(titles(conn.events(p.room))).toEqual([]);
  expect(await logTables(p)).toEqual([]);
});

it("tells the other Mac of a round when one Mac's read fails, and answers an attach whose first read fails", async () => {
  const p = await project();
  const [one, two] = [await (await mac(p.host)).open(), await (await mac(p.host)).open()];
  await one.attach(p.room);
  await two.attach(p.room);
  const real = Room.prototype.nodeSince;
  // The round's first read fails: that Mac is told, and the other still gets the task.
  vi.spyOn(Room.prototype, "nodeSince").mockRejectedValueOnce(new Error("read failed"));
  await task(p, p.host, "for both");
  const told = (c: typeof one) => c.got.some((m) => m.type === "detached" && m.project === p.room && m.reason === "unread");
  await vi.waitFor(() => expect([one, two].map((c) => told(c) || titles(c.events(p.room)).includes("for both")).every(Boolean)).toBe(true), { timeout: 3000 });
  expect([one, two].filter(told)).toHaveLength(1);
  const [failed] = [one, two].filter(told);
  // A Mac that attaches and can't be read at all is told, not left waiting for the next change.
  const late = await (await mac(p.host)).open();
  // An attach reads every Mac in the round; only the new one reads from the start.
  let failed0 = false;
  vi.mocked(Room.prototype.nodeSince).mockImplementation(function (this: Room, ...args: Parameters<Room["nodeSince"]>) {
    if (args[1] === 0 && !failed0) {
      failed0 = true;
      return Promise.reject(new Error("read failed"));
    }
    return real.apply(this, args);
  });
  late.send({ type: "attach", project: p.room, since: 0 });
  expect(await late.until("detached", (d) => d.project === p.room)).toEqual({ type: "detached", project: p.room, reason: "unread" });
  vi.mocked(Room.prototype.nodeSince).mockRestore();
  // Both attach again and catch up on what they missed.
  for (const c of [failed, late]) {
    await c.attach(p.room);
    await vi.waitFor(() => expect(titles(c.events(p.room))).toContain("for both"), { timeout: 3000 });
  }
});
