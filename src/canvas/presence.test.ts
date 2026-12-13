import { describe, expect, it } from "vitest";
import { GONE_MS, Presence, REPEAT_MS, SEND_MS, type Clock, type Cursor, type Peer } from "./presence";

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 0;
  let timers: { at: number; f: () => void; id: number }[] = [];
  let next = 1;
  const clock: Clock = {
    now: () => now,
    setTimeout: (f, ms) => {
      const id = next++;
      timers.push({ at: now + ms, f, id });
      return id;
    },
    clearTimeout: (id) => void (timers = timers.filter((t) => t.id !== id)),
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.f();
    }
    now = until;
  };
  return { clock, advance };
}

function setup() {
  const { clock, advance } = fakeClock();
  const sent: Cursor[] = [];
  const p = new Presence(async (c) => void sent.push(c), clock);
  return { p, sent, advance };
}

describe("canvas presence", () => {
  it("sends at most ten cursors a second, always ending on the newest", () => {
    const { p, sent, advance } = setup();
    p.move("t-1/c1", 1, 1, []);
    advance(0);
    expect(sent).toEqual([{ doc: "t-1/c1", x: 1, y: 1, sel: [] }]);
    // A burst of moves within one slot: only the last goes, when the slot opens.
    for (let x = 2; x <= 30; x++) {
      p.move("t-1/c1", x, 1, []);
      advance(3);
    }
    expect(sent.length).toBeLessThanOrEqual(2);
    advance(SEND_MS);
    expect(sent.at(-1)).toEqual({ doc: "t-1/c1", x: 30, y: 1, sel: [] });
    const times = sent.length;
    // Over a second of constant movement: no more than ten.
    for (let i = 0; i < 100; i++) {
      p.move("t-1/c1", 100 + i, 1, []);
      advance(10);
    }
    expect(sent.length - times).toBeLessThanOrEqual(11);
  });

  it("repeats a still cursor so it doesn't fade, and stops once it left the canvas", () => {
    const { p, sent, advance } = setup();
    p.move("t-1/c1", 5, 5, ["b", "a"]);
    advance(0);
    expect(sent[0].sel).toEqual(["a", "b"]);
    advance(REPEAT_MS - 1);
    expect(sent).toHaveLength(1);
    advance(1);
    expect(sent).toHaveLength(2);
    // The same selection in another order is no change.
    p.move("t-1/c1", 5, 5, ["a", "b"]);
    advance(SEND_MS);
    expect(sent).toHaveLength(2);
    p.leave("t-1/c2");
    advance(SEND_MS);
    expect(sent).toHaveLength(2);
    p.leave("t-1/c1");
    advance(SEND_MS);
    expect(sent.at(-1)).toEqual({ doc: null, x: 0, y: 0, sel: [] });
    const n = sent.length;
    advance(REPEAT_MS * 3);
    expect(sent).toHaveLength(n);
  });

  it("shows each other person on the canvas they're on until they leave or go quiet", () => {
    const { p, advance } = setup();
    const heard: Peer[][] = [];
    const stop = p.onPeers("t-1/c1", (peers) => heard.push(peers));
    p.receive([
      { from: "m1", name: "Sam", cursor: { doc: "t-1/c1", x: 3, y: 4, sel: ["e1"] } },
      { from: "m2", name: "Ana", cursor: { doc: "t-1/c2", x: 0, y: 0, sel: [] } },
    ]);
    expect(heard.at(-1)).toEqual([{ id: "m1", name: "Sam", x: 3, y: 4, sel: ["e1"] }]);
    expect(p.peers("t-1/c2").map((x) => x.name)).toEqual(["Ana"]);
    // Sam moves to the other canvas: gone from this one.
    p.receive([{ from: "m1", name: "Sam", cursor: { doc: "t-1/c2", x: 1, y: 1, sel: [] } }]);
    expect(heard.at(-1)).toEqual([]);
    p.receive([{ from: "m1", name: "Sam", cursor: { doc: "t-1/c1", x: 9, y: 9, sel: [] } }]);
    expect(heard.at(-1)!.map((x) => x.x)).toEqual([9]);
    // Off every canvas: at once.
    p.receive([{ from: "m1", name: "Sam", cursor: { doc: null, x: 0, y: 0, sel: [] } }]);
    expect(heard.at(-1)).toEqual([]);
    p.receive([{ from: "m1", name: "Sam", cursor: { doc: "t-1/c1", x: 9, y: 9, sel: [] } }]);
    expect(heard.at(-1)).toHaveLength(1);
    // Not heard from: taken down.
    advance(GONE_MS + GONE_MS / 4);
    expect(heard.at(-1)).toEqual([]);
    expect(p.peers("t-1/c2")).toEqual([]);
    stop();
    const before = heard.length;
    p.receive([{ from: "m1", name: "Sam", cursor: { doc: "t-1/c1", x: 1, y: 1, sel: [] } }]);
    expect(heard).toHaveLength(before);
  });

  it("stops sending once its room closes", () => {
    const { p, sent, advance } = setup();
    p.move("t-1/c1", 1, 1, []);
    advance(0);
    p.dispose();
    advance(REPEAT_MS * 2);
    expect(sent).toHaveLength(1);
  });
});
