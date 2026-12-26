import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Room } from "../src/room";
import type { Directory } from "../src/mail";
import { AWAKE_MS, REPORT_MS, countAwake, fairUseLimits, fairUseMail } from "../src/fairUse";
import { mockClerk, project, socket } from "./projectFixture";

const HOUR = 3_600_000;
const START = Date.UTC(2027, 2, 10, 12);
const LIMITS = { hours: 1000, bytes: 1e9 };

describe("counting awake time", () => {
  it("counts ten seconds from an event, and nothing more for events inside them", () => {
    const first = countAwake(null, START)!;
    expect(first).toEqual({ month: "2027-03", ms: AWAKE_MS, until: START + AWAKE_MS, told: 0 });
    expect(countAwake(first, START + AWAKE_MS - 1)).toBeNull();
    // One event a second for an hour is an hour; one a minute is ten seconds each.
    let busy = first, quiet = first;
    for (let s = 1; s < 3600; s++) busy = countAwake(busy, START + s * 1000) ?? busy;
    for (let m = 1; m < 60; m++) quiet = countAwake(quiet, START + m * 60_000) ?? quiet;
    expect(busy.ms).toBe(HOUR);
    expect(quiet.ms).toBe(60 * AWAKE_MS);
  });

  it("starts again in a new month, and keeps when it last told", () => {
    const had = { month: "2027-02", ms: 900 * HOUR, until: START - 1, told: 7 };
    expect(countAwake(had, START)).toEqual({ month: "2027-03", ms: AWAKE_MS, until: START + AWAKE_MS, told: 7 });
  });

  it("is off unless both limits are positive integers", () => {
    expect(fairUseLimits({ FAIR_USE_HOURS: "1000", FAIR_USE_BYTES: "1000000000" })).toEqual(LIMITS);
    for (const [h, b] of [[undefined, undefined], ["1000", undefined], ["0", "1"], ["1", "-1"], ["1e3", "1"], ["", "1"]]) expect(fairUseLimits({ FAIR_USE_HOURS: h, FAIR_USE_BYTES: b })).toBeNull();
  });

  it("says what went over, that nothing stops and that it is free", () => {
    const mail = fairUseMail(["hours", "storage"], { ms: 1234.4 * HOUR, bytes: 1.52e9 }, LIMITS);
    expect(mail.text).toContain("active for about 1,234 hours this month, added up. Fair use is 1,000.");
    expect(mail.text).toContain("hold about 1.5 GB. Fair use is 1 GB.");
    expect(mail.text).toContain("Nothing stops, and there is nothing to pay.");
    const barely = fairUseMail(["hours", "storage"], { ms: 1000 * HOUR + 1, bytes: 1e9 + 1 }, LIMITS).text;
    expect(barely).toContain("active for just over 1,000 hours");
    expect(barely).toContain("hold just over 1 GB");
    expect(fairUseMail(["storage"], { ms: 0, bytes: 2e9 }, LIMITS).text).not.toContain("hours");
  });
});

describe("one person's rooms added up", () => {
  let n = 0;
  const directory = async (...rooms: string[]) => {
    const d = env.DIRECTORY.get(env.DIRECTORY.idFromName(`user_fair${++n}`));
    for (const r of rooms) await d.claimRoom(r, "org", "project", 50);
    return d;
  };

  it("gives one note a month per limit, across rooms, and again the next month", async () => {
    const d = await directory("a", "b");
    expect(await d.roomUse("a", "2027-03", 600 * HOUR, 10, LIMITS)).toEqual({ over: [], ms: 600 * HOUR, bytes: 10 });
    expect(await d.roomUse("b", "2027-03", 400 * HOUR, 10, LIMITS)).toMatchObject({ over: [], ms: 1000 * HOUR });
    expect(await d.roomUse("b", "2027-03", 401 * HOUR, 10, LIMITS)).toMatchObject({ over: ["hours"], ms: 1001 * HOUR });
    expect(await d.roomUse("a", "2027-03", 601 * HOUR, 10, LIMITS)).toMatchObject({ over: [] });
    // The other limit has its own note, and a room that sleeps on holds what it did.
    expect(await d.roomUse("a", "2027-03", 602 * HOUR, 1e9, LIMITS)).toMatchObject({ over: ["storage"], bytes: 1e9 + 10 });
    expect(await d.roomUse("b", "2027-04", HOUR, 10, LIMITS)).toEqual({ over: ["storage"], ms: HOUR, bytes: 1e9 + 10 });
  });

  it("counts video links, and a deleted room's hours but not its bytes", async () => {
    const d = await directory("a", "b");
    await d.claimVideo("a", "v1", 100);
    await d.roomUse("a", "2027-03", 900 * HOUR, 5e8, LIMITS);
    await d.releaseVideo("a", "v1");
    await d.releaseRoom("a");
    await d.claimVideo("b", "v2", 40);
    expect(await d.roomUse("b", "2027-03", 101 * HOUR, 2, LIMITS)).toEqual({ over: ["hours"], ms: 1001 * HOUR, bytes: 42 });
    // A report still on its way when its room went counts for nothing.
    expect(await d.roomUse("a", "2027-03", 5000 * HOUR, 9e9, LIMITS)).toEqual({ over: [], ms: 0, bytes: 0 });
  });

  it("offers a note that couldn't be sent again", async () => {
    const d = await directory("a");
    expect((await d.roomUse("a", "2027-03", 1001 * HOUR, 1, LIMITS)).over).toEqual(["hours"]);
    await d.fairUseUnsent(["hours"]);
    expect((await d.roomUse("a", "2027-03", 1001 * HOUR, 1, LIMITS)).over).toEqual(["hours"]);
  });

  it("keeps nothing once the account is deleted", async () => {
    const d = await directory("a");
    await d.roomUse("a", "2027-03", 1001 * HOUR, 1, LIMITS);
    expect(await d.tryMarkDeleted()).toBe(true);
    expect((await d.roomUse("a", "2027-03", 1001 * HOUR, 1, LIMITS)).over).toEqual([]);
    await runInDurableObject(d, (_: Directory, state) => {
      for (const t of ["room_use", "fair_use_notes"]) expect(state.storage.sql.exec(`SELECT * FROM ${t}`).toArray(), t).toEqual([]);
    });
  });
});

describe("a project in use", () => {
  /** What Resend was sent, and the status it answers with. */
  const mail = { sent: [] as { to: string[]; subject: string; text: string }[], status: 200, lost: false };
  beforeEach(() => {
    mail.sent = [];
    mail.status = 200;
    mail.lost = false;
    mockClerk();
    const before = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (String(input) !== "https://api.resend.com/emails") return before(input, init);
      mail.sent.push(JSON.parse(String(init?.body)));
      if (mail.lost) throw new Error("the connection closed");
      return new Response("{}", { status: mail.status });
    });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Has the room find `ms` of awake time already counted this month, last told an hour ago. */
  const wasAwake = (stub: DurableObjectStub<Room>, ms: number) => runInDurableObject(stub, (room: Room, state) => {
    const now = Date.now();
    state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('awake', ?)", JSON.stringify({ month: new Date(now).toISOString().slice(0, 7), ms, until: now - 1, told: now - REPORT_MS }));
    (room as unknown as { awakeUntil: number }).awakeUntil = 0;
  });
  const awake = (stub: DurableObjectStub<Room>) => runInDurableObject(stub, (_: Room, state) => JSON.parse(state.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'awake'").one().v));

  it("emails its owner once past the hours, and goes on answering", async () => {
    const p = await project();
    await wasAwake(p.stub, 1001 * HOUR);
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
    await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
    expect(mail.sent[0].to).toEqual([`${p.host.user}@example.com`]);
    expect(mail.sent[0].text).toContain("1,001 hours");
    await wasAwake(p.stub, 1002 * HOUR);
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(mail.sent).toHaveLength(1);
  });

  it("tries again an hour later when the email is refused", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await project();
    mail.status = 429;
    await wasAwake(p.stub, 1001 * HOUR);
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user));
    await vi.waitFor(async () => {
      expect(mail.sent).toHaveLength(1);
      expect(await runInDurableObject(directory, (_: Directory, state) => state.storage.sql.exec("SELECT * FROM fair_use_notes").toArray())).toEqual([]);
    });
    mail.status = 200;
    await wasAwake(p.stub, 1001 * HOUR);
    await p.api(p.host, "GET", "/tasks");
    await vi.waitFor(() => expect(mail.sent).toHaveLength(2));
  });

  it.each([["whose answer was lost", true, 200], ["answered with a server error", false, 500]])("doesn't send again a note %s, as it may have arrived", async (_, lost, status) => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await project();
    Object.assign(mail, { lost, status });
    await wasAwake(p.stub, 1001 * HOUR);
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
    await vi.waitFor(() => expect(warned).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 100));
    Object.assign(mail, { lost: false, status: 200 });
    await wasAwake(p.stub, 1002 * HOUR);
    await p.api(p.host, "GET", "/tasks");
    await new Promise((r) => setTimeout(r, 100));
    expect(mail.sent).toHaveLength(1);
  });

  it("sends one note a month per limit: hours, then storage, then neither again", async () => {
    const p = await project();
    await wasAwake(p.stub, 1001 * HOUR);
    await p.api(p.host, "GET", "/tasks");
    await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
    await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user)), (_: Directory, state) =>
      void state.storage.sql.exec("INSERT INTO videos (room, id, bytes) VALUES ('r', 'v', 2000000000)"));
    for (const hours of [1002, 1003]) {
      await wasAwake(p.stub, hours * HOUR);
      await p.api(p.host, "GET", "/tasks");
      await vi.waitFor(() => expect(mail.sent).toHaveLength(2));
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(mail.sent.map((m) => [m.text.includes("hours this month"), m.text.includes("GB. Fair use")])).toEqual([[true, false], [false, true]]);
  });

  it("counts a socket's messages, writes at most once in ten seconds and says nothing under the limits", async () => {
    const p = await project();
    const s = await socket(p.room, p.host);
    await s.until((m) => m.type === "hello");
    await wasAwake(p.stub, 5 * HOUR);
    for (let i = 0; i < 5; i++) s.send({ type: "nothing" });
    await vi.waitFor(async () => expect((await awake(p.stub)).ms).toBe(5 * HOUR + AWAKE_MS));
    s.send({ type: "nothing" });
    await new Promise((r) => setTimeout(r, 100));
    expect((await awake(p.stub)).ms).toBe(5 * HOUR + AWAKE_MS);
    expect(mail.sent).toEqual([]);
    s.ws.close();
  });

  it("forgets its count with its creator's account, and starts no other", async () => {
    const p = await project();
    await wasAwake(p.stub, 5 * HOUR);
    await p.stub.closeItemShares(p.host.user);
    await runInDurableObject(p.stub, (room: Room) => void ((room as unknown as { awakeUntil: number }).awakeUntil = 0));
    await p.api(p.host, "GET", "/tasks");
    await runInDurableObject(p.stub, (_: Room, state) => expect(state.storage.sql.exec("SELECT v FROM meta WHERE k = 'awake'").toArray()).toEqual([]));
  });

  it("answers as ever when the count can't be kept", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const p = await project();
    await runInDurableObject(p.stub, (room: Room, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('awake', 'not json')");
      (room as unknown as { awakeUntil: number }).awakeUntil = 0;
    });
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
    expect(logged).toHaveBeenCalledWith("fair use: SyntaxError");
  });

  it("makes no storage for a room that doesn't exist", async () => {
    const stub = env.ROOMS.get(env.ROOMS.idFromName("e".repeat(32)));
    await stub.fetch("https://room/tasks");
    await runInDurableObject(stub, (_: Room, state) => expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'meta'").toArray()).toEqual([]));
  });
});
