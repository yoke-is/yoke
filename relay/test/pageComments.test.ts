import { SELF, env, runInDurableObject } from "cloudflare:test";
import { SignJWT, importPKCS8 } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { banned, call, clerk, mockClerk, person, project, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => vi.restoreAllMocks());

const SHARE = "c".repeat(32);
const OTHER = "d".repeat(32);
const SEALED = "A".repeat(80);
const id = (n: number) => `comment_${String(n).padStart(10, "0")}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function allowAccountPurge() {
  const fetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    if (new URL(String(input)).origin === "https://sparkle.test" && init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
    return fetch(input, init);
  });
}

async function page(moved = false, visibility = "anyone") {
  const p = await project({ moved });
  const make = async (share = SHARE) => {
    expect((await p.rooms("POST", `/shares/${share}`, { visibility, sealed: SEALED, level: "floor" })).status).toBe(201);
  };
  await make();
  const comments = (who: Someone | null, method: string, suffix = "", body?: unknown, share = SHARE) =>
    call(who, method, `/api/rooms/${p.room}/shares/${share}/comments${suffix}`, body);
  const open = async (value = true, share = SHARE) => {
    expect(await comments(p.host, "PUT", "/open", { open: value }, share)).toEqual({ status: 200, body: { open: value } });
  };
  const post = (who: Someone | null, n: number, share = SHARE) => comments(who, "POST", "", { id: id(n), sealed: SEALED }, share);
  const waiting = () => p.rooms("GET", "/comments");
  const taken = (ids: string[] = [], deleted: string[] = []) => p.rooms("POST", "/comments/taken", { ids, deleted });
  return { ...p, make, comments, open, post, waiting, taken };
}

describe("comments on a shared page", () => {
  it("takes a reader's page session only at the login origin, and never as host authority", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    const origin = "https://relay-staging.yoke.is";
    const session = async (user: string, azp = origin) => new SignJWT({ sid: "sess_comments", azp }).setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setSubject(user).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
    const send = async (user: string, method: string, path: string, body?: unknown, at = origin, azp = origin) => SELF.fetch(at + `/api/rooms/${p.room}` + path, {
      method, headers: { authorization: `Bearer ${await session(user, azp)}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = `/shares/${SHARE}/comments`;
    expect((await send(a.user, "POST", path, { id: id(1), sealed: SEALED })).status).toBe(201);
    expect((await (await send(a.user, "GET", path)).json() as { comments: unknown[] }).comments).toHaveLength(1);
    expect((await send(a.user, "GET", path, undefined, "https://relay.test")).status).toBe(401);
    expect((await send(a.user, "GET", path, undefined, origin, "https://elsewhere.test")).status).toBe(401);
    expect((await send(p.host.user, "GET", "/comments")).status).toBe(401);
    expect((await send(p.host.user, "PUT", path + "/open", { open: false })).status).toBe(401);
    expect((await send(a.user, "DELETE", path + `/${id(1)}`)).status).toBe(204);
  });

  it("refuses a freshly banned account even when its access token is still valid", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    banned.add(a.user);
    try { expect((await p.post(a, 1)).status).toBe(401); }
    finally { banned.delete(a.user); }
    expect((await p.waiting()).body.comments).toEqual([]);
  });

  it("does not store a comment if its token expires during the identity lookup", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    let release!: () => void;
    clerk.gate = new Promise<void>((r) => { release = r; });
    const before = clerk.asked;
    const sending = p.post(a, 1);
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(before));
      clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
    } finally { release(); }
    const result = await sending;
    clock?.mockRestore();
    expect(result.status).toBe(401);
    expect((await p.waiting()).body.comments).toEqual([]);
  });

  it.each([false, true])("keeps a Viewer's comment outside chat, with the project on the server: %s", async (moved) => {
    const p = await page(moved);
    const viewer = await p.member("reader", "viewer");
    await p.open();
    expect(await p.post(viewer, 1)).toEqual({ status: 201, body: { status: "kept" } });
    expect((await p.waiting()).body).toEqual({ comments: [{ share: SHARE, id: id(1), from: viewer.user, name: expect.any(String), circle: "viewer", at: expect.any(Number), sealed: SEALED }], deleted: [] });
    const frames = await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM frames WHERE json_extract(frame, '$.type') = 'share-reply'").one().n);
    expect(frames).toBe(0);
    if (moved) expect((await p.api(p.host, "GET", "/channels/general/messages")).body.messages).toEqual([]);
  });

  it("starts closed, advertises only an open page, and refuses unsigned, blocked and closed posts", async () => {
    const p = await page();
    const reader = await person("reader");
    const item = () => p.rooms("GET", `/shares/${SHARE}`);
    expect((await item()).body.comments).toBeUndefined();
    expect(await p.post(reader, 1)).toMatchObject({ status: 409, body: { error: "comments_off" } });
    await p.open();
    expect((await item()).body.comments).toBe(true);
    expect((await p.post(null, 1)).status).toBe(401);
    expect((await p.comments(null, "GET")).status).toBe(401);
    expect((await p.comments(null, "DELETE", `/${id(1)}`)).status).toBe(401);
    expect((await p.post(reader, 1)).status).toBe(201);
    expect((await p.comments(p.host, "PUT", `/blocked/${reader.user}`)).status).toBe(204);
    expect((await p.comments(p.host, "GET", "/blocked")).body).toEqual({ blocked: [reader.user] });
    expect(await p.post(reader, 2)).toMatchObject({ status: 403, body: { error: "blocked" } });
    expect((await p.comments(reader, "GET")).body).toMatchObject({ open: true, blocked: true });
    await p.open(false);
    expect((await p.comments(reader, "DELETE", `/${id(1)}`)).status).toBe(204);
    expect((await p.comments(p.host, "DELETE", `/blocked/${reader.user}`)).status).toBe(204);
    await p.open();
    expect((await p.post(reader, 2)).status).toBe(201);
  });

  it("gives an author only their own comments and no way to delete another's", async () => {
    const p = await page();
    const [a, b] = [await person("cedar"), await person("birch")];
    await p.open();
    await p.post(a, 1);
    await p.post(b, 2);
    const own = await p.comments(a, "GET");
    expect(own.body).toEqual({ open: true, blocked: false, comments: [{ id: id(1), at: expect.any(Number), state: "kept", sealed: SEALED }] });
    expect((await p.comments(a, "GET", `?from=${b.user}`)).status).toBe(400);
    expect((await p.comments(a, "GET", `?author=${b.user}`)).status).toBe(400);
    expect(await p.comments(a, "DELETE", `/${id(2)}`)).toEqual(await p.comments(a, "DELETE", `/${id(99)}`));
    expect((await p.comments(a, "DELETE", `/${id(2)}`)).status).toBe(404);
    expect((await p.comments(b, "GET")).body.comments).toHaveLength(1);
    expect(JSON.stringify((await p.waiting()).body)).not.toContain("@example.com");
  });

  it("keeps the host's read, confirm, switch and block list for the creator alone", async () => {
    const p = await page();
    const admin = await p.member("admin", "owner");
    const viewer = await p.member("viewer", "viewer");
    for (const who of [admin, viewer, await person("outside")]) {
      expect((await call(who, "GET", `/api/rooms/${p.room}/comments`)).status).toBe(403);
      expect((await call(who, "POST", `/api/rooms/${p.room}/comments/taken`, { ids: [], deleted: [] })).status).toBe(403);
      expect((await p.comments(who, "PUT", "/open", { open: true })).status).toBe(403);
      expect((await p.comments(who, "GET", "/blocked")).status).toBe(403);
      expect((await p.comments(who, "PUT", `/blocked/${viewer.user}`)).status).toBe(403);
    }
  });

  it("checks the current audience but still lets someone removed delete their own comment", async () => {
    const p = await page(false, "members");
    const viewer = await p.member("viewer", "viewer");
    await p.open();
    const outsider = await person("outside");
    expect((await p.post(outsider, 1)).status).toBe(403);
    expect((await p.comments(outsider, "GET")).status).toBe(403);
    expect((await p.post(viewer, 2)).status).toBe(201);
    expect((await p.rooms("DELETE", `/members/${viewer.user}`)).status).toBe(204);
    expect((await p.comments(viewer, "GET")).status).toBe(403);
    expect((await p.comments(viewer, "DELETE", `/${id(2)}`)).status).toBe(204);
  });

  it("drops the sealed copy only on confirm, and never revives one deleted between read and confirm", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await p.post(a, 1);
    await p.post(a, 2);
    expect((await p.waiting()).body.comments).toHaveLength(2);
    expect((await p.comments(a, "DELETE", `/${id(2)}`)).status).toBe(204);
    expect((await p.taken([id(1), id(2)])).status).toBe(204);
    expect((await p.waiting()).body).toEqual({ comments: [], deleted: [{ share: SHARE, id: id(2) }] });
    expect((await p.comments(a, "GET")).body.comments).toEqual([{ id: id(1), at: expect.any(Number), state: "taken" }]);
    expect((await p.post(a, 1)).status).toBe(200);
    expect((await p.post(a, 2)).status).toBe(200);
    expect((await p.waiting()).body).toEqual({ comments: [], deleted: [{ share: SHARE, id: id(2) }] });
    expect((await p.taken([], [id(2)])).status).toBe(204);
    expect((await p.waiting()).body).toEqual({ comments: [], deleted: [] });
    const row = await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec<{ sealed: string | null; name: string | null }>("SELECT sealed, name FROM page_comments WHERE id = ?", id(1)).one());
    expect(row).toEqual({ sealed: null, name: null });
  });

  it("reserves a comment id across authors and pages, without replacing its sealed copy", async () => {
    const p = await page();
    const [a, b] = [await person("cedar"), await person("birch")];
    await p.open();
    await p.make(OTHER);
    await p.open(true, OTHER);
    expect((await p.post(a, 1)).status).toBe(201);
    expect(await p.comments(a, "POST", "", { id: id(1), sealed: "B".repeat(80) })).toEqual({ status: 200, body: { status: "kept" } });
    expect(await p.post(b, 1)).toMatchObject({ status: 409, body: { error: "id_used" } });
    expect(await p.post(a, 1, OTHER)).toMatchObject({ status: 409, body: { error: "id_used" } });
    expect((await p.waiting()).body.comments[0].sealed).toBe(SEALED);
  });

  it("counts ten an hour per author and page, including deleted and confirmed comments", async () => {
    const p = await page();
    const [a, b] = [await person("cedar"), await person("birch")];
    await p.open();
    for (let n = 0; n < 10; n++) expect((await p.post(a, n)).status).toBe(201);
    await p.comments(a, "DELETE", `/${id(0)}`);
    await p.taken(Array.from({ length: 10 }, (_, n) => id(n)));
    expect(await p.post(a, 11)).toMatchObject({ status: 429, body: { error: "too_many" } });
    expect((await p.post(b, 12)).status).toBe(201);
    await p.make(OTHER);
    await p.open(true, OTHER);
    expect((await p.post(a, 13, OTHER)).status).toBe(201);
  });

  it("counts thirty in a rolling day even after the hourly allowance returns", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    for (let batch = 0; batch < 3; batch++) {
      for (let n = 0; n < 10; n++) expect((await p.post(a, batch * 10 + n)).status).toBe(201);
      await runInDurableObject(p.stub, (_, state) => { state.storage.sql.exec("UPDATE page_comments SET at = at - ?", HOUR + 1000); });
    }
    expect((await p.post(a, 31)).status).toBe(429);
    await runInDurableObject(p.stub, (_, state) => { state.storage.sql.exec("UPDATE page_comments SET at = at - ?", DAY); });
    expect((await p.post(a, 31)).status).toBe(201);
  });

  it("keeps at most one thousand sealed comments per page, and frees space on confirmation", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await runInDurableObject(p.stub, (_, state) => {
      for (let n = 0; n < 999; n++) state.storage.sql.exec("INSERT INTO page_comments (id, share, state, at, sealed) VALUES (?, ?, 'kept', ?, ?)", `reserved_${String(n).padStart(10, "0")}`, SHARE, Date.now(), SEALED);
    });
    expect((await p.post(a, 1)).status).toBe(201);
    expect((await p.post(a, 2)).status).toBe(429);
    await p.taken([id(1)]);
    expect((await p.post(a, 2)).status).toBe(201);
  });

  it("refuses malformed envelopes, extra fields, oversized text and invalid host confirms", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    for (const body of [{}, [], { id: "short", sealed: SEALED }, { id: id(1), sealed: "not sealed" }, { id: id(1), sealed: SEALED, from: a.user }, { id: id(1), text: "plain words" }, { id: id(1), sealed: "A".repeat(20 * 1024) }]) {
      expect((await p.comments(a, "POST", "", body)).status).toBe(400);
    }
    for (const body of [{}, { open: 1 }, { open: true, from: a.user }]) expect((await p.comments(p.host, "PUT", "/open", body)).status).toBe(400);
    for (const body of [{ ids: [], deleted: [], extra: true }, { ids: ["bad"], deleted: [] }, { ids: [], deleted: "bad" }]) {
      expect((await p.rooms("POST", "/comments/taken", body)).status).toBe(400);
    }
    expect((await p.waiting()).body.comments).toEqual([]);
  });

  it("revokes comments with their page and does not reuse their ids on another page", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await p.post(a, 1);
    await p.comments(p.host, "PUT", `/blocked/${a.user}`);
    await p.rooms("DELETE", `/shares/${SHARE}`);
    expect((await p.comments(a, "GET")).status).toBe(404);
    expect((await p.comments(a, "DELETE", `/${id(1)}`)).status).toBe(404);
    expect((await p.waiting()).body).toEqual({ comments: [], deleted: [] });
    await p.make(OTHER);
    await p.open(true, OTHER);
    expect((await p.post(a, 1, OTHER)).status).toBe(409);
  });

  it("expires the sealed words and name after thirty days, without calling them Sent", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await p.post(a, 1);
    await runInDurableObject(p.stub, (_, state) => { state.storage.sql.exec("UPDATE page_comments SET at = at - ?", 31 * DAY); });
    expect((await p.waiting()).body.comments).toEqual([]);
    expect((await p.comments(a, "GET")).body.comments).toEqual([]);
    expect(await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec("SELECT 1 FROM page_comments WHERE sealed IS NOT NULL OR name IS NOT NULL").toArray())).toEqual([]);
    // A host that saved the copy before expiry can still confirm its local copy afterwards.
    expect((await p.taken([id(1)])).status).toBe(204);
    expect((await p.comments(a, "GET")).body.comments).toEqual([{ id: id(1), at: expect.any(Number), state: "taken" }]);
  });

  it("tracks an outsider for account deletion without adding them to the project's people", async () => {
    const p = await page();
    const a = await person("outside");
    await p.open();
    await p.post(a, 1);
    expect(await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec("SELECT 1 FROM people WHERE id = ?", a.user).toArray())).toEqual([]);
    expect((await env.DIRECTORY.get(env.DIRECTORY.idFromName(a.user)).notedRooms()).map((r) => r.room)).toContain(p.room);
    allowAccountPurge();
    expect(await call(a, "DELETE", "/api/account")).toEqual({ status: 204, body: {} });
    expect((await p.waiting()).body).toEqual({ comments: [], deleted: [{ share: SHARE, id: id(1) }] });
    await p.taken([], [id(1)]);
    expect(await runInDurableObject(p.stub, (_, state) => state.storage.sql.exec("SELECT 1 FROM page_comments WHERE author = ? OR name IS NOT NULL", a.user).toArray())).toEqual([]);
    const blocked = await person("blocked_without_commenting");
    expect((await p.comments(p.host, "PUT", `/blocked/${blocked.user}`)).status).toBe(204);
    expect((await env.DIRECTORY.get(env.DIRECTORY.idFromName(blocked.user)).notedRooms()).map((r) => r.room)).toContain(p.room);
    expect(await call(blocked, "DELETE", "/api/account")).toEqual({ status: 204, body: {} });
    expect((await p.comments(p.host, "GET", "/blocked")).body).toEqual({ blocked: [] });
  });

  it("keeps erasure within the verified identity instance", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await p.post(a, 1);
    await runInDurableObject(p.stub, (_, state) => {
      state.storage.sql.exec("INSERT INTO page_comment_ids (id, share) VALUES (?, ?)", id(2), SHARE);
      state.storage.sql.exec("INSERT INTO page_comments (id, share, author, issuer, name, circle, at, sealed, state) VALUES (?, ?, ?, ?, 'Other account', 'link', ?, ?, 'kept')", id(2), SHARE, a.user, "https://other-instance.test", Date.now(), SEALED);
    });
    expect((await p.comments(a, "GET")).body.comments.map((c: { id: string }) => c.id)).toEqual([id(1)]);
    expect((await p.comments(a, "DELETE", `/${id(2)}`)).status).toBe(404);
    await p.stub.forgetJoined(a.user, env.CLERK_ISSUER);
    const waiting = (await p.waiting()).body;
    expect(waiting.comments.map((c: { id: string }) => c.id)).toEqual([id(2)]);
    expect(waiting.deleted).toEqual([{ share: SHARE, id: id(1) }]);
  });

  it("clears every comment table when the creator deletes their account", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await p.post(a, 1);
    await p.comments(p.host, "PUT", `/blocked/${a.user}`);
    allowAccountPurge();
    expect(await call(p.host, "DELETE", "/api/account")).toEqual({ status: 204, body: {} });
    expect(await runInDurableObject(p.stub, (_, state) => {
      return ["page_comments", "page_comment_ids", "page_comment_blocks", "page_comment_settings"].map((table) => state.storage.sql.exec<{ n: number }>(`SELECT count(*) n FROM ${table}`).one().n);
    })).toEqual([0, 0, 0, 0]);
    expect((await p.comments(a, "GET")).status).toBe(404);
  });

  it("schedules expiry and erases an idle page from its alarm without a comment read", async () => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    await runInDurableObject(p.stub, async (_, state) => {
      for (const table of ["frames", "invites", "join_requests", "address_invites", "unlisted"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      await state.storage.deleteAlarm();
    });
    await p.post(a, 1);
    await runInDurableObject(p.stub, async (room, state) => {
      const { at } = state.storage.sql.exec<{ at: number }>("SELECT at FROM page_comments WHERE id = ?", id(1)).one();
      expect(await state.storage.getAlarm()).toBe(at + 30 * DAY);
      state.storage.sql.exec("UPDATE page_comments SET at = at - ?", 31 * DAY);
      await room.alarm();
      expect(state.storage.sql.exec("SELECT state, sealed, name FROM page_comments WHERE id = ?", id(1)).one()).toEqual({ state: "expired", sealed: null, name: null });
    });
  });

  it.each(["close", "revoke", "block", "forget", "unavailable"])("rechecks after identity waits: %s", async (change) => {
    const p = await page();
    const a = await person("reader");
    await p.open();
    let release!: () => void;
    clerk.gate = new Promise<void>((r) => { release = r; });
    const before = clerk.asked;
    const sending = p.post(a, 1);
    try {
      await vi.waitFor(() => expect(clerk.asked).toBeGreaterThan(before));
      if (change === "close") await p.open(false);
      if (change === "revoke") await p.rooms("DELETE", `/shares/${SHARE}`);
      if (change === "block") await p.comments(p.host, "PUT", `/blocked/${a.user}`);
      if (change === "forget") await p.stub.forgetJoined(a.user, env.CLERK_ISSUER);
      if (change === "unavailable") clerk.answers = 0;
    } finally { release(); }
    expect((await sending).status).toBe(change === "close" ? 409 : change === "revoke" ? 404 : change === "block" ? 403 : 503);
    expect((await p.waiting()).body.comments).toEqual([]);
  });
});
