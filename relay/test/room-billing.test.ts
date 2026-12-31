import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import keyAsk from "../../test-fixtures/key-ask.json";
import { BACKLOG_MAX, BACKLOG_MS, HELD_MAX, Room, YJS_BACKLOG_MAX, type Frame } from "../src/room";

it("keeps append reads bounded for both full frame classes after a legacy room upgrades", async () => {
  const stub = env.ROOMS.get(env.ROOMS.newUniqueId());
  await runInDurableObject(stub, async (room, state) => {
    const owner = "user_billing_test";
    expect(await room.init("org_billing_test", owner, {
      role: "org:admin", name: "Test Owner", email: "owner@example.test",
    }, "project", "room-billing-test")).toBe(true);

    // The pre-counter schema retained mixed frames with a separate cap for each class.
    const { sql } = state.storage;
    sql.exec("DROP TRIGGER frames_count_insert; DROP TRIGGER frames_count_delete; DROP TABLE frame_counts; DROP INDEX frames_by_time");
    const total = BACKLOG_MAX + YJS_BACKLOG_MAX;
    sql.exec(`WITH RECURSIVE numbers(seq) AS (
        VALUES (1) UNION ALL SELECT seq + 1 FROM numbers WHERE seq < ?1
      )
      INSERT INTO frames (seq, ts, frame, yjs)
      SELECT seq, ?2, json_object('v', 1, 'seq', seq, 'from', ?3,
        'type', CASE WHEN seq > ?4 THEN 'yjs' ELSE 'event' END, 'body', 'retained'),
        seq > ?4
      FROM numbers`, total, Date.now(), owner, BACKLOG_MAX);
    sql.exec("INSERT INTO meta (k, v) VALUES ('seq', ?)", String(total));

    // The upgrade reads the existing backlog once. Meter only the appends that follow it.
    const fresh = new Room(state, env) as unknown as { sql: Pick<SqlStorage, "exec">; forward(frame: Frame): void };
    expect(sql.exec("SELECT yjs, n FROM frame_counts ORDER BY yjs").toArray()).toEqual([
      { yjs: 0, n: BACKLOG_MAX },
      { yjs: 1, n: YJS_BACKLOG_MAX },
      { yjs: 2, n: 0 },
      { yjs: 3, n: 0 },
      { yjs: 4, n: 0 },
    ]);

    // The second board takes the first one's place.
    for (const type of ["event", "yjs", "beads", "beads"] as const) {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      fresh.sql = {
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...params: unknown[]) {
          const cursor = sql.exec<T>(query, ...params);
          cursors.push(cursor);
          return cursor;
        },
      };
      try {
        fresh.forward({ v: 1, from: owner, type, body: `new ${type}` });
      } finally {
        fresh.sql = sql;
      }
      expect(cursors.some((cursor) => cursor.rowsWritten > 0), `${type} wrote rows`).toBe(true);
      expect(cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0), `${type} billed reads`).toBeLessThan(20);
    }

    expect(sql.exec("SELECT yjs, min(seq) AS oldest, count(*) AS n FROM frames GROUP BY yjs ORDER BY yjs").toArray()).toEqual([
      { yjs: 0, oldest: 2, n: BACKLOG_MAX },
      { yjs: 1, oldest: BACKLOG_MAX + 2, n: YJS_BACKLOG_MAX },
      { yjs: 3, oldest: total + 4, n: 1 },
    ]);
    expect(sql.exec("SELECT seq, json_extract(frame, '$.body') AS body FROM frames WHERE seq > ? ORDER BY seq", total).toArray())
      .toEqual([{ seq: total + 1, body: "new event" }, { seq: total + 2, body: "new yjs" }, { seq: total + 4, body: "new beads" }]);
  });
});

it("refuses a guest's key ask past the day's cap without counting the backlog again", async () => {
  const stub = env.ROOMS.get(env.ROOMS.newUniqueId());
  await runInDurableObject(stub, async (room, state) => {
    const owner = "user_billing_owner";
    const guest = "user_billing_guest";
    expect(await room.init("org_billing_test", owner, {
      role: "org:admin", name: "Test Owner", email: "owner@example.test",
    }, "project", "room-billing-asks")).toBe(true);
    const inner = room as unknown as { sql: Pick<SqlStorage, "exec">; forward(frame: Frame): void };
    // A full day's backlog: the guest's asks at the cap, behind a host that has said a lot.
    for (let i = 0; i < BACKLOG_MAX - HELD_MAX; i++) inner.forward({ v: 1, from: owner, type: "event", body: `event ${i}` });
    for (let i = 0; i < HELD_MAX; i++) inner.forward({ v: 1, from: guest, type: "send", body: keyAsk.body });

    let attachment: unknown = { deadline: 0, member: guest, role: "guest", admitted: true, access: "collaborator" };
    const sent: string[] = [];
    const ws = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => structuredClone(attachment),
      serializeAttachment: (value: unknown) => { attachment = structuredClone(value); },
      send: (text: string) => { sent.push(text); },
    } as unknown as WebSocket;

    const { sql } = state.storage;
    const ask = async () => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      inner.sql = {
        exec<T extends Record<string, SqlStorageValue>>(query: string, ...params: unknown[]) {
          const cursor = sql.exec<T>(query, ...params);
          cursors.push(cursor);
          return cursor;
        },
      };
      try {
        await room.webSocketMessage(ws, JSON.stringify({ type: "send", body: keyAsk.body }));
      } finally {
        inner.sql = sql;
      }
      return cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0);
    };
    const refused = () => expect(sent.splice(0).map((text) => JSON.parse(text))).toEqual([{ v: 1, type: "error", error: "held_full" }]);

    // The first refusal counts the backlog; the ones after it don't.
    expect(await ask()).toBeGreaterThanOrEqual(BACKLOG_MAX);
    refused();
    for (let i = 0; i < 3; i++) {
      expect(await ask(), `refusal ${i + 2} billed reads`).toBeLessThan(20);
      refused();
    }
    expect(sql.exec("SELECT count(*) AS n FROM frames").one().n).toBe(BACKLOG_MAX);

    // The host's frames push out the host's own, never the guest's asks, so the guest is still refused.
    for (let i = 0; i <= BACKLOG_MAX - HELD_MAX; i++) inner.forward({ v: 1, from: owner, type: "event", body: `more ${i}` });
    expect(sql.exec("SELECT count(*) AS n FROM frames WHERE json_extract(frame, '$.from') = ?", guest).one().n).toBe(HELD_MAX);
    await ask();
    refused();
    // Once the guest's oldest ask leaves the day's backlog, the same socket's next ask goes through.
    sql.exec("UPDATE frames SET ts = ? WHERE seq = (SELECT min(seq) FROM frames WHERE json_extract(frame, '$.from') = ?)", Date.now() - BACKLOG_MS - 1000, guest);
    await ask();
    expect(sent).toEqual([]);
    expect(sql.exec("SELECT json_extract(frame, '$.from') AS from_, json_extract(frame, '$.body') AS body FROM frames ORDER BY seq DESC LIMIT 1").one())
      .toEqual({ from_: guest, body: keyAsk.body });
  });
});
