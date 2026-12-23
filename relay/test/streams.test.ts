import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { STREAMS_MAX, tokenHash } from "../src/streams";
import { call, mockClerk, project, type Someone } from "./projectFixture";

beforeEach(mockClerk);

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const DAY = 24 * 3600_000;

/** A stream made by the creator's Mac: its id, token and what the relay answered. */
async function made(p: Awaited<ReturnType<typeof project>>, visibility = "anyone", hide = visibility === "anyone") {
  const id = hex(16);
  const token = hex(32);
  const sent = await call(p.host, "PUT", `/api/rooms/${p.room}/streams/${id}`, { visibility, hide, token_hash: await tokenHash(token) });
  return { id, token, sent, at: `/api/rooms/${p.room}/streams/${id}` };
}

/** The project's `stream` events as a member reads them. */
async function streamEvents(p: Awaited<ReturnType<typeof project>>, who: Someone) {
  const read = await call(who, "GET", `/api/projects/${p.room}/events?since=0`);
  return (read.body as { events: { kind: string; ref: string; by: string; data: Record<string, unknown> }[] }).events.filter((e) => e.kind === "stream");
}

/** A change as the Mac sends it: a pause or a narrowing alone, and a resume or a widening with the
 *  number of the one it undoes, as the answer to that one gave it. */
const change = (who: Someone | null, path: string, body: Record<string, unknown>, undone?: { body: unknown }) =>
  call(who, "PATCH", path, { ...body, ...(undone && { undoes: (undone.body as { number: number }).number }) });

it("lets only the project's creator list, make, change, pause or end a stream", async () => {
  const p = await project();
  const owner = await p.member("olga", "owner");
  const viewer = await p.member("vic", "viewer");
  const id = hex(16);
  const body = { visibility: "anyone", hide: true, token_hash: await tokenHash(hex(32)) };
  for (const who of [owner, viewer] as Someone[]) {
    expect((await call(who, "PUT", `/api/rooms/${p.room}/streams/${id}`, body)).body).toEqual({ error: "host_only" });
    expect((await call(who, "GET", `/api/rooms/${p.room}/streams`)).status).toBe(403);
  }
  expect((await call(null, "PUT", `/api/rooms/${p.room}/streams/${id}`, body)).status).toBe(401);
  const s = await made(p);
  expect(s.sent.status).toBe(201);
  for (const who of [owner, viewer] as Someone[]) {
    expect((await change(who, s.at, { visibility: "members" })).status).toBe(403);
    expect((await change(who, s.at, { state: "paused" })).status).toBe(403);
    expect((await call(who, "DELETE", s.at)).status).toBe(403);
  }
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
});

it("refuses a stream for a project that hasn't moved to the server", async () => {
  const p = await project({ moved: false });
  expect((await made(p)).sent).toEqual({ status: 409, body: { error: "tasks_not_here" } });
});

it("works out the level itself, whatever a client sends, and ends a stream 7 days after it starts", async () => {
  const p = await project();
  const before = Date.now();
  const s = await made(p);
  const ends = (s.sent.body as { ends_at: number }).ends_at;
  expect(s.sent).toEqual({ status: 201, body: { visibility: "anyone", hide: true, level: "full", state: "live", ends_at: ends, viewers: 0 } });
  expect(ends - before).toBeGreaterThanOrEqual(7 * DAY);
  expect(ends - Date.now()).toBeLessThanOrEqual(7 * DAY);
  const m = await made(p, "members");
  expect(m.sent.body).toMatchObject({ visibility: "members", hide: false, level: "none" });
  // A level from the client is never taken: an older Mac's body is refused whole.
  const sent = await call(p.host, "PUT", `/api/rooms/${p.room}/streams/${hex(16)}`, { visibility: "anyone", hide: true, level: "none", token_hash: await tokenHash(hex(32)) });
  expect(sent.body).toEqual({ error: "bad_stream" });
  // Narrowed to members it shows the project as it is; widened back, it hides again.
  const narrowed = await change(p.host, s.at, { visibility: "members" });
  expect(narrowed.body).toMatchObject({ visibility: "members", level: "none" });
  expect((await change(p.host, s.at, { visibility: "anyone" }, narrowed)).body).toMatchObject({ visibility: "anyone", level: "full" });
  // Its 7 days are up.
  await runInDurableObject(p.stub, (_, state) => { state.storage.sql.exec("UPDATE streams SET ends_at = ? WHERE id = ?", Date.now(), s.id); });
  expect((await change(p.host, s.at, { state: "paused" })).status).toBe(404);
  const listed = await call(p.host, "GET", `/api/rooms/${p.room}/streams`);
  expect((listed.body as { streams: { id: string }[] }).streams.map((x) => x.id)).toEqual([m.id]);
  const hash = await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec<{ token_hash: string | null }>("SELECT token_hash FROM streams WHERE id = ?", s.id).one().token_hash);
  expect(hash).toBeNull();
});

it("refuses a stream for anyone without Hide sensitive data, and one for a domain until its check exists", async () => {
  const p = await project();
  const hash = await tokenHash(hex(32));
  const put = (body: Record<string, unknown>) => call(p.host, "PUT", `/api/rooms/${p.room}/streams/${hex(16)}`, body);
  expect((await put({ visibility: "anyone", hide: false, token_hash: hash })).body).toEqual({ error: "needs_hide" });
  expect((await put({ visibility: "domain", hide: true, token_hash: hash })).body).toEqual({ error: "visibility_unavailable" });
  expect((await put({ visibility: "members", hide: true, token_hash: hash })).body).toEqual({ error: "bad_stream" });
  expect((await put({ visibility: "members", hide: false, token_hash: "secret" })).body).toEqual({ error: "bad_stream" });
});

it("never widens a members stream to anyone, which would show the project unhidden", async () => {
  const p = await project();
  const s = await made(p, "members");
  expect(s.sent.status).toBe(201);
  const narrowed = await change(p.host, s.at, { visibility: "members" });
  expect((await change(p.host, s.at, { visibility: "anyone" }, narrowed)).body).toEqual({ error: "needs_hide" });
  expect((await change(p.host, s.at, { visibility: "domain" })).body).toEqual({ error: "visibility_unavailable" });
  expect((await change(p.host, s.at, { visibility: "members", state: "paused" })).body).toEqual({ error: "bad_stream" });
});

it("pauses and resumes a stream", async () => {
  const p = await project();
  const s = await made(p);
  const paused = await change(p.host, s.at, { state: "paused" });
  expect(paused.body).toMatchObject({ state: "paused" });
  expect((await change(p.host, s.at, { state: "stopped" })).body).toEqual({ error: "bad_stream" });
  const listed = await call(p.host, "GET", `/api/rooms/${p.room}/streams`);
  expect(listed.body).toEqual({ streams: [{ id: s.id, visibility: "anyone", hide: true, level: "full", state: "paused", ends_at: expect.any(Number), viewers: 0 }] });
  expect((await change(p.host, s.at, { state: "live" }, paused)).body).toMatchObject({ state: "live" });
});

// Each pair ends exposure, then opens it again.
for (const [ends, opens] of [[{ state: "paused" }, { state: "live" }], [{ visibility: "members" }, { visibility: "anyone" }]]) {
  const [close, open] = [Object.values(ends)[0], Object.values(opens)[0]];

  it(`takes "${open}" only when it undoes the newest "${close}", so one held up on the way never beats another`, async () => {
    const p = await project();
    const s = await made(p);
    const first = await change(p.host, s.at, ends);
    // A second one, from this Mac or another, that finds nothing to change still counts.
    const second = await change(p.host, s.at, ends);
    expect(await change(p.host, s.at, opens, first)).toEqual({ status: 409, body: { error: "late_change" } });
    const listed = (await call(p.host, "GET", `/api/rooms/${p.room}/streams`)).body as { streams: unknown[] };
    expect(listed.streams[0]).toMatchObject(ends);
    expect((await change(p.host, s.at, opens, second)).body).toMatchObject(opens);
    // Open already, there is nothing to undo, whichever it names.
    expect((await change(p.host, s.at, opens, first)).body).toMatchObject(opens);
    // Sent again after its answer was lost, it changes nothing. After a newer one, it is refused.
    expect((await change(p.host, s.at, opens, second)).body).toMatchObject(opens);
    await change(p.host, s.at, ends);
    expect((await change(p.host, s.at, opens, second)).body).toEqual({ error: "late_change" });
    for (const n of [undefined, null, "4", 1.5, -1, 2 ** 60]) {
      expect((await call(p.host, "PATCH", s.at, { ...opens, undoes: n })).body).toEqual({ error: "bad_stream" });
    }
    // Nor is one that says more than it should, though it names the newest.
    const newest = await change(p.host, s.at, ends);
    expect((await change(p.host, s.at, { ...opens, change: 7 }, newest)).body).toEqual({ error: "bad_stream" });
    expect((await call(p.host, "PATCH", s.at, { ...opens, undoes: 1e15 })).body).toEqual({ error: "late_change" });
  });

  it(`always takes "${close}", whatever comes with it`, async () => {
    const p = await project();
    const s = await made(p);
    expect(await call(p.host, "PATCH", s.at, { ...ends, change: 7 })).toMatchObject({ status: 200, body: ends });
    for (const undoes of [undefined, 0, -1, 1.5, "7", null, 2 ** 60]) {
      const ended = await call(p.host, "PATCH", s.at, { ...ends, undoes });
      expect(ended).toMatchObject({ status: 200, body: ends });
      expect((await change(p.host, s.at, opens, ended)).body).toMatchObject(opens);
    }
  });
}

it("numbers pauses and narrowings apart, so neither holds up what undoes the other", async () => {
  const p = await project();
  const s = await made(p);
  const paused = await change(p.host, s.at, { state: "paused" });
  const narrowed = await change(p.host, s.at, { visibility: "members" });
  await change(p.host, s.at, { visibility: "members" });
  expect((await change(p.host, s.at, { state: "live" }, paused)).body).toMatchObject({ state: "live", visibility: "members" });
  expect((await change(p.host, s.at, { visibility: "anyone" }, narrowed)).body).toEqual({ error: "late_change" });
});

it("keeps a stream made before pauses had numbers", async () => {
  const p = await project();
  const s = await made(p);
  await runInDurableObject(p.stub, (_, state) => { for (const c of ["state_change", "visibility_change"]) state.storage.sql.exec(`ALTER TABLE streams DROP COLUMN ${c}`); });
  expect((await change(p.host, s.at, { state: "paused" })).body).toMatchObject({ state: "paused", number: 1 });
});

it("tells every member of each start, change, pause and stop, never with the token", async () => {
  const p = await project();
  const viewer = await p.member("vic", "viewer");
  const s = await made(p);
  await change(p.host, s.at, { visibility: "members" });
  await change(p.host, s.at, { state: "paused" });
  await change(p.host, s.at, { state: "live" }, await change(p.host, s.at, { state: "paused" }));
  await call(p.host, "DELETE", s.at);
  await call(p.host, "DELETE", s.at);
  const events = await streamEvents(p, viewer);
  expect(events.map((e) => ({ ref: e.ref, by: e.by, data: e.data }))).toEqual([
    { ref: s.id, by: p.host.user, data: { visibility: "anyone", hide: true, state: "live" } },
    { ref: s.id, by: p.host.user, data: { visibility: "members", hide: true, state: "live" } },
    { ref: s.id, by: p.host.user, data: { visibility: "members", hide: true, state: "paused" } },
    { ref: s.id, by: p.host.user, data: { visibility: "members", hide: true, state: "live" } },
    { ref: s.id, by: p.host.user, data: { visibility: "members", hide: true, state: "ended" } },
  ]);
  const said = JSON.stringify(events);
  expect(said).not.toContain(s.token);
  expect(said).not.toContain(await tokenHash(s.token));
});

it("ends a stream for good: its token's hash goes, its id is never reused, and ending it again is fine", async () => {
  const p = await project();
  const s = await made(p);
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
  const hash = await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec<{ token_hash: string | null }>("SELECT token_hash FROM streams WHERE id = ?", s.id).one().token_hash);
  expect(hash).toBeNull();
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
  expect((await change(p.host, s.at, { visibility: "members" })).status).toBe(404);
  const again = await call(p.host, "PUT", s.at, { visibility: "anyone", hide: true, token_hash: await tokenHash(s.token) });
  expect(again.body).toEqual({ error: "stream_id_used" });
});

it("answers the Mac's retry of a create, and takes no second token on the same id", async () => {
  const p = await project();
  const s = await made(p);
  const body = { visibility: "anyone", hide: true, token_hash: await tokenHash(s.token) };
  expect((await call(p.host, "PUT", s.at, body)).status).toBe(200);
  expect((await call(p.host, "PUT", s.at, { ...body, token_hash: await tokenHash(hex(32)) })).body).toEqual({ error: "stream_id_used" });
});

it(`keeps at most ${STREAMS_MAX} live streams in a project`, async () => {
  const p = await project();
  const live = [];
  for (let i = 0; i < STREAMS_MAX; i++) live.push(await made(p));
  expect((await made(p)).sent.body).toEqual({ error: "too_many_streams" });
  expect((await call(p.host, "DELETE", live[0].at)).status).toBe(204);
  expect((await made(p)).sent.status).toBe(201);
});

it("ends the streams the earlier routes made, and keeps their ids ended", async () => {
  const p = await project();
  const old = hex(16);
  await runInDurableObject(p.stub, (_, state) => {
    const sql = state.storage.sql;
    sql.exec("CREATE TABLE streams (id TEXT PRIMARY KEY, visibility TEXT NOT NULL, domain TEXT, hide INTEGER NOT NULL, level TEXT NOT NULL, publish_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_frame_at INTEGER, ended INTEGER NOT NULL DEFAULT 0)");
    sql.exec("INSERT INTO streams (id, visibility, hide, level, publish_hash, created_at) VALUES (?, 'anyone', 1, 'full', ?, 1)", old, "ab".repeat(32));
  });
  expect((await call(p.host, "GET", `/api/rooms/${p.room}/streams`)).body).toEqual({ streams: [] });
  expect((await change(p.host, `/api/rooms/${p.room}/streams/${old}`, { visibility: "members" })).status).toBe(404);
  const again = await call(p.host, "PUT", `/api/rooms/${p.room}/streams/${old}`, { visibility: "anyone", hide: true, token_hash: await tokenHash(hex(32)) });
  expect(again.body).toEqual({ error: "stream_id_used" });
  for (let i = 0; i < STREAMS_MAX; i++) expect((await made(p)).sent.status).toBe(201);
});

it("ends every stream when the project's creator deletes their account, and makes none after", async () => {
  const p = await project();
  const s = await made(p);
  await p.stub.closeItemShares(p.host.user);
  const row = await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec<{ ended: number; token_hash: string | null }>("SELECT ended, token_hash FROM streams WHERE id = ?", s.id).one());
  expect(row).toEqual({ ended: 1, token_hash: null });
  expect((await made(p)).sent.status).toBe(404);
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
});

it("hashes a token over its 32 bytes, as the Mac does", async () => {
  expect(await tokenHash("00".repeat(32))).toBe("66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925");
});

it("refuses a create that arrives after its stream was ended, even one it never had", async () => {
  const p = await project();
  const id = hex(16);
  const at = `/api/rooms/${p.room}/streams/${id}`;
  expect((await call(p.host, "DELETE", at)).status).toBe(204);
  const late = await call(p.host, "PUT", at, { visibility: "anyone", hide: true, token_hash: await tokenHash(hex(32)) });
  expect(late.body).toEqual({ error: "stream_id_used" });
  // An ended id never counts toward the project's live streams.
  for (let i = 0; i < STREAMS_MAX; i++) expect((await made(p)).sent.status).toBe(201);
});

it("forgets a deleted room's streams with it: an end is still answered, and none is made again there", async () => {
  const p = await project();
  const s = await made(p);
  expect(s.sent.status).toBe(201);
  expect((await call(p.host, "DELETE", `/api/rooms/${p.room}?erase=project`)).status).toBe(204);
  const end = await call(p.host, "DELETE", s.at);
  expect(end.status).toBe(404);
  expect(["not_found", "no_room"]).toContain((end.body as { error: string }).error);
  expect((await change(p.host, s.at, { visibility: "members" })).status).toBe(404);
  const again = await call(p.host, "PUT", s.at, { visibility: "anyone", hide: true, token_hash: await tokenHash(s.token) });
  expect(again.status).toBe(404);
});
