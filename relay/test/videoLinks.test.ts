import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { SignJWT, importPKCS8 } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Room } from "../src/room";
import { BASE, call, clerk, mockClerk, person, project, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

const MIB = 1_048_576;
const DAY = 86_400_000;
const about = "A".repeat(40);
const newId = () => crypto.randomUUID().replaceAll("-", "");
/** What a Mac sends as chunk `n` of a video `bytes` long, sealed: 28 bytes longer than what it holds. */
const chunk = (bytes: number, n: number) => new Uint8Array(Math.min(MIB, bytes - n * MIB) + 28).fill(n + 1);

type Project = Awaited<ReturnType<typeof project>>;
function links(p: Project, id = newId()) {
  const at = `/api/rooms/${p.room}/videos/${id}`;
  const send = (who: Someone | null, method: string, sub = "", body?: BodyInit) => SELF.fetch(BASE + at + sub, {
    method, headers: { "cf-connecting-ip": crypto.randomUUID(), ...(who && { authorization: `Bearer ${who.token}` }) }, body,
  });
  const create = (visibility: string, bytes: number, who: Someone | null = p.host) =>
    send(who, "POST", "", JSON.stringify({ visibility, sealed: about, bytes }));
  const put = (n: number, sealed: Uint8Array, who: Someone | null = p.host) => send(who, "PUT", `/chunks/${n}`, sealed);
  const share = async (visibility: string, bytes = 5) => {
    expect((await create(visibility, bytes)).status).toBe(201);
    for (let n = 0; n * MIB < bytes; n++) expect((await put(n, chunk(bytes, n))).status).toBe(204);
  };
  /** What `who` gets for the link's description and its first chunk. */
  const opens = async (who: Someone | null) => {
    const all = await Promise.all([send(who, "GET"), send(who, "GET", "/chunks/0")]);
    await Promise.all(all.map((r) => r.arrayBuffer()));
    return all.map((r) => r.status);
  };
  const state = () => row(p, id).then((r) => r?.state);
  return { id, at, send, create, put, share, opens, state };
}
const row = (p: Project, id: string) => runInDurableObject(p.stub, (_, s) =>
  s.storage.sql.exec<{ state: string; touched: number; sealed: string | null }>("SELECT state, touched, sealed FROM video_links WHERE id = ?", id).toArray()[0]);
const age = (p: Project, id: string, ms: number) => runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE video_links SET touched = ? WHERE id = ?", Date.now() - ms, id));
const alarm = (p: Project) => runInDurableObject(p.stub, (_, s) => s.storage.setAlarm(Date.now() + 60_000)).then(() => runDurableObjectAlarm(p.stub));
const stored = async (p: Project) => (await env.VIDEOS.list({ prefix: `videos/${p.stub.id}/` })).objects.length;
const held = (who: Someone) => runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user)), (_, s) =>
  s.storage.sql.exec<{ bytes: number }>("SELECT coalesce(sum(bytes), 0) AS bytes FROM videos").one().bytes);
/** The room's bucket refuses to delete until the returned function is called. */
const stuck = (p: Project) => runInDurableObject(p.stub, (room: Room) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const bucket = (room as unknown as { videos: { bucket: R2Bucket } }).videos;
  const real = bucket.bucket;
  bucket.bucket = new Proxy(real, { get: (t, k) => k === "delete" ? async () => { throw new Error("bucket down"); } : (t[k as keyof R2Bucket] as () => unknown).bind(t) });
  return () => { bucket.bucket = real; };
});

/** The room's bucket holds back every `call` until `answer`; `asked` counts them. */
const holdBucket = (p: Project, call: "put" | "get") => runInDurableObject(p.stub, (room: Room) => {
  const videos = (room as unknown as { videos: { bucket: R2Bucket } }).videos;
  const real = videos.bucket;
  const held = { asked: 0, answer: () => {} };
  const wait = new Promise<void>((r) => { held.answer = r; });
  videos.bucket = new Proxy(real, { get: (t, k) => {
    const way = (t[k as keyof R2Bucket] as (...args: unknown[]) => unknown).bind(t);
    return k !== call ? way : async (...args: unknown[]) => { held.asked++; await wait; return way(...args); };
  } });
  return held;
});

describe("who opens a video link", () => {
  it("lets the host and admitted people alone read a members' video, on every chunk", async () => {
    const p = await project({ moved: false });
    const [admitted, viewer, waiting, outsider] = [await p.member("ann"), await p.member("vic", "viewer"), await p.member("wes", "collaborator", false), await person("out")];
    const v = links(p);
    await v.share("members");
    for (const who of [p.host, admitted, viewer]) expect(await v.opens(who), who.user).toEqual([200, 200]);
    expect(await v.opens(null)).toEqual([401, 401]);
    for (const who of [waiting, outsider]) expect(await v.opens(who), who.user).toEqual([403, 403]);
    const read = await v.send(admitted, "GET");
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual({ sealed: about, bytes: 5 });
    const first = await v.send(admitted, "GET", "/chunks/0");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(chunk(5, 0));
    // Removed while watching: the next chunk is refused.
    expect((await p.rooms("DELETE", `/members/${admitted.user}`)).status).toBe(204);
    expect(await v.opens(admitted)).toEqual([403, 403]);
  });

  it("takes the page's own browser session to read, and never to change the link", async () => {
    const p = await project({ moved: false });
    const ann = await p.member("ann");
    const v = links(p);
    await v.share("members");
    const origin = "https://relay-staging.yoke.is";
    const session = async (user: string, azp = origin) => new SignJWT({ sid: "sess_videotest", azp }).setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setSubject(user).setIssuer(env.CLERK_ISSUER!).setExpirationTime("1m").sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const as = async (user: string, method = "GET", sub = "", azp = origin) =>
      (await SELF.fetch(origin + v.at + sub, { method, headers: { authorization: `Bearer ${await session(user, azp)}` } })).status;
    expect([await as(ann.user), await as(ann.user, "GET", "/chunks/0")]).toEqual([200, 200]);
    expect(await as(ann.user, "GET", "", "https://evil.example")).toBe(401);
    expect(await as(p.host.user, "DELETE")).toBe(401);
    expect(await v.state()).toBe("live");
  });

  it("opens for anyone when the host says so, and stops when they narrow it", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    await v.share("anyone");
    const outsider = await person("out");
    expect(await v.opens(null)).toEqual([200, 200]);
    expect(await v.opens(outsider)).toEqual([200, 200]);
    expect((await v.send(p.host, "PATCH", "", JSON.stringify({ visibility: "members" }))).status).toBe(204);
    expect(await v.opens(null)).toEqual([401, 401]);
    expect(await v.opens(outsider)).toEqual([403, 403]);
  });

  it("lets only the host make, fill, change, inspect or revoke one", async () => {
    const p = await project({ moved: false });
    const owner = await p.member("olga", "owner");
    const v = links(p);
    expect((await v.create("anyone", 5, owner)).status).toBe(403);
    expect((await v.create("anyone", 5, null)).status).toBe(401);
    expect((await v.create("members", MIB + 1)).status).toBe(201);
    for (const [who, status] of [[owner, 403], [null, 401]] as const) {
      expect((await v.put(0, chunk(MIB + 1, 0), who)).status).toBe(status);
      expect((await v.send(who, "GET", "/upload")).status).toBe(status);
      expect((await v.send(who, "PATCH", "", JSON.stringify({ visibility: "anyone" }))).status).toBe(status);
      expect((await v.send(who, "DELETE")).status).toBe(status);
    }
    expect(await v.state()).toBe("uploading");
  });

  it("goes by who may read once Clerk has answered, not when it was asked", async () => {
    const p = await project({ moved: false });
    const ann = await p.member("ann");
    // Ann's membership is asked of Clerk again, and waits there.
    const hold = async (v: ReturnType<typeof links>, meanwhile: () => Promise<unknown>) => {
      await runInDurableObject(p.stub, (_, s) => void s.storage.sql.exec("UPDATE people SET checked = 0 WHERE id = ?", ann.user));
      let answer!: () => void;
      clerk.gate = new Promise((r) => { answer = r; });
      const asked = clerk.asked;
      const reading = v.send(ann, "GET", "/chunks/0");
      await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(asked));
      await meanwhile();
      answer();
      clerk.gate = null;
      return (await reading).status;
    };
    const [revoked, narrowed] = [links(p), links(p)];
    await revoked.share("members");
    await narrowed.share("anyone");
    expect(await hold(revoked, () => revoked.send(p.host, "DELETE"))).toBe(404);
    expect(await hold(narrowed, async () => {
      expect((await narrowed.send(p.host, "PATCH", "", JSON.stringify({ visibility: "members" }))).status).toBe(204);
      expect((await p.rooms("DELETE", `/members/${ann.user}`)).status).toBe(204);
    })).toBe(403);
  });
});

describe("a chunk the bucket is slow to answer with", () => {
  it.each([
    ["the link is revoked", "members", (p: Project, v: ReturnType<typeof links>) => v.send(p.host, "DELETE"), true, 404],
    ["a member reading is removed", "members", (p: Project, _: unknown, ann: Someone) => p.rooms("DELETE", `/members/${ann.user}`), true, 403],
    ["it is narrowed to members, read signed out", "anyone", (p: Project, v: ReturnType<typeof links>) => v.send(p.host, "PATCH", "", JSON.stringify({ visibility: "members" })), false, 401],
    ["it is narrowed to members, read by one", "anyone", (p: Project, v: ReturnType<typeof links>) => v.send(p.host, "PATCH", "", JSON.stringify({ visibility: "members" })), true, 200],
    ["a member is removed, of a link for anyone", "anyone", (p: Project, _: unknown, ann: Someone) => p.rooms("DELETE", `/members/${ann.user}`), true, 200],
  ] as const)("goes by who may read when it answers: %s", async (_, visibility, meanwhile, asMember, status) => {
    const p = await project({ moved: false });
    const ann = await p.member("ann");
    const v = links(p);
    await v.share(visibility);
    const bucket = await holdBucket(p, "get");
    const reading = v.send(asMember ? ann : null, "GET", "/chunks/0");
    await vi.waitFor(() => expect(bucket.asked).toBe(1));
    expect((await meanwhile(p, v, ann)).status).toBe(204);
    await runInDurableObject(p.stub, () => bucket.answer());
    const read = await reading;
    await read.arrayBuffer();
    expect(read.status).toBe(status);
  });
});

describe("uploading a video", () => {
  it("is readable only once every chunk is here, and resumes from the missing ones", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    const bytes = 2 * MIB + 7;
    expect((await v.create("anyone", bytes)).status).toBe(201);
    expect((await v.put(2, chunk(bytes, 2))).status).toBe(204);
    expect((await v.put(0, chunk(bytes, 0))).status).toBe(204);
    expect(await v.opens(null)).toEqual([404, 404]);
    expect(await (await v.send(p.host, "GET", "/upload")).json()).toEqual({ missing: [1] });
    expect((await v.put(1, chunk(bytes, 1))).status).toBe(204);
    expect(await (await v.send(p.host, "GET", "/upload")).json()).toEqual({ missing: [] });
    for (const n of [0, 1, 2]) expect(new Uint8Array(await (await v.send(null, "GET", `/chunks/${n}`)).arrayBuffer())).toEqual(chunk(bytes, n));
    expect((await v.send(null, "GET", "/chunks/3")).status).toBe(404);
    // Sent again after a lost answer: nothing is written over.
    expect((await v.put(0, chunk(bytes, 1))).status).toBe(204);
    expect(new Uint8Array(await (await v.send(null, "GET", "/chunks/0")).arrayBuffer())).toEqual(chunk(bytes, 0));
  });

  it("takes the last chunk sent twice at once, both times", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    expect((await v.create("anyone", 5)).status).toBe(201);
    const landing = await holdBucket(p, "put");
    const both = [v.put(0, chunk(5, 0)), v.put(0, chunk(5, 0))];
    await vi.waitFor(() => expect(landing.asked).toBe(2));
    await runInDurableObject(p.stub, () => landing.answer());
    expect((await Promise.all(both)).map((r) => r.status)).toEqual([204, 204]);
    expect(await v.opens(null)).toEqual([200, 200]);
  });

  it("refuses a chunk of the wrong size or place, and a malformed or oversized video", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    expect((await v.create("members", MIB + 5)).status).toBe(201);
    for (const wrong of [new Uint8Array(0), new Uint8Array(MIB + 27), new Uint8Array(MIB + 29)]) expect((await v.put(0, wrong)).status).toBe(400);
    expect((await v.put(1, new Uint8Array(34))).status).toBe(400);
    expect((await v.put(2, chunk(5, 0))).status).toBe(404);
    expect(await stored(p)).toBe(0);
    const post = (body: unknown) => links(p).send(p.host, "POST", "", JSON.stringify(body)).then((r) => r.status);
    const good = { visibility: "members", sealed: about, bytes: 1 };
    for (const bad of [{ ...good, visibility: "public" }, { ...good, sealed: "not sealed" }, { ...good, bytes: 0 }, { ...good, bytes: 1.5 }, { ...good, bytes: "1" }, { ...good, more: 1 }, []])
      expect(await post(bad), JSON.stringify(bad)).toBe(400);
    expect(await post({ ...good, bytes: 262_144_001 })).toBe(413);
    expect(await post({ ...good, bytes: 262_144_000 })).toBe(201);
  });

  it("holds each person to 5 GiB over all their projects, and gives the room back on a revoke", async () => {
    const p = await project({ moved: false });
    const made = [];
    // 20 of the largest leave 120 MiB.
    for (let i = 0; i < 20; i++) {
      const v = links(p);
      expect((await v.create("members", 262_144_000)).status).toBe(201);
      made.push(v);
    }
    const { room } = (await call(p.host, "POST", "/api/rooms", { org: "org_t", guest_scope: "project" })).body;
    const elsewhere = links({ ...p, room, stub: env.ROOMS.get(env.ROOMS.idFromName(room)) });
    const refused = await elsewhere.create("members", 262_144_000);
    expect([refused.status, await refused.json()]).toEqual([403, { error: "video_quota" }]);
    expect((await made[0].send(p.host, "DELETE")).status).toBe(204);
    // The refused id wasn't used up.
    expect((await elsewhere.create("members", 262_144_000)).status).toBe(201);
    expect(await held(p.host)).toBe(20 * 262_144_000);
  });
});

describe("a day's bucket requests", () => {
  const EARLIER = "2026-01-01";
  const directory = (who: Someone) => env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user));
  const used = (who: Someone, op: string, n: number, day = new Date().toISOString().slice(0, 10)) => runInDurableObject(directory(who), (_, s) =>
    void s.storage.sql.exec("INSERT OR REPLACE INTO video_ops (op, day, n) VALUES (?, ?, ?)", op, day, n));
  const counts = (who: Someone) => runInDurableObject(directory(who), (_, s) =>
    Object.fromEntries(s.storage.sql.exec<{ op: string; n: number }>("SELECT op, n FROM video_ops").toArray().map(({ op, n }) => [op, n])));
  const said = async (r: Response) => [r.status, r.status === 429 ? await r.json() : await r.arrayBuffer().then(() => null)];
  const refused = [429, { error: "video_day_limit" }];

  it("counts each link made, chunk sent and chunk read, and nothing refused before the bucket", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    await v.share("members", MIB + 1);
    expect(await counts(p.host)).toEqual({ write: 3 });
    // Sent again, made again, or asked for by someone who may not read it.
    expect((await v.put(0, chunk(MIB + 1, 0))).status).toBe(204);
    expect((await v.create("anyone", 5)).status).toBe(409);
    expect(await v.opens(null)).toEqual([401, 401]);
    expect(await v.opens(p.host)).toEqual([200, 200]);
    expect(await counts(p.host)).toEqual({ write: 3, member: 1 });
  });

  it("stops at 25,000 chunks read by people who aren't members, over all of a person's links, and members' reads apart", async () => {
    const p = await project({ moved: false });
    const [v, other] = [links(p), links(p)];
    await v.share("anyone");
    await other.share("anyone");
    const [ann, outsider] = [await p.member("ann"), await person("out")];
    await used(p.host, "anyone", 24_999);
    expect(await said(await v.send(null, "GET", "/chunks/0"))).toEqual([200, null]);
    const bucket = await holdBucket(p, "get");
    expect(await said(await v.send(null, "GET", "/chunks/0"))).toEqual(refused);
    expect(await said(await other.send(outsider, "GET", "/chunks/0"))).toEqual(refused);
    expect(bucket.asked).toBe(0);
    await runInDurableObject(p.stub, () => bucket.answer());
    expect(await said(await v.send(p.host, "GET", "/chunks/0"))).toEqual([200, null]);
    await used(p.host, "member", 24_999);
    expect(await said(await v.send(ann, "GET", "/chunks/0"))).toEqual([200, null]);
    expect(await said(await v.send(ann, "GET", "/chunks/0"))).toEqual(refused);
    expect(await counts(p.host)).toMatchObject({ anyone: 25_000, member: 25_000 });
    // Another can still be made.
    await links(p).share("anyone");
  });

  it("stops at 10,000 links made and chunks sent, keeps the upload for the next day, and still deletes", async () => {
    const p = await project({ moved: false });
    const [v, next, old] = [links(p), links(p), links(p)];
    await old.share("anyone");
    expect((await v.create("anyone", MIB + 1)).status).toBe(201);
    await used(p.host, "write", 9_999);
    expect((await v.put(0, chunk(MIB + 1, 0))).status).toBe(204);
    const bucket = await holdBucket(p, "put");
    expect(await said(await v.put(1, chunk(MIB + 1, 1)))).toEqual(refused);
    expect(bucket.asked).toBe(0);
    await runInDurableObject(p.stub, () => bucket.answer());
    expect(await said(await next.create("anyone", 5))).toEqual(refused);
    expect(await held(p.host)).toBe(MIB + 6);
    expect((await old.send(p.host, "DELETE")).status).toBe(204);
    expect(await stored(p)).toBe(1);
    // The next day: the refused id wasn't used up, and the upload goes on.
    await used(p.host, "write", 10_000, EARLIER);
    expect(await (await v.send(p.host, "GET", "/upload")).json()).toEqual({ missing: [1] });
    expect((await v.put(1, chunk(MIB + 1, 1))).status).toBe(204);
    expect(await v.opens(null)).toEqual([200, 200]);
    await next.share("anyone");
    expect(await counts(p.host)).toMatchObject({ write: 3 });
  });

  it("counts each host's own", async () => {
    const [p, q] = [await project({ moved: false }), await project({ moved: false })];
    expect(p.host.user).not.toBe(q.host.user);
    const v = links(q);
    await v.share("anyone");
    await used(p.host, "anyone", 25_000);
    expect(await v.opens(null)).toEqual([200, 200]);
  });

  it("doesn't serve a chunk whose link ended while it was being counted", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    await v.share("anyone");
    await runInDurableObject(p.stub, (room: Room) => {
      const videos = (room as unknown as { videos: { count: (op: string) => Promise<boolean>; end: (id: string) => void } }).videos;
      const count = videos.count.bind(videos);
      videos.count = async (op) => { const ok = await count(op); videos.end(v.id); return ok; };
    });
    expect((await said(await v.send(null, "GET", "/chunks/0")))[0]).toBe(404);
  });
});

describe("ending a video link", () => {
  it("deletes its chunks and keeps its id from ever being used again", async () => {
    const p = await project({ moved: false });
    const [v, kept, unseen] = [links(p), links(p), links(p)];
    await v.share("anyone", MIB + 1);
    await kept.share("anyone");
    expect(await stored(p)).toBe(3);
    expect((await v.send(p.host, "DELETE")).status).toBe(204);
    expect(await v.opens(null)).toEqual([404, 404]);
    expect(await stored(p)).toBe(1);
    expect(await held(p.host)).toBe(5);
    expect(await row(p, v.id)).toMatchObject({ state: "gone", sealed: null });
    expect(await kept.opens(null)).toEqual([200, 200]);
    expect((await v.create("anyone", 5)).status).toBe(409);
    expect((await v.put(0, chunk(5, 0))).status).toBe(404);
    // A revoke may arrive before the first create.
    expect((await unseen.send(p.host, "DELETE")).status).toBe(204);
    expect((await unseen.create("anyone", 5)).status).toBe(409);
  });

  it("closes the link at once when the bucket won't delete, and the alarm deletes it later", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    await v.share("anyone");
    const unstick = await stuck(p);
    expect((await v.send(p.host, "DELETE")).status).toBe(204);
    expect(await v.opens(null)).toEqual([404, 404]);
    expect([await v.state(), await stored(p), await held(p.host)]).toEqual(["going", 1, 5]);
    await runInDurableObject(p.stub, async (_, s) => {
      const at = await s.storage.getAlarm();
      expect(at! - Date.now()).toBeGreaterThan(0);
      expect(at! - Date.now()).toBeLessThanOrEqual(60_000);
      unstick();
      s.storage.sql.exec("UPDATE video_links SET touched = 0 WHERE state = 'going'");
    });
    expect(await runDurableObjectAlarm(p.stub)).toBe(true);
    expect([await v.state(), await stored(p), await held(p.host)]).toEqual(["gone", 0, 0]);
  });

  it("leaves nothing behind when a chunk lands during the revoke", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    expect((await v.create("anyone", 5)).status).toBe(201);
    const landing = await holdBucket(p, "put");
    const putting = v.put(0, chunk(5, 0));
    await vi.waitFor(() => expect(landing.asked).toBe(1));
    const revoking = v.send(p.host, "DELETE");
    await vi.waitFor(async () => expect(await v.state()).toBe("going"));
    await runInDurableObject(p.stub, () => landing.answer());
    expect((await revoking).status).toBe(204);
    expect((await putting).status).toBe(404);
    expect([await v.state(), await stored(p)]).toEqual(["gone", 0]);
  });

  it("ends one 90 days after it was last opened, and an upload a day after its last chunk", async () => {
    const p = await project({ moved: false });
    const [opened, unopened, half] = [links(p), links(p), links(p)];
    await opened.share("anyone");
    await unopened.share("anyone");
    expect((await half.create("anyone", MIB + 1)).status).toBe(201);
    expect((await half.put(0, chunk(MIB + 1, 0))).status).toBe(204);
    await age(p, opened.id, 89 * DAY);
    expect(await opened.opens(null)).toEqual([200, 200]);
    expect((await row(p, opened.id)).touched, "its 90 days start again").toBeGreaterThan(Date.now() - 60_000);
    await age(p, unopened.id, 89 * DAY);
    await age(p, half.id, DAY - 60_000);
    await alarm(p);
    expect([await opened.state(), await unopened.state(), await half.state()]).toEqual(["live", "live", "uploading"]);
    await age(p, unopened.id, 90 * DAY);
    await age(p, half.id, DAY);
    await alarm(p);
    expect([await opened.state(), await unopened.state(), await half.state()]).toEqual(["live", "gone", "gone"]);
    expect([await stored(p), await held(p.host)]).toEqual([1, 5]);
    // The alarm is set for the one left.
    await runInDurableObject(p.stub, async (_, s) => expect(await s.storage.getAlarm()).not.toBeNull());
  });

  it("closes one on its 90th day even when the alarm is late, and opening it doesn't start them again", async () => {
    const p = await project({ moved: false });
    const link = links(p);
    await link.share("anyone");
    await age(p, link.id, 90 * DAY);
    expect(await link.opens(null)).toEqual([404, 404]);
    expect(await link.opens(p.host)).toEqual([404, 404]);
    expect((await link.send(p.host, "GET", "/upload")).status).toBe(404);
    expect((await link.send(p.host, "PATCH", "", JSON.stringify({ visibility: "anyone" }))).status).toBe(404);
    expect(await stored(p)).toBe(1);
    await alarm(p);
    expect([await link.state(), await stored(p), await held(p.host)]).toEqual(["gone", 0, 0]);
  });

  it("goes with its room, which stays until the chunks are deleted", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    await v.share("anyone");
    const unstick = await stuck(p);
    expect((await p.rooms("DELETE", "")).status).toBe(503);
    expect(await v.opens(null)).toEqual([404, 404]);
    expect(await stored(p)).toBe(1);
    await runInDurableObject(p.stub, () => unstick());
    expect((await p.rooms("DELETE", "")).status).toBe(204);
    expect([await stored(p), await held(p.host)]).toEqual([0, 0]);
    expect((await v.create("anyone", 5)).status).toBe(404);
  });

  it("goes with its host's account, whose deletion waits for the chunks", async () => {
    const p = await project({ moved: false });
    const v = links(p);
    await v.share("anyone");
    const unstick = await stuck(p);
    const close = () => runInDurableObject(p.stub, (room: Room) => room.closeItemShares(p.host.user).then(() => "closed", () => "failed"));
    expect(await close()).toBe("failed");
    expect(await v.opens(null)).toEqual([404, 404]);
    await runInDurableObject(p.stub, () => unstick());
    expect(await close()).toBe("closed");
    expect([await stored(p), await held(p.host)]).toEqual([0, 0]);
    // Their access token can outlive the account.
    expect((await links(p).create("anyone", 5)).status).toBe(404);
  });
});

it("without a bucket takes and serves none, and still revokes", async () => {
  const p = await project({ moved: false });
  await runInDurableObject(p.stub, (room: Room) => { (room as unknown as { env: { VIDEOS?: R2Bucket } }).env = { ...env, VIDEOS: undefined }; });
  const v = links(p);
  expect((await v.create("anyone", 5)).status).toBe(503);
  expect(await v.opens(null)).toEqual([503, 503]);
  expect((await v.send(p.host, "DELETE")).status).toBe(204);
});

it("serves a page that names no link's state, plays only what it decrypted, and refuses other paths", async () => {
  const [room, id] = [newId(), newId()];
  const page = await SELF.fetch(`${BASE}/s/v/${room}/${id}`);
  expect(page.status).toBe(200);
  const policy = page.headers.get("content-security-policy")!;
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("media-src blob:");
  expect(policy).toContain("connect-src 'self'");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.headers.get("cache-control")).toBe("no-store");
  const html = await page.text();
  expect(html).toContain(`data-video="/api/rooms/${room}/videos/${id}"`);
  expect(html).not.toMatch(/^(import|export) /m);
  expect((await SELF.fetch(`${BASE}/s/v/${room}/nope`)).status).toBe(404);
  expect((await SELF.fetch(`${BASE}/api/rooms/${room}/videos/${id}`)).status).toBe(404);
});
