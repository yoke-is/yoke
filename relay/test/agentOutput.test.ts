// What a paired Mac sends of its agents' output, kept for the project's members to read.
import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { BASE, call, mockClerk, person, project, requestId, type Msg, type Someone } from "./projectFixture";
import { nodeKey, pair, upgrade } from "./nodeFixture";
import { dataConnecting, dataName } from "../src/nodeData";

beforeEach(mockClerk);

const DAY = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;
type Project = Awaited<ReturnType<typeof project>>;

/** A paired Mac of `who`'s, its data connection signed in. */
async function mac(who: Someone) {
  const k = await nodeKey();
  const node = (await pair(who, k)).body.node.id as string;
  const res = await SELF.fetch(`${BASE}/api/nodes/data?user=${who.user}&node=${node}`, { headers: upgrade() });
  const ws = res.webSocket!;
  ws.accept();
  const got: Msg[] = [];
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
  const nth = (type: string, n = 1) => vi.waitFor(() => {
    const m = got.filter((m) => m.type === type)[n - 1];
    if (!m) throw new Error(`no ${type} among ${JSON.stringify(got)}`);
    return m;
  }, { timeout: 5000, interval: 5 });
  const { nonce } = await nth("challenge");
  ws.send(JSON.stringify({ type: "auth", sig: await k.sign(dataConnecting(BASE, who.user, node, nonce)) }));
  await nth("hello");
  const frame = (room: string, offset: number, text: string | Uint8Array, head: Msg = {}) => {
    const data = typeof text === "string" ? new TextEncoder().encode(text) : text;
    const line = new TextEncoder().encode(`${JSON.stringify({ type: "output", agent: "a1", project: room, channel: "general", offset, bytes: data.length, ...head })}\n`);
    const whole = new Uint8Array(line.length + data.length);
    whole.set(line);
    whole.set(data, line.length);
    return whole;
  };
  let acks = 0;
  /** Sends a part and gives what it was answered, without the size, which is checked here. */
  const send = async (room: string, offset: number, text: string | Uint8Array, head?: Msg) => {
    const part = frame(room, offset, text, head);
    ws.send(part);
    const { type: _type, bytes, ...rest } = await nth("ack", ++acks);
    expect(bytes).toBe(part.length);
    return rest;
  };
  const path = `/output/${who.user}/${node}`;
  return { node, ws, closed, send, frame, path };
}

const text = (body: Msg) => new TextDecoder().decode(Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0)));
/** What `who` reads of an agent's output: its status, where it begins and ends, and the words. */
async function read(p: Project, who: Someone | null, path: string, since = 0) {
  const { status, body } = await p.api(who, "GET", `${path}?since=${since}`);
  return status === 200 ? { start: body.start, end: body.end, more: body.more, text: text(body) } : { status, error: body.error };
}
const stored = (p: Project) => runInDurableObject(p.stub, (_, state) =>
  state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM output_parts").one().n);
/** Makes everything kept so far `ms` older. */
const age = (p: Project, ms: number) => runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE output_parts SET at = at - ?", ms));

it("lets every member read what a member's agent printed, and no one else", async () => {
  const p = await project();
  const ben = await p.member("ben"), vic = await p.member("vic", "viewer"), waiting = await p.member("wes", "collaborator", false);
  const m = await mac(ben);
  expect(await m.send(p.room, 0, "one\n")).toEqual({});
  expect(await m.send(p.room, 4, "zwei ü\n")).toEqual({});
  const whole = { start: 0, end: 12, more: false, text: "one\nzwei ü\n" };
  for (const who of [p.host, ben, vic]) expect(await read(p, who, `${m.path}/a1`)).toEqual(whole);
  expect(await read(p, vic, `${m.path}/a1`, 4)).toEqual({ start: 4, end: 12, more: false, text: "zwei ü\n" });
  expect(await read(p, vic, `${m.path}/a1`, 12)).toEqual({ start: 12, end: 12, more: false, text: "" });
  expect((await p.api(vic, "GET", "/output")).body.outputs).toEqual([{ user: ben.user, node: m.node, agent: "a1", channel: "general", bytes: 12, at: expect.any(Number) }]);
  for (const who of [waiting, await person("zoe")]) {
    expect(await read(p, who, `${m.path}/a1`)).toEqual({ status: 403, error: "not_member" });
    expect((await p.api(who, "GET", "/output")).body).toEqual({ error: "not_member" });
  }
  expect(await read(p, null, `${m.path}/a1`)).toEqual({ status: 401, error: "unauthorized" });
  expect(await read(p, ben, `${m.path}/a2`)).toEqual({ status: 404, error: "no_output" });
});

it("lets only a private channel's people and the project's creator read what an agent in it printed", async () => {
  const p = await project();
  const ben = await p.member("ben"), ana = await p.member("ana"), olga = await p.member("olga", "owner"), vic = await p.member("vic", "viewer");
  const { id: channel } = (await p.api(p.host, "POST", "/channels", { name: "Secret", people: [ben.user, ana.user, vic.user] })).body;
  const m = await mac(ben);
  expect(await m.send(p.room, 0, "secret", { channel })).toEqual({});
  expect(await m.send(p.room, 0, "open", { agent: "a2" })).toEqual({});
  const secret = { start: 0, end: 6, more: false, text: "secret" }, open = { start: 0, end: 4, more: false, text: "open" };
  const listed = async (who: Someone) => (await p.api(who, "GET", "/output")).body.outputs.map((o: Msg) => [o.agent, o.channel]).sort();
  for (const who of [p.host, ben, ana, vic]) {
    expect(await read(p, who, `${m.path}/a1`)).toEqual(secret);
    expect(await listed(who)).toEqual([["a1", channel], ["a2", "general"]]);
  }
  // An Owner of the project who isn't in the channel is told what they would be were nothing kept.
  expect(await read(p, olga, `${m.path}/a1`)).toEqual({ status: 404, error: "no_output" });
  expect(await listed(olga)).toEqual([["a2", "general"]]);
  expect(await read(p, olga, `${m.path}/a2`)).toEqual(open);
  // By who is in it at each read: out of the channel, but still in the project.
  expect((await p.api(p.host, "PATCH", `/channels/${channel}`, { people: [ben.user] })).status).toBe(200);
  expect(await read(p, ana, `${m.path}/a1`)).toEqual({ status: 404, error: "no_output" });
  expect(await listed(ana)).toEqual([["a2", "general"]]);
  expect(await read(p, ana, `${m.path}/a2`)).toEqual(open);
  expect(await read(p, ben, `${m.path}/a1`)).toEqual(secret);
  // Nor is a part taken from a Mac whose owner isn't in the channel it names.
  const anas = await mac(ana);
  expect(await anas.send(p.room, 0, "in", { channel })).toEqual({ refused: "no_channel" });
  expect(await anas.send(p.room, 0, "in", { channel: "c-0000000000" })).toEqual({ refused: "no_channel" });
  expect(await stored(p)).toBe(2);
});

it("lets only its owner and the project's creator read output whose channel the Mac didn't say", async () => {
  const p = await project();
  const ben = await p.member("ben"), olga = await p.member("olga", "owner");
  const m = await mac(ben);
  for (const [agent, channel] of [["a1", undefined], ["a2", null]] as const) {
    expect(await m.send(p.room, 0, "whose?", { agent, channel })).toEqual({});
    for (const who of [p.host, ben]) expect(await read(p, who, `${m.path}/${agent}`)).toEqual({ start: 0, end: 6, more: false, text: "whose?" });
    expect(await read(p, olga, `${m.path}/${agent}`)).toEqual({ status: 404, error: "no_output" });
  }
  expect((await p.api(olga, "GET", "/output")).body).toEqual({ outputs: [] });
});

it("doesn't open what an agent printed in one channel to the readers of the next", async () => {
  const p = await project();
  const ben = await p.member("ben"), ana = await p.member("ana");
  const { id: channel } = (await p.api(p.host, "POST", "/channels", { name: "Secret", people: [ben.user] })).body;
  const m = await mac(ben);
  await m.send(p.room, 0, "secret", { channel });
  await m.send(p.room, 6, "open");
  expect(await read(p, ana, `${m.path}/a1`)).toEqual({ start: 6, end: 10, more: false, text: "open" });
  expect((await p.api(ana, "GET", "/output")).body.outputs[0].bytes).toBe(4);
  expect(await stored(p)).toBe(1);
});

it("refuses a part from a Mac whose owner isn't let in to the project it names, and takes its others", async () => {
  const mine = await project(), theirs = await project();
  const m = await mac(mine.host);
  expect(await m.send(theirs.room, 0, "not for you")).toEqual({ refused: "not_member" });
  expect(await m.send("f".repeat(32), 0, "nowhere")).toEqual({ refused: "no_project" });
  expect(await m.send(mine.room, 0, "for us")).toEqual({});
  expect(await read(theirs, theirs.host, `${m.path}/a1`)).toEqual({ status: 404, error: "no_output" });
  expect((await theirs.api(theirs.host, "GET", "/output")).body).toEqual({ outputs: [] });
  // Nor can its members read this project's.
  expect(await read(mine, theirs.host, `${m.path}/a1`)).toEqual({ status: 403, error: "not_member" });
  expect(await read(theirs, mine.host, `${m.path}/a1`)).toEqual({ status: 403, error: "not_member" });
  // Someone waiting for Admit isn't in yet, and a Viewer writes nothing in a project.
  const wes = await mac(await mine.member("wes", "collaborator", false)), vic = await mac(await mine.member("vic", "viewer"));
  expect(await wes.send(mine.room, 0, "early")).toEqual({ refused: "not_member" });
  expect(await vic.send(mine.room, 0, "looking")).toEqual({ refused: "viewer" });
  expect(await stored(mine)).toBe(1);
});

it("ends a removed member's access, deletes their agents' output and takes no more of it", async () => {
  const p = await project();
  const ben = await p.member("ben"), ana = await p.member("ana");
  const [his, hers] = [await mac(ben), await mac(ana)];
  await his.send(p.room, 0, "his");
  await hers.send(p.room, 0, "hers");
  expect((await p.api(p.host, "DELETE", `/members/${ben.user}`)).status).toBe(204);
  expect(await read(p, ben, `${hers.path}/a1`)).toEqual({ status: 403, error: "not_member" });
  expect(await read(p, ben, `${his.path}/a1`)).toEqual({ status: 403, error: "not_member" });
  // The connection was open before the Remove.
  expect(await his.send(p.room, 3, " more")).toEqual({ refused: "not_member" });
  expect(await read(p, ana, `${his.path}/a1`)).toEqual({ status: 404, error: "no_output" });
  expect(await read(p, ana, `${hers.path}/a1`)).toEqual({ start: 0, end: 4, more: false, text: "hers" });
  // Leaving, and deleting the account, do the same.
  expect((await p.api(ana, "POST", "/leave")).status).toBe(204);
  expect(await stored(p)).toBe(0);
  const cat = await p.member("cat"), cats = await mac(cat);
  await cats.send(p.room, 0, "cat's");
  await p.stub.forgetJoined(cat.user);
  expect(await stored(p)).toBe(0);
});

it("lets whoever the agent is, or the project's creator, delete its output, and no other member", async () => {
  const p = await project();
  const ben = await p.member("ben"), olga = await p.member("olga", "owner");
  const m = await mac(ben);
  await m.send(p.room, 0, "first");
  await m.send(p.room, 0, "other", { agent: "a2" });
  expect((await p.api(olga, "DELETE", `${m.path}/a1`, {})).body).toEqual({ error: "not_yours" });
  // Made a Viewer since, he may still delete his own.
  await p.join(ben, "viewer");
  const id = requestId();
  for (let i = 0; i < 2; i++) expect(await p.api(ben, "DELETE", `${m.path}/a1`, { id })).toEqual({ status: 200, body: { user: ben.user, node: m.node, agent: "a1" } });
  expect(await read(p, ben, `${m.path}/a1`)).toEqual({ status: 404, error: "no_output" });
  expect((await p.api(ben, "DELETE", `${m.path}/a1`, {})).body).toEqual({ error: "no_output" });
  expect(await read(p, ben, `${m.path}/a2`)).toEqual({ start: 0, end: 5, more: false, text: "other" });
  expect((await p.api(p.host, "DELETE", `${m.path}/a2`, {})).status).toBe(200);
  expect(await stored(p)).toBe(0);
});

it("deletes each part 30 days after it came, with nobody connected", async () => {
  const p = await project();
  const m = await mac(p.host);
  await m.send(p.room, 0, "old ");
  await age(p, 29 * DAY);
  await m.send(p.room, 4, "new");
  // Set by the first part, for when its time is up.
  const alarm = await runInDurableObject(p.stub, (_, state) => state.storage.getAlarm());
  expect(alarm! - Date.now()).toBeLessThanOrEqual(30 * DAY);
  await runDurableObjectAlarm(p.stub);
  expect(await read(p, p.host, `${m.path}/a1`)).toEqual({ start: 0, end: 7, more: false, text: "old new" });
  await age(p, DAY);
  await runDurableObjectAlarm(p.stub);
  expect(await stored(p)).toBe(1);
  // A reader from the start is told where what is left begins.
  expect(await read(p, p.host, `${m.path}/a1`)).toEqual({ start: 4, end: 7, more: false, text: "new" });
  expect((await p.api(p.host, "GET", "/output")).body.outputs[0].bytes).toBe(3);
  await age(p, 29 * DAY);
  await runDurableObjectAlarm(p.stub);
  expect(await stored(p)).toBe(0);
  expect((await p.api(p.host, "GET", "/output")).body).toEqual({ outputs: [] });
});

it("goes with the project, or with its creator's account", async () => {
  const p = await project(), q = await project();
  await (await mac(p.host)).send(p.room, 0, "kept");
  await (await mac(q.host)).send(q.room, 0, "kept");
  const tables = (r: Project) => runInDurableObject(r.stub, (_, state) => state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'output%'").toArray());
  expect((await tables(p)).length).toBeGreaterThan(0);
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
  expect(await tables(p)).toEqual([]);
  await q.stub.closeItemShares(q.host.user);
  expect(await tables(q)).toEqual([]);
});

it("puts a part sent again in place of the first try, longer or not", async () => {
  const p = await project();
  const m = await mac(p.host);
  await m.send(p.room, 0, "one\n");
  await m.send(p.room, 4, "two\n");
  await m.send(p.room, 4, "two\nthree\n");
  expect(await read(p, p.host, `${m.path}/a1`)).toEqual({ start: 0, end: 14, more: false, text: "one\ntwo\nthree\n" });
  // The hour in which parts are joined has passed, so these are rows of their own.
  await age(p, 2 * 60 * 60 * 1000);
  await m.send(p.room, 14, "four\n");
  await m.send(p.room, 14, "4\n");
  expect(await stored(p)).toBe(2);
  // From inside the earlier part.
  await age(p, 2 * 60 * 60 * 1000);
  await m.send(p.room, 8, "3\n");
  expect(await read(p, p.host, `${m.path}/a1`)).toEqual({ start: 0, end: 10, more: false, text: "one\ntwo\n3\n" });
  expect((await p.api(p.host, "GET", "/output")).body.outputs[0].bytes).toBe(10);
  // One too large to be joined to another.
  for (let i = 0; i < 2; i++) expect(await m.send(p.room, 10, new Uint8Array(100_000).fill(120))).toEqual({});
  expect(await read(p, p.host, `${m.path}/a1`, 10)).toEqual({ start: 10, end: 100_010, more: false, text: "x".repeat(100_000) });
  expect((await p.api(p.host, "GET", "/output")).body.outputs[0].bytes).toBe(100_010);
});

it("reads a page at a time, and stops at what it doesn't have", async () => {
  const p = await project();
  const m = await mac(p.host);
  await m.send(p.room, 0, new Uint8Array(MIB - 10).fill(97));
  await m.send(p.room, MIB - 10, new Uint8Array(20).fill(98));
  await m.send(p.room, MIB + 100, "after a gap");
  const first = await read(p, p.host, `${m.path}/a1`) as { text: string };
  expect({ ...first, text: first.text.slice(-12) }).toEqual({ start: 0, end: MIB, more: true, text: "aabbbbbbbbbb" });
  expect(first.text.length).toBe(MIB);
  expect(await read(p, p.host, `${m.path}/a1`, MIB)).toEqual({ start: MIB, end: MIB + 10, more: true, text: "bbbbbbbbbb" });
  expect(await read(p, p.host, `${m.path}/a1`, MIB + 10)).toEqual({ start: MIB + 100, end: MIB + 111, more: false, text: "after a gap" });
});

it("keeps at most 64 MiB of a person's agents, dropping their own oldest and no one else's", async () => {
  const p = await project();
  const ben = await p.member("ben");
  const [hosts, bens] = [await mac(p.host), await mac(ben)];
  await hosts.send(p.room, 0, "the host's");
  await bens.send(p.room, 0, "ben's oldest", { agent: "old" });
  for (let i = 0; i < 64; i++) await bens.send(p.room, i * MIB, new Uint8Array(MIB));
  expect(await read(p, ben, `${bens.path}/old`)).toEqual({ status: 404, error: "no_output" });
  expect((await p.api(ben, "GET", "/output")).body.outputs.map((o: Msg) => [o.user, o.bytes])).toEqual([[ben.user, 64 * MIB], [p.host.user, 10]]);
  await bens.send(p.room, 64 * MIB, "x");
  expect(await read(p, ben, `${bens.path}/a1`, 64 * MIB)).toEqual({ start: 64 * MIB, end: 64 * MIB + 1, more: false, text: "x" });
  expect((await p.api(ben, "GET", `${bens.path}/a1`)).body.start).toBe(MIB);
  expect(await read(p, ben, `${hosts.path}/a1`)).toMatchObject({ text: "the host's" });
}, 60_000);

it("doesn't keep a frame that isn't a part of an agent's output, and says so", async () => {
  const p = await project();
  const m = await mac(p.host);
  for (const head of [{ type: "file" }, { agent: "../a" }, { project: "x" }, { channel: "../c" }, { channel: 1 }, { channel: "" }, { offset: -1 }, { offset: 1.5 }, { bytes: 4 }]) {
    expect(await m.send(p.room, 0, "words", head), JSON.stringify(head)).toEqual({ refused: "bad_part" });
  }
  expect(await stored(p)).toBe(0);
});

it("closes without an acknowledgement when the project couldn't be asked, so the part comes again", async () => {
  const p = await project();
  const m = await mac(p.host);
  await runInDurableObject(env.NODE_DATA.get(env.NODE_DATA.idFromName(dataName(env, p.host.user, m.node))), (it) => {
    const hub = it as unknown as { env: object };
    hub.env = { ...hub.env, ROOMS: { idFromName: () => { throw new Error("unavailable"); } } };
  });
  m.ws.send(m.frame(p.room, 0, "words"));
  expect(await m.closed).toBe(1013);
});
