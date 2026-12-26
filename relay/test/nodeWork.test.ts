// Leases, takeover and Stop as Macs and people reach them: through each node's connection and the
// project's routes. The rules themselves are in leases.test.ts.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Room } from "../src/room";
import { call, mockClerk, project, requestId, type Msg, type Someone } from "./projectFixture";
import { connect, nodeKey, pair } from "./nodeFixture";

beforeEach(mockClerk);
afterEach(() => void vi.restoreAllMocks());

type Project = Awaited<ReturnType<typeof project>>;

/** `who`'s Mac, paired. `open` connects it, following `p`. */
async function mac(who: Someone, p: Project) {
  const k = await nodeKey();
  const { body: { node } } = await pair(who, k);
  const open = async (attach = true) => {
    const conn = await connect(who.user, node.id, k);
    const hello = await conn.until("hello");
    const say = async (type: string, fields: Msg, id = requestId()) => {
      const had = conn.got.length;
      conn.send({ type, project: p.room, id, ...fields });
      return vi.waitFor(() => {
        const m = conn.got.slice(had).find((m) => m.type === "answer" && m.id === id);
        if (!m) throw new Error(`no answer among ${JSON.stringify(conn.got)}`);
        return { status: m.status as number, body: m.body as Msg };
      }, { timeout: 3000, interval: 10 });
    };
    /** Pings with what the Mac holds, and what it is told of it. */
    const ping = async (...held: Msg[]) => {
      const had = conn.got.length;
      conn.send({ type: "ping", held: held.map((h) => ({ project: p.room, ...h })) });
      return vi.waitFor(() => {
        const m = conn.got.slice(had).find((m) => m.type === "leases");
        if (!m) throw new Error("no leases");
        return { lost: m.lost, stops: m.stops };
      }, { timeout: 3000, interval: 10 });
    };
    if (attach) {
      conn.send({ type: "attach", project: p.room, since: 0 });
      await conn.until("live");
    }
    return { ...conn, hello, say, ping, take: (task: string, agent = "app", id?: string) => say("take", { task, agent }, id) };
  };
  return { node: node.id as string, open };
}

const newTask = async (p: Project, who = p.host) => (await p.api(who, "POST", "/tasks", { title: "Ship it" })).body.id as string;
const shown = async (p: Project, id: string) => (await p.api(p.host, "GET", `/tasks/${id}`)).body.task;
const about = async (p: Project, id: string) =>
  (await p.api(p.host, "GET", "/events")).body.events.filter((e: Msg) => e.ref === id && e.kind !== "task").map((e: Msg) => [e.kind, e.by, e.data]);
const sql = <T,>(p: Project, run: (s: SqlStorage) => T) => runInDurableObject(p.stub, (_, state) => run(state.storage.sql));
/** Makes `task`'s lease run out now, as if nobody had renewed it. */
const runOut = (p: Project, task: string) => sql(p, (s) => void s.exec("UPDATE leases SET expires = ? WHERE task = ?", Date.now() - 1, task));
const expires = (p: Project, task: string) => sql(p, (s) => s.exec<{ expires: number }>("SELECT expires FROM leases WHERE task = ?", task).one().expires);

it("shows a taken task as its agent's, and closes it when the Mac finishes", async () => {
  const p = await project();
  const task = await newTask(p);
  const m = await mac(p.host, p);
  const conn = await m.open();
  expect(conn.hello.lease_ms).toBe(600_000);
  const { status, body } = await conn.take(task);
  expect([status, Object.keys(body).sort(), body.fence]).toEqual([200, ["expires", "fence", "task"], 1]);
  expect(await shown(p, task)).toMatchObject({ status: "in_progress", assignee: "app" });
  const { leases } = (await p.api(p.host, "GET", "/leases")).body;
  expect(leases).toEqual([{ task, state: "leased", user: p.host.user, node: m.node, agent: "app", requester: p.host.user, expires: body.expires, outcome: null }]);
  expect(await conn.say("finish", { task, fence: 1 })).toEqual({ status: 200, body: { task } });
  expect(await shown(p, task)).toMatchObject({ status: "closed", assignee: "app" });
  expect((await p.api(p.host, "GET", "/leases")).body.leases).toEqual([]);
  expect((await conn.take(task)).body).toEqual({ error: "done" });
  // Opened again by a person, it can be taken again under a new number.
  await p.api(p.host, "PATCH", `/tasks/${task}`, { status: "open" });
  const ada = await p.member("ada");
  expect((await (await (await mac(ada, p)).open()).take(task)).body.fence).toBe(2);
  // Which isn't a takeover: the first Mac had finished.
  expect((await about(p, task)).at(-1)![0]).toBe("lease.taken");
  expect((await p.api(p.host, "GET", "/leases")).body.leases[0]).not.toHaveProperty("takeover");
});

it("keeps a lease a ping renews, and tells a Mac what it lost", async () => {
  const p = await project();
  const task = await newTask(p);
  const conn = await (await mac(p.host, p)).open();
  await conn.take(task);
  await sql(p, (s) => void s.exec("UPDATE leases SET expires = ?", Date.now() + 1000));
  expect(await conn.ping({ task, fence: 1 })).toEqual({ lost: [], stops: [] });
  expect(await expires(p, task)).toBeGreaterThan(Date.now() + 500_000);
  expect(await conn.ping({ task, fence: 7 })).toEqual({ lost: [task], stops: [] });
  // A ping that names nothing renews nothing.
  await sql(p, (s) => void s.exec("UPDATE leases SET expires = ?", Date.now() + 1000));
  conn.send({ type: "ping" });
  await conn.until("pong");
  expect(await expires(p, task)).toBeLessThan(Date.now() + 2000);
  conn.send({ type: "ping", held: [{ project: "x", task, fence: 1 }] });
  expect(await conn.until("refused")).toMatchObject({ error: "bad_held" });
});

it("puts the task back on the board by the room's alarm when its lease runs out", async () => {
  const p = await project();
  const task = await newTask(p);
  const m = await mac(p.host, p);
  const { body } = await (await m.open()).take(task);
  // The take itself set the alarm: nothing else has to happen here for the work to come back.
  expect(await runInDurableObject(p.stub, (_, state) => state.storage.getAlarm())).toBeLessThanOrEqual(body.expires);
  await runOut(p, task);
  await runDurableObjectAlarm(p.stub);
  expect(await sql(p, (s) => s.exec("SELECT state FROM leases").one())).toEqual({ state: "board" });
  expect(await shown(p, task)).toMatchObject({ status: "open", assignee: null });
  expect((await about(p, task)).at(-1)).toEqual(["lease.ended", "server", { user: p.host.user, node: m.node, agent: "app" }]);
});

it("leaves a task someone moved on as they put it when its lease runs out", async () => {
  const p = await project();
  const [closed, given] = [await newTask(p), await newTask(p)];
  const conn = await (await mac(p.host, p)).open();
  for (const t of [closed, given]) await conn.take(t);
  await p.api(p.host, "PATCH", `/tasks/${closed}`, { status: "closed" });
  await p.api(p.host, "PATCH", `/tasks/${given}`, { assignee: "Ana" });
  for (const t of [closed, given]) await runOut(p, t);
  expect(await shown(p, closed)).toMatchObject({ status: "closed" });
  expect(await shown(p, given)).toMatchObject({ status: "in_progress", assignee: "Ana" });
  for (const t of [closed, given]) expect((await conn.take(t)).body).toEqual({ error: "not_open" });
});

it("lets another member's Mac take the work over, and refuses the first when it comes back", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const task = await newTask(p);
  const mine = await mac(p.host, p), hers = await mac(ada, p);
  const first = await mine.open();
  await first.take(task);
  first.ws.close(1000);
  await runOut(p, task);
  const second = await hers.open();
  // The task and its lease are all it learns: nothing of what the first agent could open.
  const { body } = await second.take(task, "web");
  expect(Object.keys(body).sort()).toEqual(["expires", "fence", "task"]);
  expect((await about(p, task)).at(-1)).toEqual(["lease.takeover", ada.user, { node: hers.node, agent: "web", fence: 2, from: { user: p.host.user, node: mine.node, agent: "app" } }]);
  // Someone who opens the project later still reads who took it over, from whom and when.
  const listed = async () => (await p.api(p.host, "GET", "/leases")).body.leases;
  const { at } = (await p.api(p.host, "GET", "/events")).body.events.findLast((e: Msg) => e.kind === "lease.takeover");
  expect(await listed()).toMatchObject([{ task, user: ada.user, agent: "web", takeover: { at, from: { user: p.host.user, node: mine.node, agent: "app" } } }]);
  const back = await mine.open();
  expect(await back.ping({ task, fence: 1 })).toEqual({ lost: [task], stops: [] });
  for (const fence of [1, 2]) expect(await back.say("finish", { task, fence })).toEqual({ status: 409, body: { error: "stale_lease" } });
  expect(await shown(p, task)).toMatchObject({ status: "in_progress", assignee: "web" });
});

it("runs an id once", async () => {
  const p = await project();
  const task = await newTask(p);
  const m = await mac(p.host, p);
  const conn = await m.open();
  const id = requestId();
  const first = await conn.take(task, "app", id);
  expect(await conn.take(task, "app", id)).toEqual(first);
  // Renewed since, it is told when the lease runs out now, not when it first did.
  await sql(p, (s) => void s.exec("UPDATE leases SET expires = expires + 1000"));
  expect((await conn.take(task, "app", id)).body).toEqual({ ...first.body, expires: first.body.expires + 1000 });
  // An id names one take: used for another task, it doesn't answer with this one.
  expect((await conn.take(await newTask(p), "app", id)).body).toEqual({ error: "id_used" });
  // Resent after the work was lost and is back on the board, it takes nothing and isn't told it did.
  await runOut(p, task);
  expect(await conn.take(task, "app", id)).toEqual({ status: 409, body: { error: "stale_lease" } });
  expect((await about(p, task)).map(([kind]: string[]) => kind)).toEqual(["lease.taken", "lease.ended"]);
  expect((await conn.take(task, "app", "short")).body).toEqual({ error: "bad_id" });
});

it("doesn't tell a Mac it has work stopped before the answer to its take got through", async () => {
  const p = await project();
  const task = await newTask(p);
  const conn = await (await mac(p.host, p)).open();
  const id = requestId();
  await conn.take(task, "app", id);
  await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
  expect(await conn.take(task, "app", id)).toEqual({ status: 409, body: { error: "stopping" } });
  await conn.say("stopped", { task, fence: 1, outcome: "not_found" });
  expect(await conn.take(task, "app", id)).toEqual({ status: 409, body: { error: "stale_lease" } });
  expect((await conn.take(task)).body).toEqual({ error: "stopped" });
});

it("answers a Mac whose project couldn't be asked, and the same id sent again takes the work", async () => {
  const p = await project();
  const task = await newTask(p);
  const conn = await (await mac(p.host, p)).open();
  const id = requestId();
  vi.spyOn(Room.prototype, "nodeWork").mockRejectedValueOnce(new Error("down"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await conn.take(task, "app", id)).toEqual({ status: 503, body: { error: "unavailable" } });
  expect((await conn.take(task, "app", id)).body.fence).toBe(1);
});

it("stops work on a Mac that is away before it is sent anything else, and keeps it stopped", async () => {
  const p = await project();
  const task = await newTask(p);
  const m = await mac(p.host, p);
  const first = await m.open();
  await first.take(task);
  first.ws.close(1000);
  // Not stopped yet: its Mac hasn't said.
  expect(await p.api(p.host, "POST", `/tasks/${task}/stop`, {})).toMatchObject({ status: 200, body: { task, outcome: null } });
  await runOut(p, task);
  await runDurableObjectAlarm(p.stub);
  const again = await m.open(false);
  // Not even other work, until it has been sent what was stopped.
  expect((await again.take(await newTask(p))).body).toEqual({ error: "not_live" });
  again.send({ type: "attach", project: p.room, since: 0 });
  await again.until("live");
  const kinds = again.got.map((m) => m.type).filter((t) => ["leases", "event", "live"].includes(t));
  expect(kinds[0]).toBe("leases");
  expect(again.got.find((m) => m.type === "leases")).toEqual({ type: "leases", project: p.room, lost: [], stops: [{ task, fence: 1 }] });
  expect((await again.take(task)).body).toEqual({ error: "stopping" });
  expect((await again.say("stopped", { task, fence: 1, outcome: "fine" })).body).toEqual({ error: "bad_outcome" });
  expect((await again.say("stopped", { task, fence: 1, outcome: "cancelled" })).status).toBe(200);
  expect((await p.api(p.host, "POST", `/tasks/${task}/stop`, {})).body).toEqual({ task, outcome: "cancelled" });
  // Putting the task itself back to open doesn't lift the Stop.
  await p.api(p.host, "PATCH", `/tasks/${task}`, { status: "open" });
  expect((await again.take(task)).body).toEqual({ error: "stopped" });
  expect((await p.api(p.host, "POST", `/tasks/${task}/allow`, {})).status).toBe(200);
  expect((await again.take(task)).body.fence).toBe(2);
});

it("closes a task finished before its Stop arrived, and keeps stopped one whose agent had only ended", async () => {
  const p = await project();
  const [finished, ended] = [await newTask(p), await newTask(p)];
  const m = await mac(p.host, p);
  const conn = await m.open();
  for (const t of [finished, ended]) {
    await conn.take(t);
    await p.api(p.host, "POST", `/tasks/${t}/stop`, {});
  }
  expect(await conn.say("finish", { task: finished, fence: 1 })).toEqual({ status: 200, body: { task: finished, stopped: true } });
  expect((await conn.say("stopped", { task: ended, fence: 1, outcome: "already_finished" })).status).toBe(200);
  for (const t of [finished, ended]) {
    expect((await about(p, t)).at(-1)).toEqual(["stop", p.host.user, { outcome: "already_finished", node: m.node }]);
  }
  expect(await shown(p, finished)).toMatchObject({ status: "closed" });
  expect((await p.api(p.host, "GET", "/leases")).body.leases).toMatchObject([{ task: ended, state: "stopped", outcome: "already_finished" }]);
  expect((await conn.take(ended)).body).toEqual({ error: "stopped" });
  await p.api(p.host, "POST", `/tasks/${ended}/allow`, {});
  expect(await shown(p, ended)).toMatchObject({ status: "open", assignee: null });
});

it("sends a Stop to a connected Mac at once", async () => {
  const p = await project();
  const task = await newTask(p);
  const conn = await (await mac(p.host, p)).open();
  await conn.take(task);
  await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
  expect(await conn.until("leases")).toMatchObject({ stops: [{ task, fence: 1 }] });
});

it("sends a Mac the Stops of work it took in a project it no longer follows", async () => {
  const p = await project();
  const [now, later, third, away] = [await newTask(p), await newTask(p), await newTask(p), await newTask(p)];
  const m = await mac(p.host, p);
  const conn = await m.open();
  for (const t of [now, later, third, away]) await conn.take(t);
  conn.send({ type: "detach", project: p.room });
  conn.send({ type: "ping" });
  await conn.until("pong");
  // The project goes on telling it, not only the first time.
  for (const t of [now, later]) {
    await p.api(p.host, "POST", `/tasks/${t}/stop`, {});
    const told = await conn.until("leases", (m) => (m.stops as Msg[]).some((s) => s.task === t));
    expect(told).toMatchObject({ project: p.room, stops: [{ task: t, fence: 1 }] });
    expect((await conn.say("stopped", { task: t, fence: 1, outcome: "cancelled" })).status).toBe(200);
  }
  conn.ws.close(1000);
  // It goes away while it follows the project, so a change there tells it no more. Back without
  // following it, it is told again.
  const followed = await m.open();
  followed.ws.close(1000);
  await vi.waitFor(async () => {
    await newTask(p);
    expect(await sql(p, (s) => s.exec("SELECT * FROM node_subs").toArray())).toEqual([]);
  }, { timeout: 3000, interval: 50 });
  const again = await m.open(false);
  await vi.waitFor(async () => expect(await sql(p, (s) => s.exec("SELECT * FROM node_subs").toArray())).toHaveLength(1), { timeout: 3000, interval: 20 });
  await p.api(p.host, "POST", `/tasks/${third}/stop`, {});
  expect(await again.until("leases")).toMatchObject({ stops: [{ task: third, fence: 1 }] });
  expect((await again.say("stopped", { task: third, fence: 1, outcome: "cancelled" })).status).toBe(200);
  again.ws.close(1000);
  // Away when it is stopped, and its lease long over when it is back.
  await p.api(p.host, "POST", `/tasks/${away}/stop`, {});
  await runOut(p, away);
  const back = await m.open(false);
  expect(await back.until("leases")).toMatchObject({ project: p.room, stops: [{ task: away, fence: 1 }] });
  expect((await back.say("stopped", { task: away, fence: 1, outcome: "unconfirmed" })).status).toBe(200);
  expect((await p.api(p.host, "POST", `/tasks/${away}/allow`, {})).status).toBe(200);
  // With nothing left to answer there, it is told of nothing more, and the project stops asking.
  const told = back.got.length;
  await newTask(p);
  await vi.waitFor(async () => expect(await sql(p, (s) => s.exec("SELECT * FROM node_subs").toArray())).toEqual([]), { timeout: 3000, interval: 20 });
  expect(back.got.slice(told).filter((m) => m.type === "leases")).toEqual([]);
});

it("lets only whoever put the task here and the agent's owner stop it or allow it again", async () => {
  const p = await project();
  const [ada, bo, vi_] = [await p.member("ada"), await p.member("bo"), await p.member("vic", "viewer")];
  const task = await newTask(p, bo);
  const conn = await (await mac(ada, p)).open();
  await conn.take(task);
  const press = (who: Someone, what: string) => p.api(who, "POST", `/tasks/${task}/${what}`, {});
  // Not even the project's creator, who did neither.
  expect(await press(p.host, "stop")).toMatchObject({ status: 403, body: { error: "not_yours" } });
  expect(await press(vi_, "stop")).toMatchObject({ status: 403, body: { error: "viewer" } });
  expect((await press(bo, "stop")).body.outcome).toBeNull();
  await conn.say("stopped", { task, fence: 1, outcome: "cancelled" });
  expect(await press(p.host, "allow")).toMatchObject({ status: 403, body: { error: "not_yours" } });
  expect((await press(ada, "allow")).status).toBe(200);
  expect(await shown(p, task)).toMatchObject({ status: "open", assignee: null });
  expect((await press(ada, "nothing")).status).toBe(404);
});

it("lets the project's creator allow stopped work only once neither person who could is still able to", async () => {
  const p = await project();
  const [ada, bo, cy] = [await p.member("ada"), await p.member("bo"), await p.member("cy", "owner")];
  const [stopped, held] = [await newTask(p, bo), await newTask(p, bo)];
  const conn = await (await mac(ada, p)).open();
  for (const t of [stopped, held]) await conn.take(t);
  await p.api(bo, "POST", `/tasks/${stopped}/stop`, {});
  await conn.say("stopped", { task: stopped, fence: 1, outcome: "cancelled" });
  const allow = (who: Someone) => p.api(who, "POST", `/tasks/${stopped}/allow`, {});
  const refused = { status: 403, body: { error: "not_yours" } };
  await p.api(bo, "POST", "/leave", {});
  // Ada, whose agent had it, can still allow it.
  expect(await allow(p.host)).toMatchObject(refused);
  await sql(p, (s) => void s.exec("UPDATE members SET role = 'viewer' WHERE id = ?", ada.user));
  // Now nobody else can. It is the creator's to allow, not another Owner's, and allowing is all they may do.
  expect(await allow(cy)).toMatchObject(refused);
  expect(await p.api(p.host, "POST", `/tasks/${held}/stop`, {})).toMatchObject(refused);
  expect((await allow(p.host)).status).toBe(200);
  expect(await shown(p, stopped)).toMatchObject({ status: "open", assignee: null });
  expect((await about(p, stopped)).at(-1)).toEqual(["stop.lifted", p.host.user, { agent: "app" }]);
});

it("says which ping it answers, and none when a Stop comes unasked", async () => {
  const p = await project();
  const task = await newTask(p);
  const conn = await (await mac(p.host, p)).open();
  await conn.take(task);
  const leases = () => conn.got.filter((m) => m.type === "leases");
  conn.send({ type: "ping", id: 7, held: [{ project: p.room, task, fence: 1 }] });
  await vi.waitFor(() => expect(leases()).toEqual([{ type: "leases", project: p.room, lost: [], stops: [], ping: 7 }]));
  await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
  await vi.waitFor(() => expect(leases()[1]).toEqual({ type: "leases", project: p.room, lost: [], stops: [{ task, fence: 1 }] }));
});

it("takes no work from a Viewer's Mac or one of someone not let in, but hears how a Stop ended", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const [held, free] = [await newTask(p), await newTask(p)];
  const conn = await (await mac(ada, p)).open();
  await conn.take(held);
  await p.api(p.host, "POST", `/tasks/${held}/stop`, {});
  await sql(p, (s) => void s.exec("UPDATE members SET role = 'viewer' WHERE id = ?", ada.user));
  expect(await conn.take(free)).toEqual({ status: 403, body: { error: "viewer" } });
  expect(await conn.ping({ task: held, fence: 1 })).toEqual({ lost: [held], stops: [{ task: held, fence: 1 }] });
  expect((await conn.say("stopped", { task: held, fence: 1, outcome: "cancelled" })).status).toBe(200);
  const wim = await p.member("wim", "collaborator", false);
  const hers = await mac(wim, p);
  const out = await hers.open(false);
  expect((await out.take(free)).body).toEqual({ error: "not_live" });
  // The project refuses them too, as when they were removed since it was live.
  expect(await p.stub.nodeWork(wim.user, hers.node, "take", requestId(), { task: free, agent: "app" })).toEqual({ status: 403, body: { error: "not_member" } });
  // Nothing is noted of a project they can't work in.
  const hub = env.NODES.get(env.NODES.idFromName(wim.user));
  expect(await runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT * FROM work").toArray())).toEqual([]);
});

it("still tells a Mac of a Stop that comes after its lease ran out in a project it no longer follows", async () => {
  const p = await project();
  const task = await newTask(p);
  const conn = await (await mac(p.host, p)).open();
  await conn.take(task);
  conn.send({ type: "detach", project: p.room });
  conn.send({ type: "ping" });
  await conn.until("pong");
  await runOut(p, task);
  await runDurableObjectAlarm(p.stub);
  expect(await shown(p, task)).toMatchObject({ status: "open", assignee: null });
  // A change after the lease ran out is when the hub asks what the Mac has left.
  await newTask(p);
  await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
  expect(await conn.until("leases")).toMatchObject({ project: p.room, stops: [{ task, fence: 1 }] });
  expect((await conn.say("stopped", { task, fence: 1, outcome: "already_finished" })).status).toBe(200);
  expect((await p.api(p.host, "POST", `/tasks/${task}/allow`, {})).status).toBe(200);
});

it("ends the Stop of work whose lease ran out while its Mac was away, once that Mac is removed", async () => {
  const p = await project();
  const task = await newTask(p);
  const m = await mac(p.host, p);
  const conn = await m.open();
  await conn.take(task);
  conn.ws.close(1000);
  await runOut(p, task);
  await runDurableObjectAlarm(p.stub);
  const left = vi.spyOn(Room.prototype, "nodeLeft");
  const removed = vi.spyOn(Room.prototype, "nodeRemoved");
  await m.open();
  await vi.waitFor(() => expect(left).toHaveBeenCalled(), { timeout: 3000 });
  await Promise.all(left.mock.results.map((r) => r.value));
  expect((await call(p.host, "DELETE", `/api/nodes/${m.node}`)).status).toBe(200);
  await vi.waitFor(() => expect(removed).toHaveBeenCalled(), { timeout: 3000 });
  await Promise.all(removed.mock.results.map((r) => r.value));
  await p.api(p.host, "POST", `/tasks/${task}/stop`, {});
  expect((await p.api(p.host, "POST", `/tasks/${task}/allow`, {})).status).toBe(200);
});

it("puts back a removed Mac's work and ends its Stops as unconfirmed, even when the project was down", async () => {
  const p = await project();
  const [stopped, working] = [await newTask(p), await newTask(p)];
  const m = await mac(p.host, p);
  const conn = await m.open();
  for (const t of [stopped, working]) await conn.take(t);
  await p.api(p.host, "POST", `/tasks/${stopped}/stop`, {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const told = vi.spyOn(Room.prototype, "nodeRemoved").mockImplementationOnce(() => { throw new Error("down"); });
  expect((await call(p.host, "DELETE", `/api/nodes/${m.node}`)).status).toBe(200);
  await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1), { timeout: 3000 });
  const hub = env.NODES.get(env.NODES.idFromName(p.host.user));
  // It is told again a minute later.
  await vi.waitFor(() => runInDurableObject(hub, (_, state) => {
    expect(state.storage.sql.exec<{ tell: number }>("SELECT tell FROM work").one().tell).toBeGreaterThan(Date.now() + 50_000);
  }));
  await runInDurableObject(hub, (_, state) => void state.storage.sql.exec("UPDATE work SET tell = 1"));
  await runDurableObjectAlarm(hub);
  await vi.waitFor(async () => expect(await shown(p, working)).toMatchObject({ status: "open", assignee: null }), { timeout: 3000 });
  expect((await p.api(p.host, "POST", `/tasks/${stopped}/stop`, {})).body).toEqual({ task: stopped, outcome: "unconfirmed" });
  expect(await runInDurableObject(hub, (_, state) => state.storage.sql.exec("SELECT * FROM work").toArray())).toEqual([]);
});

it("puts back work whose take landed as its Mac was revoked", async () => {
  const p = await project();
  const task = await newTask(p);
  const m = await mac(p.host, p);
  const conn = await m.open();
  const real = Room.prototype.nodeWork;
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  const asked = vi.spyOn(Room.prototype, "nodeWork").mockImplementation(async function (this: Room, ...args) {
    await gate;
    return real.apply(this, args);
  });
  const told = vi.spyOn(Room.prototype, "nodeRemoved");
  conn.send({ type: "take", project: p.room, id: requestId(), task, agent: "app" });
  await vi.waitFor(() => expect(asked).toHaveBeenCalled(), { timeout: 3000 });
  await call(p.host, "DELETE", `/api/nodes/${m.node}`);
  await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(1), { timeout: 3000 });
  go();
  await vi.waitFor(() => expect(told).toHaveBeenCalledTimes(2), { timeout: 3000 });
  await vi.waitFor(async () => expect((await about(p, task)).map(([k]: string[]) => k)).toEqual(["lease.taken", "lease.ended"]), { timeout: 3000 });
  expect(await shown(p, task)).toMatchObject({ status: "open" });
});

it("puts back what someone's Macs had taken when they leave the project", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const [task, mine] = [await newTask(p), await newTask(p)];
  await (await (await mac(ada, p)).open()).take(task);
  await (await (await mac(p.host, p)).open()).take(mine);
  expect((await p.api(ada, "POST", "/leave", {})).status).toBe(204);
  expect(await shown(p, task)).toMatchObject({ status: "open", assignee: null });
  expect(await shown(p, mine)).toMatchObject({ status: "in_progress", assignee: "app" });
});

it("erases who held what with the log when the creator's account goes", async () => {
  const p = await project();
  const conn = await (await mac(p.host, p)).open();
  await conn.take(await newTask(p));
  const tables = () => sql(p, (s) => s.exec("SELECT name FROM sqlite_master WHERE name = 'leases'").toArray());
  expect(await tables()).toHaveLength(1);
  await env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user)).markDeleted();
  await p.stub.closeItemShares(p.host.user);
  expect(await tables()).toEqual([]);
  // A ping from a Mac still connected doesn't make it again.
  expect(await conn.ping({ task: "t-1", fence: 1 })).toEqual({ lost: ["t-1"], stops: [] });
  expect(await tables()).toEqual([]);
});
