import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Room } from "../src/room";
import type { Directory } from "../src/mail";
import { AWAKE_MS, REPORT_MS, countAwake, fairUseLimits } from "../src/fairUse";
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

});

/** What a person's record keeps of each of their rooms. */
const kept = (directory: DurableObjectStub<Directory>) =>
  runInDurableObject(directory, (_: Directory, state) => state.storage.sql.exec("SELECT * FROM room_use ORDER BY room").toArray());

describe("what a person's record keeps", () => {
  let n = 0;
  const directory = async (...rooms: string[]) => {
    const d = env.DIRECTORY.get(env.DIRECTORY.idFromName(`user_fair${++n}`));
    for (const r of rooms) await d.claimRoom(r, "org", "project", 50);
    return d;
  };

  it("is each room's latest month and size", async () => {
    const d = await directory("a", "b");
    await d.roomUse("a", "2027-03", 600 * HOUR, 10);
    await d.roomUse("b", "2027-03", 400 * HOUR, 20);
    await d.roomUse("b", "2027-04", HOUR, 30);
    // A room that sleeps on still holds what it did.
    expect(await kept(d)).toEqual([{ room: "a", month: "2027-03", ms: 600 * HOUR, bytes: 10 }, { room: "b", month: "2027-04", ms: HOUR, bytes: 30 }]);
  });

  it("is a deleted room's hours until the month ends, and nothing of a room it doesn't list", async () => {
    const d = await directory("a", "b");
    await d.roomUse("a", "2027-03", 900 * HOUR, 5e8);
    await d.releaseRoom("a");
    // A report still on its way when its room went counts for nothing.
    await d.roomUse("a", "2027-03", 5000 * HOUR, 9e9);
    expect(await kept(d)).toEqual([{ room: "a", month: "2027-03", ms: 900 * HOUR, bytes: 0 }]);
    await d.roomUse("b", "2027-04", HOUR, 1);
    expect(await kept(d)).toEqual([{ room: "b", month: "2027-04", ms: HOUR, bytes: 1 }]);
  });

  it("is nothing once the account is deleted", async () => {
    const d = await directory("a");
    await d.roomUse("a", "2027-03", HOUR, 1);
    expect(await d.tryMarkDeleted()).toBe(true);
    await d.roomUse("a", "2027-03", HOUR, 1);
    expect(await kept(d)).toEqual([]);
  });
});

describe("a project in use", () => {
  beforeEach(() => { mockClerk(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Has the room find `ms` of awake time already counted this month, last told an hour ago. */
  const wasAwake = (stub: DurableObjectStub<Room>, ms: number) => runInDurableObject(stub, (room: Room, state) => {
    const now = Date.now();
    state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('awake', ?)", JSON.stringify({ month: new Date(now).toISOString().slice(0, 7), ms, until: now - 1, told: now - REPORT_MS }));
    (room as unknown as { awakeUntil: number }).awakeUntil = 0;
  });
  const awake = (stub: DurableObjectStub<Room>) => runInDurableObject(stub, (_: Room, state) => JSON.parse(state.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'awake'").one().v));

  it("tells its owner's record at most once an hour, past any limit, and sends no email", async () => {
    const p = await project();
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(p.host.user));
    await wasAwake(p.stub, 1001 * HOUR);
    expect((await p.api(p.host, "GET", "/tasks")).status).toBe(200);
    const size = await runInDurableObject(p.stub, (_: Room, state) => state.storage.sql.databaseSize);
    const month = new Date().toISOString().slice(0, 7);
    await vi.waitFor(async () => expect(await kept(directory)).toEqual([{ room: p.room, month, ms: 1001 * HOUR + AWAKE_MS, bytes: size }]));
    // Ten seconds on it counts again, but has told within the hour.
    await runInDurableObject(p.stub, (room: Room, state) => {
      state.storage.sql.exec("UPDATE meta SET v = json_set(v, '$.until', 0) WHERE k = 'awake'");
      (room as unknown as { awakeUntil: number }).awakeUntil = 0;
    });
    await p.api(p.host, "GET", "/tasks");
    expect((await awake(p.stub)).ms).toBe(1001 * HOUR + 2 * AWAKE_MS);
    await new Promise((r) => setTimeout(r, 100));
    expect((await kept(directory))[0].ms).toBe(1001 * HOUR + AWAKE_MS);
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([to]) => String(to).includes("resend"))).toEqual([]);
  });

  it("counts a socket's messages, and writes at most once in ten seconds", async () => {
    const p = await project();
    const s = await socket(p.room, p.host);
    await s.until((m) => m.type === "hello");
    await wasAwake(p.stub, 5 * HOUR);
    for (let i = 0; i < 5; i++) s.send({ type: "nothing" });
    await vi.waitFor(async () => expect((await awake(p.stub)).ms).toBe(5 * HOUR + AWAKE_MS));
    s.send({ type: "nothing" });
    await new Promise((r) => setTimeout(r, 100));
    expect((await awake(p.stub)).ms).toBe(5 * HOUR + AWAKE_MS);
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
