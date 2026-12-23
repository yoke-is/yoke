// The pairing mailbox of Link a device: a person's two Macs pass each other a few frames.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LINK_FRAME_MAX, LINK_MS, linkExpiry } from "../src/link";
import type { Directory } from "../src/mail";
import { call, person, type Someone } from "./projectFixture";

const put = (who: Someone, side: string, frame: string) => call(who, "POST", "/api/link", { side, frame });
const read = (who: Someone, side: string, after = 0) => call(who, "GET", `/api/link?side=${side}&after=${after}`);
const directory = (who: Someone) => env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user));
/** Moves the mailbox's frames `ms` into the past, as if that long had gone by. */
const age = (who: Someone, ms: number) =>
  runInDurableObject(directory(who), (_: Directory, state) => {
    state.storage.sql.exec("UPDATE link_frames SET at = at - ?", ms);
  });

describe("the pairing mailbox", () => {
  it("passes each Mac the other's frames, in order", async () => {
    const ann = await person("ann");
    expect((await put(ann, "new", "commit")).status).toBe(201);
    const answered = await put(ann, "old", "answer");
    expect(answered.status).toBe(201);
    expect((await put(ann, "new", "reveal")).status).toBe(201);
    const old = await read(ann, "old");
    expect(old.status).toBe(200);
    expect(old.body.frames.map((f: { frame: string }) => f.frame)).toEqual(["commit", "reveal"]);
    const newer = await read(ann, "new");
    expect(newer.body.frames).toEqual([{ n: answered.body.n, frame: "answer" }]);
    // Only what came after the last one each Mac read.
    expect((await read(ann, "old", old.body.frames[0].n)).body.frames.map((f: { frame: string }) => f.frame)).toEqual(["reveal"]);
    expect(newer.body.expires).toBe(answered.body.expires);
  });

  it("is each person's own: someone else's Mac reads nothing of it", async () => {
    const ann = await person("ann"), eve = await person("eve");
    expect((await put(ann, "new", "commit")).status).toBe(201);
    expect((await read(eve, "old")).body.frames).toEqual([]);
    expect((await call(null, "GET", "/api/link?side=old")).status).toBe(401);
    expect((await call(null, "POST", "/api/link", { side: "new", frame: "x" })).status).toBe(401);
  });

  it("holds 4 frames at most", async () => {
    const ann = await person("ann");
    for (const [side, frame] of [["new", "a"], ["old", "b"], ["new", "c"], ["old", "d"]]) {
      expect((await put(ann, side, frame)).status).toBe(201);
    }
    const full = await put(ann, "new", "e");
    expect(full.status).toBe(409);
    expect(full.body.error).toBe("mailbox_full");
    expect((await read(ann, "old")).body.frames.map((f: { frame: string }) => f.frame)).toEqual(["a", "c"]);
  });

  it("goes 5 minutes after its first frame, and a new exchange starts empty", async () => {
    const ann = await person("ann");
    for (const [side, frame] of [["new", "a"], ["old", "b"], ["new", "c"], ["old", "d"]]) await put(ann, side, frame);
    await age(ann, 5 * 60 * 1000 - 1000);
    expect((await read(ann, "new")).body.frames.length).toBe(2);
    await age(ann, 1000);
    expect((await read(ann, "new")).body).toEqual({ frames: [], expires: null });
    expect((await put(ann, "new", "fresh")).status).toBe(201);
    expect((await read(ann, "old")).body.frames.map((f: { frame: string }) => f.frame)).toEqual(["fresh"]);
  });

  it("is deleted by its alarm even if neither Mac comes back", async () => {
    const ann = await person("ann");
    await put(ann, "new", "commit");
    await age(ann, 5 * 60 * 1000);
    await runInDurableObject(directory(ann), async (d: Directory, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
      await d.alarm();
      expect(state.storage.sql.exec("SELECT count(*) AS c FROM link_frames").one().c).toBe(0);
    });
  });

  it("is set again by an alarm that comes early", async () => {
    const ann = await person("ann");
    await put(ann, "new", "commit");
    await runInDurableObject(directory(ann), async (d: Directory, state) => {
      await state.storage.deleteAlarm();
      await d.alarm();
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(state.storage.sql.exec("SELECT count(*) AS c FROM link_frames").one().c).toBe(1);
    });
  });

  it("is emptied when either Mac ends the exchange, and a new one never reuses a frame's number", async () => {
    const ann = await person("ann");
    await put(ann, "new", "commit");
    const last = (await put(ann, "new", "reveal")).body.n;
    expect((await call(ann, "DELETE", "/api/link")).status).toBe(204);
    expect((await read(ann, "old")).body.frames).toEqual([]);
    // A Mac still reading from its old place sees the new exchange's first frame.
    await put(ann, "new", "again");
    expect((await read(ann, "old", last)).body.frames.map((f: { frame: string }) => f.frame)).toEqual(["again"]);
  });

  it("lapses at exactly 5 minutes", async () => {
    const ann = await person("ann");
    await put(ann, "new", "commit");
    await runInDurableObject(directory(ann), (_: Directory, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE link_frames SET at = 1000");
      expect(linkExpiry(sql, 1000 + LINK_MS - 1)).toBe(1000 + LINK_MS);
      expect(linkExpiry(sql, 1000 + LINK_MS)).toBeNull();
      expect(sql.exec("SELECT count(*) AS c FROM link_frames").one().c).toBe(0);
    });
  });

  it("takes a new exchange's frame once a full one has lapsed", async () => {
    const ann = await person("ann");
    for (const [side, frame] of [["new", "a"], ["old", "b"], ["new", "c"], ["old", "d"]]) await put(ann, side, frame);
    await age(ann, LINK_MS);
    const fresh = await put(ann, "new", "fresh");
    expect(fresh.status).toBe(201);
    expect(fresh.body.expires).toBeGreaterThan(Date.now());
  });

  it("refuses frames and reads it can't take", async () => {
    const ann = await person("ann"), bob = await person("bob");
    for (const body of [
      { side: "new" }, { side: "both", frame: "a" }, { side: "new", frame: "" }, { side: "new", frame: "not b64!" },
      { side: "new", frame: "A".repeat(LINK_FRAME_MAX + 1) }, { side: "new", frame: "a", more: 1 }, { side: "new", frame: 7 },
    ]) {
      expect((await call(ann, "POST", "/api/link", body)).status).toBe(400);
    }
    expect((await put(ann, "new", "A".repeat(LINK_FRAME_MAX))).status).toBe(201);
    for (const q of ["", "?side=both", "?side=new&after=-1", "?side=new&after=x"]) {
      expect((await call(bob, "GET", `/api/link${q}`)).status).toBe(400);
    }
    expect((await call(ann, "PUT", "/api/link", { side: "new", frame: "a" })).status).toBe(405);
  });

  it("lets both Macs read as often as they poll", async () => {
    const ann = await person("ann");
    await put(ann, "new", "commit");
    for (let i = 0; i < 30; i++) expect((await read(ann, "old")).status).toBe(200);
  });
});
