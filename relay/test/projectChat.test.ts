import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS_MAX, logTables, MESSAGES_PAGE } from "../src/projectLog";
import { call, clerk, mockClerk, person, project, requestId, socket, type Msg, type Someone } from "./projectFixture";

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

it("deletes every message its writer posted under one id, in each channel, and no one else's", async () => {
  const p = await project();
  const [ada, bo] = [await p.member("ada"), await p.member("bo")];
  const { id: channel } = (await p.api(p.host, "POST", "/channels", { name: "Design" })).body;
  const id = requestId();
  const post = async (who: Someone, body: Msg) => {
    await p.api(who, "POST", "/messages", { id, ...body });
    // Ids are remembered for days, then forgotten, so the same one can be posted again.
    await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM request_ids WHERE id = ?", id));
  };
  const events = async () => (await p.api(p.host, "GET", "/events")).body.events as Msg[];
  await post(ada, { text: "first" });
  await post(ada, { text: "second" });
  await post(bo, { text: "Bo's" });
  await post(ada, { channel, text: "third" });
  expect(texts(await events())).toEqual(["first", "second", "Bo's", "third"]);

  const gone = await p.api(ada, "DELETE", `/messages/${id}`, {});
  expect(gone.status).toBe(200);
  expect(texts(await events())).toEqual(["Bo's"]);
  const deletes = async () => (await events()).filter((e) => e.kind === "message_deleted").map((e) => e.ref).sort();
  expect(await deletes()).toEqual([channel, "general"].sort());
  // Asked again, it answers the same and records nothing more.
  expect(await p.api(ada, "DELETE", `/messages/${id}`, {})).toEqual(gone);
  expect(await deletes()).toHaveLength(2);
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

it("removes a channel nothing was said in, for an Owner, and tells those who could read it", async () => {
  const p = await project();
  const [ada, bo, olive] = [await p.member("ada"), await p.member("bo"), await p.member("olive", "owner")];
  const add = async (body: Msg) => (await p.api(p.host, "POST", "/channels", body)).body.id;
  const [open, secret, used] = [await add({ name: "Open" }), await add({ name: "Secret", people: [ada.user] }), await add({ name: "Used" })];
  await p.api(ada, "POST", "/messages", { channel: used, text: "hi" });
  const remove = async (who: Someone, id: string) => (await p.api(who, "DELETE", `/channels/${id}`, {})).body;
  expect(await remove(ada, open)).toEqual({ error: "owner_only" });
  expect(await remove(p.host, "general")).toEqual({ error: "general" });
  expect(await remove(p.host, used)).toEqual({ error: "channel_used" });
  // An Owner outside a private channel isn't told it exists.
  expect(await remove(olive, secret)).toEqual({ error: "no_channel" });
  // Each answer says what the channel was, for an Undo.
  const change = async (id: string, body: Msg) => (await p.api(p.host, "PATCH", `/channels/${id}`, body)).body;
  expect(await change(open, { agents: ["moss"] })).toEqual({ id: open, seq: expect.any(Number), was: { id: open, name: "Open", agents: null, people: null } });
  expect(await change(secret, { name: "Hush" })).toEqual({ id: secret, seq: expect.any(Number), was: { id: secret, name: "Secret", agents: null, people: [ada.user] } });
  expect(await remove(p.host, open)).toEqual({ id: open, seq: expect.any(Number), was: { id: open, name: "Open", agents: ["moss"], people: null } });
  expect(await remove(p.host, secret)).toEqual({ id: secret, seq: expect.any(Number), was: { id: secret, name: "Hush", agents: null, people: [ada.user] } });
  expect((await p.api(p.host, "GET", "/channels")).body.channels.map((c: Msg) => c.name)).toEqual(["General", "Used"]);
  const left = async (who: Someone) => (await p.api(who, "GET", "/events")).body.events.filter((e: Msg) => e.kind === "channel_left").map((e: Msg) => e.ref);
  expect([await left(p.host), await left(ada), await left(bo)]).toEqual([[open, secret], [open, secret], [open]]);
  expect(JSON.stringify((await p.api(bo, "GET", "/events")).body)).not.toContain("Secret");
});

describe("a reply from a shared item's page", () => {
  const share = "e".repeat(32);
  const sealed = "C".repeat(60);
  async function shared(moved: boolean) {
    const p = await project({ moved });
    expect((await p.rooms("POST", `/shares/${share}`, { visibility: "anyone", level: "floor", sealed: "A".repeat(40) })).status).toBe(201);
    const reply = (who: Someone, body: Msg) => call(who, "POST", `/api/rooms/${p.room}/shares/${share}/reply`, body);
    const said = async (who = p.host) => (await p.api(who, "GET", "/events")).body.events.filter((e: Msg) => e.kind === "message");
    return { ...p, reply, said };
  }

  it("is in a moved project's chat under its writer, once, for everyone there", async () => {
    const p = await shared(true);
    const ada = await p.member("ada");
    const bo = await p.member("bo");
    const live = await socket(p.room, bo, 0);
    // The relay can't read one sealed for the host's Mac, so the page is told to send its words.
    expect(await p.reply(ada, { id: "reply-0000000001", sealed })).toEqual({ status: 409, body: { error: "tasks_on_server" } });
    const words = { id: "reply-0000000001", text: "Reply on the shared task demo-1\n\nLooks good" };
    for (let i = 0; i < 2; i++) expect(await p.reply(ada, words)).toEqual({ status: 201, body: { status: "posted" } });
    expect(await p.said(bo)).toEqual([expect.objectContaining({ by: ada.user, ref: "general", data: words })]);
    await live.until((m) => m.kind === "message" && m.data.id === words.id && m.by === ada.user);
    expect((await p.reply(p.host, { id: "reply-0000000002", text: "Mine" })).status).toBe(201);
    expect((await p.said()).map((e: Msg) => e.by)).toEqual([ada.user, p.host.user]);
    // Someone else can't take an id that was used.
    expect(await p.reply(bo, words)).toEqual({ status: 409, body: { error: "id_used" } });
    await runInDurableObject(p.stub, (_, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM frames WHERE json_extract(frame, '$.type') = 'share-reply'").one()).toEqual({ n: 0 });
    });
  });

  it("is refused from anyone who can't write there, and once the link is revoked", async () => {
    const p = await shared(true);
    const viewer = await p.member("vi", "viewer");
    const waiting = await p.member("wa", "collaborator", false);
    const words = { id: "reply-0000000001", text: "Hello" };
    expect(await p.reply(viewer, words)).toEqual({ status: 403, body: { error: "viewer" } });
    expect((await p.reply(waiting, words)).status).toBe(403);
    expect((await p.reply(await person("eve"), words)).status).toBe(403);
    for (const text of ["", "   ", 7, "x".repeat(13_000)]) expect(await p.reply(p.host, { id: "reply-0000000001", text })).toEqual({ status: 400, body: { error: "bad_reply" } });
    expect((await p.reply(p.host, { ...words, sealed })).status).toBe(400);
    expect((await p.rooms("DELETE", `/shares/${share}`)).status).toBe(204);
    expect((await p.reply(p.host, words)).status).toBe(404);
    expect(await p.said()).toEqual([]);
  });

  it("is refused when the link is revoked, or its writer made a Viewer or removed, while Clerk is asked who they are", async () => {
    const p = await shared(true);
    const during = async (who: Someone, change: () => Promise<unknown>) => {
      // Asked again only once what Clerk said last is old.
      await runInDurableObject(p.stub, (_, state) => void state.storage.sql.exec("UPDATE people SET checked = 0"));
      let open = () => {};
      clerk.gate = new Promise<void>((r) => { open = r; });
      const asked = clerk.asked;
      const answer = p.reply(who, { id: "reply-0000000001", text: "Hello" });
      await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
      clerk.gate = null;
      await change();
      open();
      return answer;
    };
    const ada = await p.member("ada");
    const bo = await p.member("bo");
    expect(await during(ada, () => p.join(ada, "viewer"))).toEqual({ status: 403, body: { error: "viewer" } });
    expect(await during(bo, () => p.rooms("DELETE", `/members/${bo.user}`))).toMatchObject({ status: 403 });
    expect(await during(p.host, () => p.rooms("DELETE", `/shares/${share}`))).toMatchObject({ status: 404 });
    expect(await p.said()).toEqual([]);
  });

  it("isn't taken in words by a project that hasn't moved, whose chat only its host's Mac reads", async () => {
    const p = await shared(false);
    expect(await p.reply(p.host, { id: "reply-0000000001", text: "Hello" })).toEqual({ status: 409, body: { error: "tasks_not_here" } });
  });
});
