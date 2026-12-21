import { runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { publishHash, STREAMS_MAX } from "../src/streams";
import { call, mockClerk, project, type Someone } from "./projectFixture";

beforeEach(mockClerk);

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

/** A stream made by the host's Mac: its id, publish secret and what it asks the relay for. */
async function made(p: Awaited<ReturnType<typeof project>>, visibility = "anyone", hide = visibility === "anyone") {
  const id = hex(16);
  const secret = hex(32);
  const level = visibility === "members" ? "none" : "full";
  const sent = await call(p.host, "PUT", `/api/rooms/${p.room}/streams/${id}`, { visibility, hide, level, publish_hash: await publishHash(secret) });
  return { id, secret, sent, at: `/api/rooms/${p.room}/streams/${id}` };
}

it("lets only the host make, change or end a stream", async () => {
  const p = await project();
  const owner = await p.member("olga", "owner");
  const viewer = await p.member("vic", "viewer");
  const id = hex(16);
  const body = { visibility: "anyone", hide: true, level: "full", publish_hash: await publishHash(hex(32)) };
  for (const who of [owner, viewer] as Someone[]) {
    expect((await call(who, "PUT", `/api/rooms/${p.room}/streams/${id}`, body)).body).toEqual({ error: "host_only" });
  }
  expect((await call(null, "PUT", `/api/rooms/${p.room}/streams/${id}`, body)).status).toBe(401);
  const s = await made(p);
  expect(s.sent).toEqual({ status: 201, body: { visibility: "anyone", hide: true, level: "full", viewers: 0 } });
  for (const who of [owner, viewer] as Someone[]) {
    expect((await call(who, "PATCH", s.at, { visibility: "members" })).status).toBe(403);
    expect((await call(who, "DELETE", s.at)).status).toBe(403);
  }
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
});

it("refuses a stream for anyone without Hide sensitive data, and one for a domain until its check exists", async () => {
  const p = await project();
  const hash = await publishHash(hex(32));
  const put = (body: Record<string, unknown>) => call(p.host, "PUT", `/api/rooms/${p.room}/streams/${hex(16)}`, body);
  expect((await put({ visibility: "anyone", hide: false, level: "floor", publish_hash: hash })).body).toEqual({ error: "needs_hide" });
  expect((await put({ visibility: "anyone", hide: true, level: "none", publish_hash: hash })).body).toEqual({ error: "bad_stream" });
  expect((await put({ visibility: "domain", hide: true, level: "full", publish_hash: hash })).body).toEqual({ error: "visibility_unavailable" });
  expect((await put({ visibility: "members", hide: true, level: "full", publish_hash: hash })).body).toEqual({ error: "bad_stream" });
  expect((await put({ visibility: "members", hide: false, level: "none", publish_hash: "secret" })).body).toEqual({ error: "bad_stream" });
});

it("never widens a members stream, which holds the project as it is", async () => {
  const p = await project();
  const s = await made(p, "members");
  expect(s.sent.status).toBe(201);
  const widen = await call(p.host, "PATCH", s.at, { visibility: "anyone", publish_secret: s.secret });
  expect(widen.body).toEqual({ error: "needs_hide" });
  expect((await call(p.host, "PATCH", s.at, { visibility: "domain", publish_secret: s.secret })).body).toEqual({ error: "visibility_unavailable" });
});

it("needs the publish secret to widen, and not to narrow or end", async () => {
  const p = await project();
  const s = await made(p);
  const narrowed = await call(p.host, "PATCH", s.at, { visibility: "members" });
  // Narrowed, it keeps the level and Hide it was made with.
  expect(narrowed).toEqual({ status: 200, body: { visibility: "members", hide: true, level: "full", viewers: 0 } });
  expect((await call(p.host, "PATCH", s.at, { visibility: "anyone" })).body).toEqual({ error: "needs_publish_secret" });
  expect((await call(p.host, "PATCH", s.at, { visibility: "anyone", publish_secret: hex(32) })).body).toEqual({ error: "needs_publish_secret" });
  const widened = await call(p.host, "PATCH", s.at, { visibility: "anyone", publish_secret: s.secret });
  expect(widened).toEqual({ status: 200, body: { visibility: "anyone", hide: true, level: "full", viewers: 0 } });
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
});

it("ends a stream for good: its id is never reused, and ending it again is fine", async () => {
  const p = await project();
  const s = await made(p);
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
  expect((await call(p.host, "DELETE", s.at)).status).toBe(204);
  expect((await call(p.host, "PATCH", s.at, { visibility: "members" })).status).toBe(404);
  const again = await call(p.host, "PUT", s.at, { visibility: "anyone", hide: true, level: "full", publish_hash: await publishHash(s.secret) });
  expect(again.body).toEqual({ error: "stream_id_used" });
});

it("answers the Mac's retry of a create, and takes no second secret on the same id", async () => {
  const p = await project();
  const s = await made(p);
  const body = { visibility: "anyone", hide: true, level: "full", publish_hash: await publishHash(s.secret) };
  expect((await call(p.host, "PUT", s.at, body)).status).toBe(200);
  expect((await call(p.host, "PUT", s.at, { ...body, publish_hash: await publishHash(hex(32)) })).body).toEqual({ error: "stream_id_used" });
});

it(`keeps at most ${STREAMS_MAX} live streams in a project`, async () => {
  const p = await project();
  const live = [];
  for (let i = 0; i < STREAMS_MAX; i++) live.push(await made(p));
  expect((await made(p)).sent.body).toEqual({ error: "too_many_streams" });
  expect((await call(p.host, "DELETE", live[0].at)).status).toBe(204);
  expect((await made(p)).sent.status).toBe(201);
});

it("ends every stream when the project's creator deletes their account, and makes none after", async () => {
  const p = await project();
  const s = await made(p);
  await p.stub.closeItemShares(p.host.user);
  const ended = await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec<{ ended: number }>("SELECT ended FROM streams WHERE id = ?", s.id).one().ended);
  expect(ended).toBe(1);
  expect((await made(p)).sent.status).toBe(404);
});

it("hashes a publish secret over its 32 bytes, as the Mac does", async () => {
  expect(await publishHash("00".repeat(32))).toBe("66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925");
});

it("refuses a create that arrives after its stream was ended, even one it never had", async () => {
  const p = await project();
  const id = hex(16);
  const at = `/api/rooms/${p.room}/streams/${id}`;
  expect((await call(p.host, "DELETE", at)).status).toBe(204);
  const late = await call(p.host, "PUT", at, { visibility: "anyone", hide: true, level: "full", publish_hash: await publishHash(hex(32)) });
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
  expect((await call(p.host, "PATCH", s.at, { visibility: "members" })).status).toBe(404);
  const again = await call(p.host, "PUT", s.at, { visibility: "anyone", hide: true, level: "full", publish_hash: await publishHash(s.secret) });
  expect(again.status).toBe(404);
});
