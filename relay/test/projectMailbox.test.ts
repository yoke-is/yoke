import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { limits, ProjectLog } from "../src/projectLog";
import { mockClerk, project, requestId, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
type P = Awaited<ReturnType<typeof project>>;
async function ask(p: P, from: Someone, to: Someone, more: Msg = {}): Promise<string> {
  const res = await p.api(from, "POST", "/messages", { text: "Fix the build", to: { member: to.user, agent: "moss" }, ...more });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}
const set = (p: P, who: Someone, id: string, state: string) => p.api(who, "PATCH", `/requests/${id}`, { state });
const listed = async (p: P, who: Someone) => (await p.api(who, "GET", "/requests")).body.requests as Msg[];
/** Makes everything in the mailbox `days` old. */
const age = (p: P, days: number) => runInDurableObject(p.stub, (_, ctx) => {
  for (const table of ["requests", "request_ids"]) ctx.storage.sql.exec(`UPDATE ${table} SET at = at - ?`, days * DAY);
  ctx.storage.sql.exec("UPDATE requests SET taken = taken - ?", days * DAY);
});

it("holds a request until the agent's owner takes it, once, and says when it is done", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const c = await socket(p.room, ada);
  await c.until((m) => m.type === "live");
  const id = await ask(p, ada, bo);
  const [waiting] = await listed(p, bo);
  expect(waiting).toMatchObject({ id, by: ada.user, to: { member: bo.user, agent: "moss" }, text: "Fix the build", channel: "general", state: "waiting" });
  expect(waiting.expires - waiting.at).toBe(7 * DAY);
  // Two of Bo's Macs take it at once.
  const takes = await Promise.all([set(p, bo, id, "taken"), set(p, bo, id, "taken")]);
  expect(takes.map((t) => t.status).sort()).toEqual([200, 409]);
  expect((await set(p, ada, id, "cancelled")).body).toEqual({ error: "request_taken" });
  expect((await set(p, bo, id, "done")).status).toBe(200);
  await c.until((m) => m.data?.state === "done");
  expect(c.events().filter((e) => e.kind === "request").map((e) => e.data)).toEqual([{ id, state: "taken" }, { id, state: "done" }]);
  expect(await listed(p, ada)).toMatchObject([{ id, state: "done" }]);
});

it("lets the agent's owner alone cancel a request once it is taken", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const id = await ask(p, ada, bo);
  await set(p, bo, id, "taken");
  expect((await set(p, ada, id, "cancelled")).body).toEqual({ error: "request_taken" });
  expect((await set(p, bo, id, "cancelled")).status).toBe(200);
  expect(await listed(p, ada)).toMatchObject([{ id, state: "cancelled" }]);
  expect((await set(p, bo, id, "done")).body).toEqual({ error: "request_cancelled" });
  const done = await ask(p, ada, bo);
  for (const state of ["taken", "done"]) await set(p, bo, done, state);
  expect((await set(p, bo, done, "cancelled")).body).toEqual({ error: "request_done" });
});

it("expires a request after 7 days by itself, and tells whoever sent it", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const id = await ask(p, ada, bo);
  await age(p, 6.9);
  await runDurableObjectAlarm(p.stub);
  expect(await listed(p, ada)).toMatchObject([{ state: "waiting" }]);
  // Set to wake for it with no socket open, whose own checks would wake it sooner.
  const alarm = await runInDurableObject(p.stub, (_, ctx) => ctx.storage.getAlarm());
  expect(Math.abs(alarm! - (Date.now() + 0.1 * DAY))).toBeLessThan(60_000);
  const c = await socket(p.room, ada);
  await c.until((m) => m.type === "live");
  await age(p, 0.2);
  await runDurableObjectAlarm(p.stub);
  expect((await c.until((m) => m.kind === "request")).data).toEqual({ id, state: "expired", reason: "time" });
  expect(await listed(p, ada)).toMatchObject([{ id, state: "expired", reason: "time" }]);
  expect((await set(p, bo, id, "taken")).body).toEqual({ error: "request_expired" });
});

it("ends a request taken 7 days ago and never finished as unconfirmed, and never sends it again", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const id = await ask(p, ada, bo);
  await age(p, 6);
  expect((await set(p, bo, id, "taken")).status).toBe(200);
  // The limit counts from the take: 12.9 days after it was sent, it is still running.
  await age(p, 6.9);
  await runDurableObjectAlarm(p.stub);
  expect(await listed(p, ada)).toMatchObject([{ id, state: "taken" }]);
  const alarm = await runInDurableObject(p.stub, (_, ctx) => ctx.storage.getAlarm());
  expect(Math.abs(alarm! - (Date.now() + 0.1 * DAY))).toBeLessThan(60_000);
  const c = await socket(p.room, ada);
  await c.until((m) => m.type === "live");
  await age(p, 0.2);
  await runDurableObjectAlarm(p.stub);
  expect((await c.until((m) => m.kind === "request" && m.data?.state !== "taken")).data).toEqual({ id, state: "unconfirmed", reason: "time" });
  expect(await listed(p, ada)).toMatchObject([{ id, state: "unconfirmed", reason: "time" }]);
  expect((await set(p, bo, id, "done")).body).toEqual({ error: "request_unconfirmed" });
  expect((await set(p, ada, id, "cancelled")).body).toEqual({ error: "request_unconfirmed" });
  expect(await listed(p, bo)).toMatchObject([{ id, state: "unconfirmed" }]);
});

it("keeps a request taken late on the sender's list for 14 days from the take, not from the send", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const id = await ask(p, ada, bo);
  await age(p, 6.9);
  expect((await set(p, bo, id, "taken")).status).toBe(200);
  await age(p, 7.1);
  await runDurableObjectAlarm(p.stub);
  expect(await listed(p, ada)).toMatchObject([{ id, state: "unconfirmed" }]);
  // 14.1 days after it was sent, the next write clears out old requests; this one ended a moment ago.
  await age(p, 0.1);
  await ask(p, ada, bo);
  expect((await listed(p, ada)).filter((r) => r.id === id)).toMatchObject([{ id, state: "unconfirmed", reason: "time" }]);
  // 14 days after the take it goes.
  await age(p, 7);
  await ask(p, ada, bo);
  expect((await listed(p, ada)).filter((r) => r.id === id)).toEqual([]);
});

it("gives a project log made before requests kept their take time somewhere to keep it", () =>
  runInDurableObject(env.CREDITS.get(env.CREDITS.newUniqueId()), (_, state) => {
    state.storage.sql.exec("CREATE TABLE requests (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, channel TEXT NOT NULL, by TEXT NOT NULL, member TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', reason TEXT)");
    state.storage.sql.exec("INSERT INTO requests (id, seq, channel, by, member, agent, at, state) VALUES ('r', 1, 'general', 'ada', 'bo', 'moss', 0, 'taken')");
    const before = Date.now();
    const log = new ProjectLog(state.storage, {}, () => "host", () => {});
    // When it was taken wasn't kept, so it has the whole wait from now rather than ending at once.
    const { taken } = state.storage.sql.exec<{ taken: number }>("SELECT taken FROM requests").one();
    expect(taken).toBeGreaterThanOrEqual(before);
    expect(log.due()).toBe(taken + 7 * DAY);
    new ProjectLog(state.storage, {}, () => "host", () => {});
    expect(state.storage.sql.exec("SELECT taken FROM requests").one()).toEqual({ taken });
  }));

it("refuses to take a request that is past its time even before the alarm ran", async () => {
  const p = await project();
  const bo = await p.member("bo");
  const id = await ask(p, p.host, bo);
  await age(p, 7.1);
  expect((await set(p, bo, id, "taken")).body).toEqual({ error: "request_expired" });
});

it("remembers a request's id for 14 days, so a late resend doesn't ask again", async () => {
  const p = await project();
  const bo = await p.member("bo");
  const id = requestId();
  await ask(p, p.host, bo, { id });
  await age(p, 13.9);
  await ask(p, p.host, bo, { id });
  expect(await listed(p, bo)).toMatchObject([{ id, state: "expired" }]);
  await age(p, 0.2);
  await ask(p, p.host, bo, { id });
  expect(await listed(p, bo)).toMatchObject([{ id, state: "waiting" }]);
  // Taken on the last day of its wait, it may run nearly twice the wait: its id is kept that long.
  await age(p, 6.9);
  await set(p, bo, id, "taken");
  await age(p, 6.9);
  const again = await p.api(p.host, "POST", "/messages", { id, text: "x", to: { member: bo.user, agent: "moss" } });
  expect(again.status).toBe(201);
  expect(await listed(p, bo)).toMatchObject([{ id, state: "taken" }]);
  // Were its id forgotten anyway, the request still running isn't asked twice.
  await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM request_ids WHERE id = ?", id));
  expect((await p.api(p.host, "POST", "/messages", { id, text: "x", to: { member: bo.user, agent: "moss" } })).body).toEqual({ error: "id_used" });
});

it("takes both times from settings, and always keeps ids as long as a request can last, waiting then taken", () => {
  expect(limits({})).toEqual({ wait: 7 * DAY, ids: 14 * DAY });
  expect(limits({ PROJECT_REQUEST_DAYS: "1", PROJECT_ID_DAYS: "3" })).toEqual({ wait: DAY, ids: 3 * DAY });
  expect(limits({ PROJECT_REQUEST_DAYS: "20" })).toEqual({ wait: 20 * DAY, ids: 40 * DAY });
  expect(limits({ PROJECT_ID_DAYS: "7" })).toEqual({ wait: 7 * DAY, ids: 14 * DAY });
  expect(limits({ PROJECT_ID_DAYS: "10" })).toEqual({ wait: 7 * DAY, ids: 14 * DAY });
});

it("lets only the sender or the agent's owner cancel, and only the owner take", async () => {
  const p = await project();
  const [ada, bo, cy] = [await p.member("ada"), await p.member("bo"), await p.member("cy")];
  const id = await ask(p, ada, bo);
  for (const [who, state] of [[cy, "taken"], [cy, "cancelled"], [p.host, "cancelled"], [ada, "taken"]] as const) {
    expect((await set(p, who, id, state)).body).toEqual({ error: "not_yours" });
  }
  expect((await set(p, bo, id, "done")).body).toEqual({ error: "request_waiting" });
  expect((await set(p, bo, id, "expired")).body).toEqual({ error: "bad_state" });
  expect((await set(p, ada, id, "cancelled")).status).toBe(200);
  expect((await set(p, bo, id, "taken")).body).toEqual({ error: "request_cancelled" });
  expect((await set(p, bo, await ask(p, ada, bo), "cancelled")).status).toBe(200);
  expect(await listed(p, cy)).toEqual([]);
});

it("keeps a private channel's requests inside it", async () => {
  const p = await project();
  const [ada, bo, vic] = [await p.member("ada"), await p.member("bo"), await p.member("vic", "viewer")];
  const channel = (await p.api(p.host, "POST", "/channels", { name: "Secret", people: [ada.user, bo.user], agents: ["moss"] })).body.id;
  const send = (to: Msg, at = channel) => p.api(p.host, "POST", "/messages", { channel: at, text: "x", to });
  expect((await send({ member: bo.user, agent: "fern" })).body).toEqual({ error: "agent_not_in_channel" });
  expect((await send({ member: vic.user, agent: "moss" }, "general")).body).toEqual({ error: "no_agent" });
  expect((await send({ member: "user_nobody", agent: "moss" }, "general")).body).toEqual({ error: "no_agent" });
  const id = await ask(p, ada, bo, { channel });
  await p.api(p.host, "PATCH", `/channels/${channel}`, { people: [ada.user] });
  expect((await send({ member: bo.user, agent: "moss" })).body).toEqual({ error: "no_agent" });
  expect(await listed(p, bo)).toEqual([]);
  expect((await set(p, bo, id, "taken")).body).toEqual({ error: "no_request" });
  expect(JSON.stringify((await p.api(bo, "GET", "/events")).body)).not.toContain(id);
});

it("expires what waits for a stopped agent, and nobody else's", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const moss = await ask(p, ada, bo);
  const fern = await ask(p, ada, bo, { to: { member: bo.user, agent: "fern" } });
  const running = await ask(p, ada, bo);
  await set(p, bo, running, "taken");
  expect((await p.api(ada, "POST", "/requests/stop", {})).body).toEqual({ expired: [] });
  expect((await p.api(bo, "POST", "/requests/stop", { name: "moss" })).body).toEqual({ expired: [moss] });
  expect(await listed(p, ada)).toMatchObject([{ state: "expired", reason: "stopped" }, { id: fern, state: "waiting" }, { state: "taken" }]);
});

it("settles the requests of someone removed", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const theirs = await ask(p, bo, p.host);
  const waiting = await ask(p, ada, bo);
  const running = await ask(p, ada, bo);
  await set(p, bo, running, "taken");
  const c = await socket(p.room, bo);
  await c.until((m) => m.type === "live");
  const before = c.events().length;
  await p.rooms("DELETE", `/members/${bo.user}`);
  await c.closed;
  expect(c.events()).toHaveLength(before);
  expect(await listed(p, p.host)).toMatchObject([{ id: theirs, state: "cancelled", reason: "removed" }]);
  expect(await listed(p, ada)).toMatchObject([{ id: waiting, state: "expired", reason: "removed" }, { id: running, state: "unconfirmed", reason: "removed" }]);
});

it("never runs a request whose message was deleted before it was taken, and lets one already taken finish", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const [waiting, taken] = [await ask(p, ada, bo), await ask(p, ada, bo)];
  await set(p, bo, taken, "taken");
  // Bo's agent has it, but the words are Ada's to delete.
  expect((await p.api(bo, "DELETE", `/messages/${waiting}`, {})).body).toEqual({ error: "not_yours" });
  for (const id of [waiting, taken]) expect((await p.api(ada, "DELETE", `/messages/${id}`, {})).status).toBe(200);
  for (const who of [ada, bo]) expect(await listed(p, who)).toEqual([]);
  expect((await set(p, bo, waiting, "taken")).body).toEqual({ error: "request_cancelled" });
  expect((await set(p, bo, taken, "done")).status).toBe(200);
  const { events } = (await p.api(bo, "GET", "/events")).body;
  expect(events.filter((e: Msg) => e.kind === "request").map((e: Msg) => e.data)).toEqual([{ id: taken, state: "taken" }, { id: waiting, state: "cancelled" }, { id: taken, state: "done" }]);
  expect(JSON.stringify(events)).not.toContain("Fix the build");
});

it("keeps a channel whose messages were all deleted, so an agent that took a request there can finish", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const { id: channel } = (await p.api(p.host, "POST", "/channels", { name: "Builds" })).body;
  const id = await ask(p, ada, bo, { channel });
  await set(p, bo, id, "taken");
  expect((await p.api(ada, "DELETE", `/messages/${id}`, {})).status).toBe(200);
  expect((await p.api(p.host, "DELETE", `/channels/${channel}`, {})).body).toEqual({ error: "channel_used" });
  expect((await set(p, bo, id, "done")).status).toBe(200);
});
