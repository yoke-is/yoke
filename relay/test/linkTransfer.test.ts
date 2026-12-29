// The hand-over transfer of Link a device: an old Mac answers a new Mac's asks, one at a time.
import { SELF, createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import relay, { type Env } from "../src/index";
import type { Directory } from "../src/mail";
import { BASE, call, person, type Someone } from "./projectFixture";

const MIN = 60 * 1000;
const id = (n: number) => String(n).padStart(22, "A");
const [ONE, TWO] = [id(1), id(2)];
const post = (who: Someone | null, t: string, kind: string, body: unknown) => call(who, "POST", `/api/link/transfer/${t}/${kind}`, body);
const read = async (who: Someone, t: string, q = "") => (await call(who, "GET", `/api/link/transfer/${t}${q}`)).body;
const open = (who: Someone, t: string, record = `open-${t}`) => post(who, t, "open", { record });
const ask = (who: Someone, t: string, n: number, record = `ask${n}`) => post(who, t, "ask", { n, record });
const reply = (who: Someone, t: string, n: number, chunks: number, record = `answer${n}`) => post(who, t, "answer", { n, chunks, record });
const chunk = (who: Someone, t: string, n: number, place: number, data = `chunk${n}-${place}`) => post(who, t, "chunk", { n, place, data });
const end = (who: Someone, t: string, side: string, record = `end-${side}`) => post(who, t, "end", { side, record });
/** What a write came to: "taken", or the refusal's name. */
const said = async (r: Promise<{ status: number; body: Record<string, unknown> }>) => { const { status, body } = await r; return status === 200 ? "taken" : body.error; };
const inside = <T>(who: Someone, f: (d: Directory, sql: SqlStorage, state: DurableObjectState) => T) =>
  runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(who.user)), (d: Directory, state) => f(d, state.storage.sql, state));
/** As if `ms` had gone by since everything here began. */
const age = (who: Someone, ms: number) => inside(who, (_, sql) => {
  sql.exec("UPDATE link_transfer SET at = at - ?", ms);
  sql.exec("UPDATE link_ended SET at = at - ?", ms);
});
const rows = (who: Someone, table: string) => inside(who, (_, sql) => sql.exec<{ c: number }>(`SELECT count(*) AS c FROM ${table}`).one().c);
/** Keeps `n` ids as ended. */
const keep = async (who: Someone, n: number) => { for (let i = 0; i < n; i++) expect(await said(end(who, id(100 + i), "new"))).toBe("taken"); };

let ann: Someone;
beforeEach(async () => void (ann = await person("ann")));

describe("the hand-over transfer", () => {
  it("carries one ask at a time, its answer and the answer's chunks", async () => {
    expect(await read(ann, ONE)).toEqual({ open: null, expires: null, ask: null, answer: null, chunk: null, ended: null });
    await open(ann, ONE);
    await ask(ann, ONE, 1);
    await reply(ann, ONE, 1, 2);
    await chunk(ann, ONE, 1, 1);
    const got = await read(ann, ONE, "?place=1");
    expect(got).toEqual({ open: `open-${ONE}`, expires: expect.any(Number), ask: { n: 1, record: "ask1" }, answer: { n: 1, chunks: 2, record: "answer1" }, chunk: "chunk1-1", ended: null });
    expect((await read(ann, ONE, "?place=0")).chunk).toBeNull();
    // A Mac that has read ask 1 is told of nothing until a newer one.
    expect(await read(ann, ONE, "?after=1&place=1")).toMatchObject({ open: `open-${ONE}`, ask: null, answer: null, chunk: null });
  });

  it("deletes the last answer and its chunks at a new ask, and takes nothing for an earlier one", async () => {
    await open(ann, ONE);
    await ask(ann, ONE, 1);
    await reply(ann, ONE, 1, 1);
    await chunk(ann, ONE, 1, 0);
    expect(await said(ask(ann, ONE, 3))).toBe("taken");
    expect(await read(ann, ONE, "?place=0")).toMatchObject({ ask: { n: 3 }, answer: null, chunk: null });
    expect(await rows(ann, "link_chunks")).toBe(0);
    expect(await said(ask(ann, ONE, 2))).toBe("stale");
    expect(await said(ask(ann, ONE, 3, "other"))).toBe("stale");
    expect(await said(reply(ann, ONE, 1, 1))).toBe("stale");
    expect(await said(reply(ann, ONE, 4, 1))).toBe("stale");
    await reply(ann, ONE, 3, 1);
    expect(await said(chunk(ann, ONE, 1, 0))).toBe("stale");
    expect(await read(ann, ONE, "?place=0")).toMatchObject({ ask: { n: 3, record: "ask3" }, answer: { record: "answer3" }, chunk: null });
  });

  it("takes each place once, and only places the answer has", async () => {
    await open(ann, ONE);
    await ask(ann, ONE, 1);
    expect(await said(chunk(ann, ONE, 1, 0))).toBe("bad_place");
    await reply(ann, ONE, 1, 2);
    expect(await said(reply(ann, ONE, 1, 2, "other"))).toBe("conflict");
    expect(await said(reply(ann, ONE, 1, 1))).toBe("conflict");
    expect(await said(chunk(ann, ONE, 1, 2))).toBe("bad_place");
    await chunk(ann, ONE, 1, 0);
    expect(await said(chunk(ann, ONE, 1, 0, "other"))).toBe("conflict");
    expect((await read(ann, ONE, "?place=0")).chunk).toBe("chunk1-0");
  });

  it("takes every record and chunk twice, the second changing nothing", async () => {
    const writes = [() => open(ann, ONE), () => ask(ann, ONE, 1), () => reply(ann, ONE, 1, 1), () => chunk(ann, ONE, 1, 0)];
    for (const write of writes) {
      expect(await said(write())).toBe("taken");
      await age(ann, MIN);
      const before = await read(ann, ONE, "?place=0");
      expect(await said(write())).toBe("taken");
      expect(await read(ann, ONE, "?place=0")).toEqual(before);
    }
    // The Open again, once more has happened: its clock and what followed it stay.
    const before = await read(ann, ONE, "?place=0");
    expect(await said(open(ann, ONE))).toBe("taken");
    expect(await read(ann, ONE, "?place=0")).toEqual(before);
    expect(await said(open(ann, ONE, "other"))).toBe("conflict");
    for (let i = 0; i < 2; i++) expect(await said(end(ann, ONE, "new"))).toBe("taken");
    expect(await read(ann, ONE)).toMatchObject({ open: null, ended: { new: "end-new", old: null } });
    expect(await rows(ann, "link_ended")).toBe(1);
  });

  it("goes 30 minutes after its Open, whatever happens in between", async () => {
    await open(ann, ONE);
    await age(ann, 29 * MIN);
    await ask(ann, ONE, 1);
    await reply(ann, ONE, 1, 1);
    await chunk(ann, ONE, 1, 0);
    expect((await read(ann, ONE)).open).toBe(`open-${ONE}`);
    await age(ann, MIN);
    expect(await read(ann, ONE, "?place=0")).toEqual({ open: null, expires: null, ask: null, answer: null, chunk: null, ended: null });
    expect(await said(ask(ann, ONE, 2))).toBe("gone");
    expect(await rows(ann, "link_chunks")).toBe(0);
  });

  it("replaces another transfer at a new Open, and refuses a late repeat of the older one", async () => {
    await open(ann, ONE);
    await ask(ann, ONE, 1);
    await reply(ann, ONE, 1, 1);
    await chunk(ann, ONE, 1, 0);
    expect(await said(open(ann, TWO))).toBe("taken");
    expect(await read(ann, ONE)).toMatchObject({ open: null, ended: { new: null, old: null } });
    expect(await read(ann, TWO, "?place=0")).toMatchObject({ open: `open-${TWO}`, ask: null, answer: null, chunk: null, ended: null });
    expect(await said(open(ann, ONE))).toBe("ended");
    for (const late of [ask(ann, ONE, 2), reply(ann, ONE, 1, 1), chunk(ann, ONE, 1, 0)]) expect(await said(late)).toBe("ended");
    expect((await read(ann, TWO)).open).toBe(`open-${TWO}`);
  });

  it("takes an End before, during and after a transfer, keeps it, and refuses a later Open", async () => {
    expect(await said(end(ann, ONE, "new"))).toBe("taken");
    expect(await said(open(ann, ONE))).toBe("ended");
    expect((await read(ann, ONE)).ended).toEqual({ new: "end-new", old: null });

    await open(ann, TWO);
    await ask(ann, TWO, 1);
    expect(await said(end(ann, TWO, "old"))).toBe("taken");
    expect(await rows(ann, "link_transfer")).toBe(0);
    expect(await said(open(ann, TWO))).toBe("ended");
    // Both Macs' Ends stay side by side, and each Mac's first one stands.
    expect(await said(end(ann, TWO, "new", "finished"))).toBe("taken");
    expect(await said(end(ann, TWO, "new", "cancelled"))).toBe("ended");
    expect((await read(ann, TWO)).ended).toEqual({ new: "finished", old: "end-old" });

    await open(ann, id(3));
    await age(ann, 30 * MIN);
    expect(await said(end(ann, id(3), "new"))).toBe("taken");
    expect(await said(open(ann, id(3)))).toBe("ended");
  });

  it("keeps an ended id for 30 minutes, and leaves another transfer alone", async () => {
    await open(ann, TWO);
    await end(ann, ONE, "new");
    expect((await read(ann, TWO)).open).toBe(`open-${TWO}`);
    await age(ann, 30 * MIN - 5000);
    expect((await read(ann, ONE)).ended).toEqual({ new: "end-new", old: null });
    await age(ann, 5000);
    expect((await read(ann, ONE)).ended).toBeNull();
  });

  it("keeps 20 ended ids and drops none early: a new Open or a new id's End waits", async () => {
    await keep(ann, 19);
    await open(ann, ONE);
    expect(await said(end(ann, id(119), "new"))).toBe("taken");
    expect(await said(end(ann, id(120), "new"))).toBe("too_many");
    expect(await said(open(ann, TWO))).toBe("too_many");
    expect(await said(open(ann, ONE))).toBe("taken");
    // The other Mac's End for an id it keeps, and any End of the transfer it holds, still count.
    expect(await said(end(ann, id(100), "old"))).toBe("taken");
    expect(await said(end(ann, ONE, "old"))).toBe("taken");
    for (let i = 0; i < 20; i++) expect((await read(ann, id(100 + i))).ended).toMatchObject({ new: "end-new" });
    await age(ann, 30 * MIN);
    expect(await said(open(ann, TWO))).toBe("taken");
  });

  it("replaces a transfer while 19 ids are kept, and not while 20 are", async () => {
    await keep(ann, 19);
    await open(ann, ONE);
    expect(await said(open(ann, TWO))).toBe("taken");
    expect(await said(open(ann, id(3)))).toBe("too_many");
    expect((await read(ann, TWO)).open).toBe(`open-${TWO}`);
  });

  it("is each person's own", async () => {
    const eve = await person("eve");
    await open(ann, ONE);
    await ask(ann, ONE, 1);
    expect(await read(eve, ONE)).toMatchObject({ open: null, ask: null, ended: null });
    expect(await said(reply(eve, ONE, 1, 0))).toBe("gone");
    expect(await said(end(eve, ONE, "old"))).toBe("taken");
    expect(await said(open(eve, ONE, "eves"))).toBe("ended");
    expect(await read(ann, ONE)).toMatchObject({ open: `open-${ONE}`, ask: { n: 1 }, answer: null, ended: null });
    expect((await call(null, "GET", `/api/link/transfer/${ONE}`)).status).toBe(401);
    expect((await post(null, ONE, "open", { record: "a" })).status).toBe(401);
  });

  it("holds each size at its bound and refuses one over", async () => {
    /** A body padded to `size` bytes. */
    const send = async (kind: string, body: object, size: number) => {
      const text = JSON.stringify(body);
      const res = await SELF.fetch(`${BASE}/api/link/transfer/${ONE}/${kind}`, { method: "POST", headers: { authorization: `Bearer ${ann.token}` }, body: text + " ".repeat(size - text.length) });
      await res.text();
      return res.status;
    };
    const KB = 1024;
    const kinds: [string, object][] = [["open", { record: "o" }], ["ask", { n: 1, record: "a" }], ["answer", { n: 1, chunks: 32, record: "b" }]];
    for (const [kind, body] of kinds) {
      expect(await send(kind, body, 16 * KB + 1), kind).toBe(413);
      expect(await send(kind, body, 16 * KB), kind).toBe(200);
    }
    const full = "c".repeat(65_536);
    expect(await send("chunk", { n: 1, place: 0, data: full }, 70 * KB + 1)).toBe(413);
    expect(await said(chunk(ann, ONE, 1, 0, `${full}c`))).toBe("bad_record");
    expect(await send("chunk", { n: 1, place: 0, data: full }, 70 * KB)).toBe(200);
    expect((await read(ann, ONE, "?place=0")).chunk).toBe(full);
    expect(await said(chunk(ann, ONE, 1, 31))).toBe("taken");
    expect(await said(chunk(ann, ONE, 1, 32))).toBe("bad_record");
    await ask(ann, ONE, 2);
    expect(await said(reply(ann, ONE, 2, 33))).toBe("bad_record");
    expect(await send("end", { side: "new", record: "e" }, 16 * KB + 1)).toBe(413);
    expect(await send("end", { side: "new", record: "e" }, 16 * KB)).toBe(200);
  });

  it("refuses requests that aren't exactly one of its own", async () => {
    await open(ann, ONE);
    for (const [kind, body] of [
      ["open", {}], ["open", { record: "" }], ["open", { record: "not b64!" }], ["open", { record: "a", more: 1 }], ["open", ["a"]],
      ["ask", { record: "a" }], ["ask", { n: 0, record: "a" }], ["ask", { n: 1.5, record: "a" }], ["ask", { n: "1", record: "a" }],
      ["answer", { n: 1, record: "a" }], ["answer", { n: 1, chunks: -1, record: "a" }], ["chunk", { n: 1, place: -1, data: "a" }],
      ["chunk", { n: 1, place: 0, data: "" }], ["end", { record: "a" }], ["end", { side: "both", record: "a" }],
    ] as const) expect(await said(post(ann, ONE, kind, body)), `${kind} ${JSON.stringify(body)}`).toBe("bad_record");
    for (const q of ["?after=-1", "?after=x", "?place=-1", "?place=32", "?place="]) expect((await call(ann, "GET", `/api/link/transfer/${ONE}${q}`)).status, q).toBe(400);
    for (const path of ["short", `${ONE}x`, `${ONE}/other`, `${ONE}/open/x`]) expect((await call(ann, "POST", `/api/link/transfer/${path}`, { record: "a" })).status, path).toBe(404);
    expect((await call(ann, "POST", `/api/link/transfer/${ONE}`, { record: "a" })).status).toBe(405);
    expect((await call(ann, "GET", `/api/link/transfer/${ONE}/open`)).status).toBe(405);
  });

  it("counts writes, not reads, against a limit of its own", async () => {
    const keys: string[] = [];
    const limits = { ...env, ROOMS_RL: { limit: async () => ({ success: false }) }, LINK_RL: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: keys.length < 2 }; } } } as unknown as Env;
    const ask = async (method: string, path: string, body?: unknown) =>
      (await relay.fetch(new Request(`${BASE}/api/link/transfer/${path}`, { method, headers: { authorization: `Bearer ${ann.token}` }, ...(body ? { body: JSON.stringify(body) } : {}) }), limits, createExecutionContext())).status;
    expect(await ask("POST", `${ONE}/open`, { record: "a" })).toBe(200);
    expect(await ask("GET", ONE)).toBe(200);
    expect(await ask("POST", `${ONE}/ask`, { n: 1, record: "a" })).toBe(429);
    expect(keys).toEqual([ann.user, ann.user]);
  });

  it("is deleted by its alarm, which the mailbox shares without either losing its time", async () => {
    const alarm = () => inside(ann, (_, __, state) => state.storage.getAlarm());
    await open(ann, ONE);
    const opened = (await read(ann, ONE)).expires;
    expect(await alarm()).toBe(opened);
    // The mailbox goes sooner, so its time is next; then the transfer's is again.
    const mailbox = (await call(ann, "POST", "/api/link", { side: "new", frame: "commit" })).body.expires;
    expect(await alarm()).toBe(mailbox);
    await inside(ann, async (d, sql, state) => {
      sql.exec("UPDATE link_frames SET at = 0");
      await state.storage.deleteAlarm();
      await d.alarm();
      expect(sql.exec("SELECT count(*) AS c FROM link_frames").one().c).toBe(0);
    });
    expect(await alarm()).toBe(opened);
    // A mailbox opened late in the transfer doesn't put the transfer's end off.
    await age(ann, 28 * MIN);
    await call(ann, "POST", "/api/link", { side: "new", frame: "commit" });
    expect(await alarm()).toBe((await read(ann, ONE)).expires);
    // Nor does an id kept as ended later on.
    await end(ann, TWO, "new");
    expect(await alarm()).toBe((await read(ann, ONE)).expires);
    await age(ann, 30 * MIN);
    await inside(ann, (d) => d.alarm());
    for (const table of ["link_transfer", "link_chunks", "link_ended"]) expect(await rows(ann, table), table).toBe(0);
  });
});
