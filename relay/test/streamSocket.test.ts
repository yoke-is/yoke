import { SELF, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { VIEWERS_MAX, WAITING_PER_ADDRESS } from "../src/streamSocket";
import { tokenHash } from "../src/streams";
import { BASE, call, clerk, gone, mockClerk, person, project, requestId, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);

type Project = Awaited<ReturnType<typeof project>>;
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

async function stream(p: Project, visibility = "anyone") {
  const id = hex(16);
  const token = hex(32);
  const at = `/api/rooms/${p.room}/streams/${id}`;
  expect((await call(p.host, "PUT", at, { visibility, hide: visibility === "anyone", token_hash: await tokenHash(token) })).status).toBe(201);
  const change = async (body: Msg) => {
    const sent = await call(p.host, "PATCH", at, body);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return sent.body.number as number;
  };
  const read = async (path: string, { token: shown = token as string | null, who = null as Someone | null, method = "GET" } = {}) => {
    const res = await SELF.fetch(`${BASE}/api/projects/${p.room}/streams/${id}/${path}`, {
      method, headers: { ...(shown && { "x-yoke-stream-token": shown }), ...(who && { authorization: `Bearer ${who.token}` }) },
    });
    return { status: res.status, body: (await res.json()) as Msg };
  };
  return { id, token, at, change, read, stop: () => call(p.host, "DELETE", at) };
}

let addresses = 0;
/** Someone opening the stream's socket. `watch: null` sends nothing. */
async function viewer(room: string, id: string, watch: Msg | null, address = `203.0.113.${++addresses % 250}`) {
  const res = await SELF.fetch(`${BASE}/api/projects/${room}/streams/${id}/ws`, { headers: { upgrade: "websocket", "cf-connecting-ip": address } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const got: Msg[] = [];
  const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
  ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
  const send = (m: unknown) => ws.send(typeof m === "string" ? m : JSON.stringify(m));
  if (watch) send({ type: "watch", ...watch });
  const until = (is: (m: Msg) => boolean) => vi.waitFor(() => {
    const m = got.find(is);
    if (!m) throw new Error(`not among ${JSON.stringify(got)}`);
    return m;
  }, { timeout: 3000, interval: 10 });
  return { ws, got, closed, send, until };
}
const watching = async (p: Project, s: { id: string; token: string }, more: Msg = {}) => {
  const v = await viewer(p.room, s.id, { token: s.token, ...more });
  await v.until((m) => m.type === "live");
  return v;
};
const say = async (p: Project, text: string, channel = "general") => {
  const sent = await p.api(p.host, "POST", "/messages", { text, channel });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
};
const READS = ["tasks", "channels", "channels/general/messages", "members"];

it("sends a viewer the project as the stream shows it, and what happens next as it happens", async () => {
  const p = await project();
  const dana = await p.member("dana");
  await say(p, `Ask user_dana@example.com, or ${dana.user.slice(5)}`);
  const { body: { id: task } } = await p.api(p.host, "POST", "/tasks", { title: "Write to zoe@example.com" });
  const s = await stream(p);
  const v = await watching(p, s);
  expect(v.got[0]).toMatchObject({ type: "hello", stream: s.id, host: p.host.user, level: "full", state: "live" });

  const reads = await Promise.all([...READS, `tasks/${task}`].map((path) => s.read(path)));
  for (const { status } of reads) expect(status).toBe(200);
  const all = JSON.stringify(reads);
  for (const secret of ["example.com", dana.user, dana.user.slice(5)]) expect(all).not.toContain(secret);
  expect(reads[0].body.tasks[0].title).toMatch(/^Write to \uE000e\d+\uE001$/);

  await say(p, "Call zoe@example.com");
  await p.api(p.host, "PATCH", `/tasks/${task}`, { status: "in_progress" });
  const said = await v.until((m) => m.kind === "message");
  expect(said.data.text).toMatch(/^Call \uE000e\d+\uE001$/);
  expect(await v.until((m) => m.kind === "task")).toMatchObject({ ref: task, data: { status: "in_progress" } });
  expect(JSON.stringify(v.got)).not.toContain("example.com");
});

it("sends what was missed since the number a viewer names, a page at a time", async () => {
  const p = await project();
  const s = await stream(p);
  const { body: { seq } } = await s.read("tasks");
  for (const text of ["one", "two"]) await say(p, text);
  const v = await watching(p, s, { since: seq });
  expect(v.got.filter((m) => m.kind === "message").map((m) => m.data.text)).toEqual(["one", "two"]);
  await runInDurableObject(p.stub, (_, state) => {
    for (let i = 0; i < 700; i++) state.storage.sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, 'server', 'project', 'name', '{\"name\":\"N\"}')");
  });
  const far = await viewer(p.room, s.id, { token: s.token, since: seq });
  await far.until((m) => m.type === "more");
  expect(far.got.some((m) => m.type === "live")).toBe(false);
  far.send({ type: "attach" });
  await far.until((m) => m.type === "live");
  expect(far.got.filter((m) => m.kind === "project")).toHaveLength(700);
  expect(far.got.some((m) => m.type === "truncated")).toBe(false);
  // More than a viewer may read back: it is told to read the project again.
  await runInDurableObject(p.stub, (_, state) => {
    for (let i = 0; i < 400; i++) state.storage.sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, 'server', 'project', 'name', '{\"name\":\"N\"}')");
  });
  const late = await viewer(p.room, s.id, { token: s.token, since: seq });
  await late.until((m) => m.type === "truncated");
});

it("closes a wrong token, an unknown stream and an ended one alike, and refuses their reads alike", async () => {
  const p = await project();
  const s = await stream(p);
  const over = await stream(p);
  await over.stop();
  const late = await stream(p);
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE streams SET ends_at = ? WHERE id = ?", Date.now() - 1, late.id));
  for (const [id, token] of [[s.id, hex(32)], [s.id, "no"], [s.id, undefined], [hex(16), s.token], [over.id, over.token], [late.id, late.token]]) {
    expect(await (await viewer(p.room, id!, { token })).closed).toBe(4010);
  }
  // The room is gone, or never was.
  expect(await (await viewer(hex(16), s.id, null)).closed).toBe(4010);
  for (const shown of [null, "no", hex(32)]) for (const path of READS) expect(await s.read(path, { token: shown })).toEqual({ status: 404, body: { error: "ended" } });
  for (const path of READS) expect(await late.read(path)).toEqual({ status: 404, body: { error: "ended" } });
});

it("closes every viewer within 2 seconds of a Stop, and lets none back", async () => {
  const p = await project();
  const s = await stream(p);
  const viewers = [await watching(p, s), await watching(p, s)];
  const other = await stream(p);
  const kept = await watching(p, other);
  const from = Date.now();
  await s.stop();
  expect(await Promise.all(viewers.map((v) => v.closed))).toEqual([4010, 4010]);
  expect(Date.now() - from).toBeLessThan(2000);
  expect(await (await viewer(p.room, s.id, { token: s.token })).closed).toBe(4010);
  await say(p, "still here");
  await kept.until((m) => m.kind === "message");
});

it("serves nothing while paused, and sends an open viewer what it missed at the Resume", async () => {
  const p = await project();
  const s = await stream(p);
  const v = await watching(p, s);
  await say(p, "before");
  await v.until((m) => m.data?.text === "before");
  const number = await s.change({ state: "paused" });
  await v.until((m) => m.type === "state" && m.state === "paused");
  const had = v.got.length;
  await say(p, "during");
  v.send({ type: "attach" });
  for (const path of READS) expect(await s.read(path)).toEqual({ status: 423, body: { error: "paused" } });
  expect(await (await viewer(p.room, s.id, { token: s.token, since: 0 })).closed).toBe(4017);
  // A wrong token learns nothing of the pause.
  expect(await (await viewer(p.room, s.id, { token: hex(32) })).closed).toBe(4010);
  expect((await s.read("tasks", { token: hex(32) })).status).toBe(404);
  expect(v.got).toHaveLength(had);
  await s.change({ state: "live", undoes: number });
  await v.until((m) => m.type === "live" && v.got.indexOf(m) >= had);
  const after = v.got.slice(had);
  expect(after[0]).toMatchObject({ type: "state", state: "live" });
  expect(after.filter((m) => m.kind === "message").map((m) => m.data.text)).toEqual(["during"]);
  await say(p, "after");
  await v.until((m) => m.data?.text === "after");
  expect(v.got.filter((m) => m.kind === "message")).toHaveLength(3);
});

it("shows a members' stream to members alone", async () => {
  const p = await project();
  const dana = await p.member("dana", "viewer");
  const waiting = await p.member("wes", "viewer", false);
  const stranger = await person("sam");
  const s = await stream(p, "members");
  const watch = (who: Someone | null) => viewer(p.room, s.id, { token: s.token, ...(who && { auth: who.token }) });
  expect(await (await watch(null)).closed).toBe(4012);
  expect(await (await viewer(p.room, s.id, { token: s.token, auth: "nonsense" })).closed).toBe(4012);
  expect(await (await watch(stranger)).closed).toBe(4014);
  expect(await (await watch(waiting)).closed).toBe(4014);
  expect(await (await viewer(p.room, s.id, { token: hex(32), auth: dana.token })).closed).toBe(4010);
  expect((await s.read("tasks")).status).toBe(401);
  expect((await s.read("tasks", { who: stranger })).status).toBe(403);
  expect((await s.read("tasks", { who: dana })).status).toBe(200);
  const v = await watching(p, s, { auth: dana.token });
  expect(v.got[0]).toMatchObject({ level: "none", visibility: "members" });
  // Watching doesn't put them in the project: their place shows no open connection.
  const { body } = await p.api(p.host, "GET", "/members");
  expect(body.members.find((m: Msg) => m.id === dana.user).online).toBe(false);
  expect((await p.api(p.host, "DELETE", `/members/${dana.user}`)).status).toBe(204);
  expect(await v.closed).toBe(4003);
});

it("closes a member's stream when they leave the project", async () => {
  const p = await project();
  const dana = await p.member("dana");
  const s = await stream(p, "members");
  const v = await watching(p, s, { auth: dana.token });
  expect((await p.api(dana, "POST", "/leave", {})).status).toBe(204);
  expect(await v.closed).toBe(4003);
});

it("closes whoever no longer qualifies when it narrows, and says the new level to who stays", async () => {
  const p = await project();
  const dana = await p.member("dana");
  const s = await stream(p);
  const anyone = await watching(p, s);
  let number = await s.change({ visibility: "members" });
  expect(await anyone.closed).toBe(4012);
  const member = await watching(p, s, { auth: dana.token });
  await s.change({ visibility: "anyone", undoes: number });
  await member.until((m) => m.type === "state" && m.level === "full");
  const open = await watching(p, s);
  number = await s.change({ visibility: "members" });
  expect(await open.closed).toBe(4012);
  await member.until((m) => m.type === "state" && m.level === "none");
  await say(p, "members only");
  await member.until((m) => m.data?.text === "members only");
});

it("counts a Stop, a pause, a narrowing or a removal that lands while a viewer is being checked", async () => {
  for (const [act, code] of [["stop", 4010], ["pause", 4017], ["remove", 4014]] as const) {
    const p = await project();
    const dana = await p.member("dana");
    const s = await stream(p, "members");
    await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", dana.user));
    let open = () => {};
    const asked = clerk.asked;
    clerk.gate = new Promise((r) => { open = r; });
    const v = await viewer(p.room, s.id, { token: s.token, auth: dana.token });
    await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
    // The host's own membership is fresh, so none of these wait on Clerk.
    if (act === "stop") await s.stop();
    else if (act === "pause") await s.change({ state: "paused" });
    else await p.api(p.host, "DELETE", `/members/${dana.user}`);
    clerk.gate = null;
    open();
    expect(await v.closed, act).toBe(code);
    expect(v.got).toEqual([]);
  }
});

it("asks again about a member who watches, and closes at the end of a sign-in, of the stream or of Clerk's word", async () => {
  const p = await project();
  const [dana, eve, fay] = [await p.member("dana"), await p.member("eve"), await p.member("fay")];
  const s = await stream(p, "members");
  const [d, e, f] = [await watching(p, s, { auth: dana.token }), await watching(p, s, { auth: eve.token }), await watching(p, s, { auth: fay.token })];
  gone.add(dana.user);
  await runInDurableObject(p.stub, (_, state) => {
    state.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", dana.user);
    for (const ws of state.getWebSockets()) {
      const att = ws.deserializeAttachment() as Msg;
      if (att.stream?.who?.user === eve.user) { att.stream.who.exp = Date.now() - 1; ws.serializeAttachment(att); }
    }
  });
  expect(await runDurableObjectAlarm(p.stub)).toBe(true);
  expect(await d.closed).toBe(4014);
  expect(await e.closed).toBe(4002);
  f.send('{"type":"ping"}');
  await f.until((m) => m.type === "pong");
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE streams SET ends_at = ? WHERE id = ?", Date.now() - 1, s.id));
  expect(await runDurableObjectAlarm(p.stub)).toBe(true);
  expect(await f.closed).toBe(4010);
});

it("keeps a member watching while Clerk can't be asked, and tells a new one to try again", async () => {
  const p = await project();
  const [dana, eve] = [await p.member("dana"), await p.member("eve")];
  const s = await stream(p, "members");
  const v = await watching(p, s, { auth: dana.token });
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0 WHERE id != ?", p.host.user));
  clerk.answers = 0;
  await runDurableObjectAlarm(p.stub);
  expect(await (await viewer(p.room, s.id, { token: s.token, auth: eve.token })).closed).toBe(4013);
  expect((await s.read("tasks", { who: eve })).status).toBe(503);
  await say(p, "still on");
  await v.until((m) => m.data?.text === "still on");
});

it("never shows a private channel, and tells viewers to read again when one they saw turns private", async () => {
  const p = await project();
  const dana = await p.member("dana");
  const { body: { id: open } } = await p.api(p.host, "POST", "/channels", { name: "Plans" });
  const { body: { id: closed } } = await p.api(p.host, "POST", "/channels", { name: "Payroll", people: [dana.user] });
  await say(p, "zqxv salaries", closed);
  await say(p, "plans here", open);
  const s = await stream(p);
  const v = await watching(p, s, { since: 0 });
  expect((await s.read("channels")).body.channels.map((c: Msg) => c.name)).toEqual(["General", "Plans"]);
  expect(await s.read(`channels/${closed}/messages`)).toEqual({ status: 404, body: { error: "no_channel" } });
  await say(p, "zqxv more", closed);
  expect((await p.api(p.host, "PATCH", `/channels/${open}`, { people: [dana.user] })).status).toBe(200);
  await v.until((m) => m.type === "channels");
  await say(p, "zqxv hidden now", open);
  await say(p, "the end");
  await v.until((m) => m.data?.text === "the end");
  const all = JSON.stringify(v.got);
  for (const word of ["zqxv", "Payroll", closed]) expect(all).not.toContain(word);
  expect((await s.read(`channels/${open}/messages`)).status).toBe(404);
});

it("takes nothing from a viewer but watch, attach and a ping, and changes nothing for the token", async () => {
  const p = await project();
  const s = await stream(p);
  for (const frame of [{ type: "send", body: "hi" }, { type: "auth", token: p.host.token }, { type: "watch", token: s.token }, "nonsense", "null", `{"type":"attach","x":"${"a".repeat(20_000)}"}`]) {
    const v = await watching(p, s);
    v.send(frame);
    expect(await v.closed, JSON.stringify(frame).slice(0, 60)).toBe(1008);
  }
  const early = await viewer(p.room, s.id, null);
  early.send({ type: "attach" });
  expect(await early.closed).toBe(1008);
  for (const method of ["POST", "PATCH", "DELETE", "PUT"]) for (const path of READS) expect((await s.read(path, { method })).status).toBe(405);
  // The token opens none of the project's own routes, as itself or as a sign-in.
  for (const [method, path] of [["GET", "/tasks"], ["POST", "/messages"], ["POST", "/tasks"], ["GET", "/events"]]) {
    const res = await SELF.fetch(`${BASE}/api/projects/${p.room}${path}`, { method, headers: { "x-yoke-stream-token": s.token, authorization: `Bearer ${s.token}` }, ...(method === "POST" && { body: JSON.stringify({ id: requestId(), text: "hi", title: "hi" }) }) });
    expect(res.status, path).toBe(401);
  }
  for (const path of ["events", "requests", "leases", "memories", "invites"]) expect((await s.read(path)).status, path).toBe(404);
});

it("closes a socket that never shows a token, and holds few from one address", async () => {
  const p = await project();
  const s = await stream(p);
  const silent = await viewer(p.room, s.id, null);
  await runInDurableObject(p.stub, (_, state) => {
    for (const ws of state.getWebSockets()) ws.serializeAttachment({ ...(ws.deserializeAttachment() as Msg), deadline: 0 });
  });
  await runDurableObjectAlarm(p.stub);
  expect(await silent.closed).toBe(4015);
  const open = [];
  for (let i = 0; i < WAITING_PER_ADDRESS; i++) open.push(await viewer(p.room, s.id, null, "192.0.2.7"));
  expect(await (await viewer(p.room, s.id, { token: s.token }, "192.0.2.7")).closed).toBe(1013);
  await watching(p, s);
});

it(`says it is full to viewer ${VIEWERS_MAX + 1}, counts them for the creator, and has room again once one goes`, async () => {
  const p = await project();
  const s = await stream(p);
  const viewers = [];
  for (let i = 0; i < VIEWERS_MAX; i++) viewers.push(await watching(p, s));
  const count = async () => (await call(p.host, "GET", `/api/rooms/${p.room}/streams`)).body.streams[0].viewers;
  expect(await count()).toBe(VIEWERS_MAX);
  expect(await (await viewer(p.room, s.id, { token: s.token })).closed).toBe(4011);
  viewers[0].ws.close(1000);
  await vi.waitFor(async () => expect(await count()).toBe(VIEWERS_MAX - 1));
  await watching(p, s);
}, 30_000);

it("closes viewers when the project is deleted, or erased with its creator's account", async () => {
  const p = await project();
  const v = await watching(p, await stream(p));
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
  expect(await v.closed).toBe(4010);
  const q = await project();
  const s = await stream(q);
  const w = await watching(q, s);
  await runInDurableObject(q.stub, (room) => (room as unknown as { closeItemShares(owner: string): Promise<void> }).closeItemShares(q.host.user));
  expect(await w.closed).toBe(4010);
  expect(await (await viewer(q.room, s.id, { token: s.token })).closed).toBe(4010);
  expect((await s.read("tasks")).status).toBe(404);
});

it("opens to the web app alone in a browser", async () => {
  const p = await project();
  const s = await stream(p);
  const at = `${BASE}/api/projects/${p.room}/streams/${s.id}`;
  const socket = (origin: string) => SELF.fetch(`${at}/ws`, { headers: { upgrade: "websocket", origin } });
  expect((await socket("https://evil.example")).status).toBe(403);
  const ok = await socket("https://app.yoke.is");
  expect(ok.status).toBe(101);
  ok.webSocket!.accept();
  ok.webSocket!.close();
  const asked = await SELF.fetch(`${at}/tasks`, { method: "OPTIONS", headers: { origin: "https://app.yoke.is" } });
  expect(asked.headers.get("access-control-allow-methods")).toBe("GET");
  expect(asked.headers.get("access-control-allow-headers")).toBe("authorization, x-yoke-stream-token");
  const read = await SELF.fetch(`${at}/tasks`, { headers: { origin: "https://app.yoke.is", "x-yoke-stream-token": s.token } });
  expect(read.headers.get("access-control-allow-origin")).toBe("https://app.yoke.is");
  expect(read.headers.get("cache-control")).toBe("no-store");
});

it("tells viewers once that a channel closed, and nothing of one that was always private", async () => {
  const p = await project();
  const [dana] = [await p.member("dana"), await p.member("eve"), await p.member("fay")];
  const s = await stream(p);
  const channel = async (name: string, people?: string[]) => (await p.api(p.host, "POST", "/channels", { name, people })).body.id as string;
  const [open, unused] = [await channel("Open"), await channel("Unused")];
  const v = await watching(p, s);
  const change = async (method: string, id: string, body: Msg) => expect((await p.api(p.host, method, `/channels/${id}`, body)).status).toBe(200);
  const told = async (mark: string) => {
    await say(p, mark);
    await v.until((m) => m.data?.text === mark);
    return v.got.filter((m) => m.type === "channels").length;
  };
  const hidden = await channel("Hidden", [dana.user]);
  await change("PATCH", hidden, { name: "Hidden still" });
  await change("PATCH", hidden, { people: [] });
  await change("DELETE", hidden, {});
  expect(await told("one")).toBe(0);
  await change("PATCH", open, { people: [dana.user] });
  expect(await told("two")).toBe(1);
  await change("PATCH", open, { name: "Closed" });
  expect(await told("three")).toBe(1);
  await change("DELETE", unused, {});
  expect(await told("four")).toBe(2);
});

/** Changes what is kept on each viewer's socket. */
const kept = (p: Project, change: (att: Msg) => void) => runInDurableObject(p.stub, (_, state) => {
  for (const ws of state.getWebSockets()) {
    const att = ws.deserializeAttachment() as Msg;
    if (att.stream) { change(att); ws.serializeAttachment(att); }
  }
});

it("closes a viewer whose check fails or never ends", async () => {
  const p = await project();
  const s = await stream(p);
  // As a restart leaves one in the middle of its check.
  const stuck = await viewer(p.room, s.id, null);
  await kept(p, (att) => { att.deadline = 0; att.stream.at = "checking"; });
  await runDurableObjectAlarm(p.stub);
  expect(await stuck.closed).toBe(1011);
  await runInDurableObject(p.stub, (room) => {
    (room as unknown as { ownerDeleted(): Promise<boolean> }).ownerDeleted = async () => { throw new Error("directory down"); };
  });
  expect(await (await viewer(p.room, s.id, { token: s.token })).closed).toBe(1011);
});

it("doesn't wake the room for someone watching past the time they had to show a token", async () => {
  const p = await project();
  await watching(p, await stream(p));
  await kept(p, (att) => { att.deadline = Date.now() - 1000; });
  await runDurableObjectAlarm(p.stub);
  const next = await runInDurableObject(p.stub, (_, state) => state.storage.getAlarm());
  expect(next).toBeGreaterThan(Date.now() + 1000);
});

it("tells a viewer to read the channels again when one turned private while it was paused or away", async () => {
  const p = await project();
  const dana = await p.member("dana");
  const channel = async (name: string) => (await p.api(p.host, "POST", "/channels", { name })).body.id as string;
  const [one, two] = [await channel("One"), await channel("Two")];
  const s = await stream(p);
  const v = await watching(p, s);
  const { body: { seq } } = await s.read("tasks");
  const number = await s.change({ state: "paused" });
  expect((await p.api(p.host, "PATCH", `/channels/${one}`, { people: [dana.user] })).status).toBe(200);
  await s.change({ state: "live", undoes: number });
  await v.until((m) => m.type === "channels");
  expect((await p.api(p.host, "PATCH", `/channels/${two}`, { people: [dana.user] })).status).toBe(200);
  const back = await watching(p, s, { since: seq });
  expect(back.got.some((m) => m.type === "channels")).toBe(true);
  // One made while nobody watched, which turns private as the first thing a new viewer hears of.
  v.ws.close();
  back.ws.close();
  await vi.waitFor(async () => expect((await call(p.host, "GET", `/api/rooms/${p.room}/streams`)).body.streams[0].viewers).toBe(0));
  const three = await channel("Three");
  const late = await watching(p, s);
  expect((await p.api(p.host, "PATCH", `/channels/${three}`, { people: [dana.user] })).status).toBe(200);
  await late.until((m) => m.type === "channels");
});

it("closes a member whose sign-in ran out while anyone could watch, when it narrows again", async () => {
  const p = await project();
  const dana = await p.member("dana");
  const s = await stream(p);
  const number = await s.change({ visibility: "members" });
  const v = await watching(p, s, { auth: dana.token });
  await s.change({ visibility: "anyone", undoes: number });
  await v.until((m) => m.type === "state" && m.level === "full");
  await kept(p, (att) => { att.stream.who.exp = Date.now() - 1; });
  const had = v.got.length;
  await s.change({ visibility: "members" });
  expect(await v.closed).toBe(4002);
  expect(v.got).toHaveLength(had);
});

it("closes what is out of time without waiting for Clerk", async () => {
  const p = await project();
  const dana = await p.member("dana");
  const s = await stream(p);
  await (await socket(p.room, dana)).until((m) => m.type === "live");
  const silent = await viewer(p.room, s.id, null);
  await kept(p, (att) => { att.deadline = 0; });
  await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0"));
  let open = () => {};
  clerk.gate = new Promise((r) => { open = r; });
  const alarm = runDurableObjectAlarm(p.stub);
  try {
    expect(await Promise.race([silent.closed, new Promise((r) => setTimeout(() => r("still open"), 1000))])).toBe(4015);
  } finally {
    clerk.gate = null;
    open();
  }
  await alarm;
});
