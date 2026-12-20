import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHANNELS_MAX, logTables, MESSAGES_PAGE } from "../src/projectLog";
import { call, mockClerk, project, requestId, socket, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

const texts = (events: Msg[]) => events.filter((e) => e.kind === "message").map((e) => e.data.text);

it("posts a message to everyone in the project, and reads a channel back in pages", async () => {
  const p = await project();
  const ada = await p.member("ada");
  const c = await socket(p.room, p.host);
  await c.until((m) => m.type === "live");
  const id = requestId();
  expect((await p.api(ada, "POST", "/messages", { id, text: "Hello", agent: "moss" })).body).toEqual({ id, seq: expect.any(Number) });
  await p.api(p.host, "POST", "/messages", { text: "Hi", re: id });
  const got = await c.until((m) => m.kind === "message");
  expect(got).toMatchObject({ kind: "message", ref: "general", by: ada.user, agent: "moss", data: { id, text: "Hello" } });
  for (let i = 0; i < MESSAGES_PAGE; i++) await p.api(ada, "POST", "/messages", { text: `m${i}` });
  const last = (await p.api(ada, "GET", "/channels/general/messages")).body;
  expect([last.messages.length, last.messages.at(-1).data.text, last.more]).toEqual([MESSAGES_PAGE, `m${MESSAGES_PAGE - 1}`, true]);
  const first = (await p.api(ada, "GET", `/channels/general/messages?before=${last.messages[0].seq}`)).body;
  expect([texts(first.messages), first.more]).toEqual([["Hello", "Hi"], false]);
});

it("hides a private channel from everyone outside it, whichever way they ask", async () => {
  const p = await project();
  const [ada, bo, olive] = [await p.member("ada"), await p.member("bo"), await p.member("olive", "owner")];
  const live = await socket(p.room, bo);
  await live.until((m) => m.type === "live");
  const { id } = (await p.api(p.host, "POST", "/channels", { name: "Secret", people: [ada.user] })).body;
  const path = `/channels/${id}/messages`;
  expect((await p.api(ada, "POST", "/messages", { channel: id, text: "psst" })).status).toBe(201);
  await p.api(p.host, "POST", "/messages", { text: "public" });

  const readable = async (who: Someone) => (await p.api(who, "GET", "/channels")).body.channels.map((c: Msg) => c.name);
  for (const who of [p.host, ada]) {
    expect(await readable(who)).toEqual(["General", "Secret"]);
    expect(texts((await p.api(who, "GET", path)).body.messages)).toEqual(["psst"]);
    expect(texts((await p.api(who, "GET", "/events")).body.events)).toEqual(["psst", "public"]);
  }
  // Another Owner is outside it too.
  for (const who of [bo, olive]) {
    expect(await readable(who)).toEqual(["General"]);
    const none = { status: 404, body: { error: "no_channel" } };
    expect(await p.api(who, "GET", path)).toEqual(none);
    expect(await p.api(who, "GET", "/channels/c-none/messages")).toEqual(none);
    expect(await p.api(who, "POST", "/messages", { channel: id, text: "let me in" })).toEqual(none);
    expect(JSON.stringify((await p.api(who, "GET", "/events")).body)).not.toMatch(/Secret|psst/);
    const again = await socket(p.room, who);
    await again.until((m) => m.type === "live");
    expect(texts(again.events())).toEqual(["public"]);
  }
  expect(await p.api(olive, "PATCH", `/channels/${id}`, { people: null })).toMatchObject({ status: 404 });
  await live.until((m) => m.data?.text === "public");
  expect(live.events()).toHaveLength(1);
});

it("follows a channel's people as they change", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const { id } = (await p.api(p.host, "POST", "/channels", { name: "Plans" })).body;
  const c = await socket(p.room, bo);
  await c.until((m) => m.type === "live");
  await p.api(bo, "POST", "/messages", { channel: id, text: "open" });
  expect((await p.api(p.host, "PATCH", `/channels/${id}`, { people: [ada.user] })).status).toBe(200);
  const left = await c.until((m) => m.kind === "channel_left");
  expect(left).toMatchObject({ ref: id, data: { member: bo.user } });
  await p.api(ada, "POST", "/messages", { channel: id, text: "closed" });
  // What was said while it was open is hidden from them now too.
  expect(texts((await p.api(bo, "GET", "/events")).body.events)).toEqual([]);
  await p.api(p.host, "PATCH", `/channels/${id}`, { people: [ada.user, bo.user] });
  await c.until((m) => m.kind === "channel" && m.seq > left.seq);
  expect(texts(c.events())).toEqual(["open"]);
  expect(texts((await p.api(bo, "GET", `/channels/${id}/messages`)).body.messages)).toEqual(["open", "closed"]);
  // Nobody else hears who was taken out.
  expect(JSON.stringify((await p.api(ada, "GET", "/events")).body)).not.toContain("channel_left");
});

it("never opens a private channel to everyone, which would show them what was said in private", async () => {
  const p = await project();
  const [olive, vic] = [await p.member("olive", "owner"), await p.member("vic", "viewer")];
  const { id } = (await p.api(olive, "POST", "/channels", { name: "Secret", people: [] })).body;
  await p.api(olive, "POST", "/messages", { channel: id, text: "psst" });
  for (const who of [olive, p.host]) expect(await p.api(who, "PATCH", `/channels/${id}`, { people: null })).toEqual({ status: 409, body: { error: "private" } });
  expect((await p.api(vic, "GET", `/channels/${id}/messages`)).status).toBe(404);
  expect(JSON.stringify((await p.api(vic, "GET", "/events")).body)).not.toContain("psst");
  expect((await p.api(olive, "PATCH", `/channels/${id}`, { name: "Still private" })).status).toBe(200);
});

it("doesn't put someone who was removed, or left, back in a private channel when they return", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo", "viewer")];
  await p.api(p.host, "POST", "/channels", { name: "Secret", people: [ada.user, bo.user] });
  await p.rooms("DELETE", `/members/${ada.user}`);
  await p.join(ada, "collaborator");
  // Raised to a role the host hasn't confirmed, Bo gives up waiting and comes back later.
  await p.join(bo, "collaborator", false);
  expect((await call(bo, "POST", `/api/rooms/${p.room}/leave`)).status).toBe(204);
  await p.join(bo, "collaborator");
  for (const who of [ada, bo]) expect((await p.api(who, "GET", "/channels")).body.channels).toHaveLength(1);
});

it("lets only Owners set channels, and keeps whoever closes one inside it", async () => {
  const p = await project();
  const [ada, olive, vic, lee] = [await p.member("ada"), await p.member("olive", "owner"), await p.member("vic", "viewer"), await p.member("lee", "lead")];
  for (const who of [ada, lee]) expect((await p.api(who, "POST", "/channels", { name: "Mine" })).body).toEqual({ error: "owner_only" });
  expect((await p.api(vic, "POST", "/messages", { text: "x" })).body).toEqual({ error: "viewer" });
  const { id } = (await p.api(olive, "POST", "/channels", { name: "Ours", agents: ["moss"], people: [] })).body;
  expect((await p.api(olive, "GET", "/channels")).body.channels[1]).toEqual({ id, name: "Ours", agents: ["moss"], people: [olive.user] });
  for (const [path, body, code] of [
    ["general", { name: "x" }, "general"], [id, { people: ["user_nobody"] }, "no_member"], [id, { name: "" }, "bad_name"], [id, {}, "no_change"],
  ] as const) expect((await p.api(olive, "PATCH", `/channels/${path}`, body)).body).toEqual({ error: code });
  expect((await p.api(olive, "POST", "/channels", { people: null })).body).toEqual({ error: "bad_name" });
  for (let i = 1; i < CHANNELS_MAX; i++) await p.api(olive, "POST", "/channels", { name: `c${i}` });
  expect((await p.api(olive, "POST", "/channels", { name: "One more" })).body).toEqual({ error: "too_many_channels" });
});

it("deletes a message for its writer: the words are gone from every read, replay and the store", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const live = await socket(p.room, bo);
  await live.until((m) => m.type === "live");
  const id = requestId();
  const sent = (await p.api(ada, "POST", "/messages", { id, text: "my password is plum", agent: "moss" })).body;
  await p.api(p.host, "POST", "/messages", { text: "Hi", re: id });

  // Not even the project's creator deletes someone else's.
  for (const who of [bo, p.host]) expect(await p.api(who, "DELETE", `/messages/${id}`, {})).toEqual({ status: 403, body: { error: "not_yours" } });
  expect(texts((await p.api(bo, "GET", "/channels/general/messages")).body.messages)).toEqual(["my password is plum", "Hi"]);
  expect((await p.api(ada, "DELETE", "/messages/never-posted", {})).body).toEqual({ error: "no_message" });

  const once = requestId();
  const gone = await p.api(ada, "DELETE", `/messages/${id}`, { id: once });
  expect(gone).toEqual({ status: 200, body: { id, seq: expect.any(Number) } });
  // Asked again, as the same request or a new one, it answers the same and records nothing more.
  expect(await p.api(ada, "DELETE", `/messages/${id}`, { id: once })).toEqual(gone);
  expect(await p.api(ada, "DELETE", `/messages/${id}`, {})).toEqual(gone);
  expect((await p.api(bo, "DELETE", `/messages/${id}`, {})).body).toEqual({ error: "not_yours" });

  expect(await live.until((m) => m.kind === "message_deleted")).toMatchObject({ seq: gone.body.seq, ref: "general", by: ada.user, data: { id } });
  const again = await socket(p.room, bo, sent.seq - 1);
  await again.until((m) => m.type === "live");
  expect(texts(again.events())).toEqual(["Hi"]);
  expect(again.events().filter((e) => e.kind === "message_deleted")).toHaveLength(1);
  for (const who of [p.host, ada, bo]) {
    expect(texts((await p.api(who, "GET", "/channels/general/messages")).body.messages)).toEqual(["Hi"]);
    expect(texts((await p.api(who, "GET", "/events")).body.events)).toEqual(["Hi"]);
  }
  const stored = await runInDurableObject(p.stub, (_, ctx) => JSON.stringify(logTables().map((t) => ctx.storage.sql.exec(`SELECT * FROM "${t}"`).toArray())));
  expect(stored).toContain("message_deleted");
  expect(stored).not.toContain("plum");
});

it("tells nobody outside a private channel that a message there was deleted", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const { id: channel } = (await p.api(p.host, "POST", "/channels", { name: "Secret", people: [ada.user] })).body;
  const { id } = (await p.api(ada, "POST", "/messages", { channel, text: "psst" })).body;
  const live = await socket(p.room, bo);
  await live.until((m) => m.type === "live");
  expect(await p.api(bo, "DELETE", `/messages/${id}`, {})).toEqual({ status: 404, body: { error: "no_message" } });
  expect((await p.api(ada, "DELETE", `/messages/${id}`, {})).status).toBe(200);
  expect((await p.api(p.host, "GET", `/channels/${channel}/messages`)).body.messages).toEqual([]);
  expect((await p.api(p.host, "GET", "/events")).body.events.at(-1)).toMatchObject({ kind: "message_deleted", ref: channel, data: { id } });
  await p.api(p.host, "POST", "/messages", { text: "public" });
  await live.until((m) => m.data?.text === "public");
  expect(live.events().map((e) => e.kind)).toEqual(["message"]);
  expect(JSON.stringify((await p.api(bo, "GET", "/events")).body)).not.toContain(id);
});
