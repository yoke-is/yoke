import { describe, expect, it, vi } from "vitest";
import fixtures from "../test-fixtures/calls.json";
import type { Call, CallAsk, CallFrame, CallKey, CallPass, CallRefusal } from "./callFormats";
import { CallSeat, macCallLink, type Heard } from "./callKeys";

const BYTES = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA";
const OTHER = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8";
const pass = (gen: number, from: "keeper" | "relay" = "keeper"): CallPass => ({
  v: 1, id: "c_1", gen, server: "wss://calls.test", pass: "a.b.c", expires_at: 9, p: `p_${gen}`, can: "speak",
  key: from === "relay" ? { from, bytes: BYTES } : { from },
});
const frame = (gen: number, more: Partial<Call> = {}): CallFrame => ({
  type: "call", v: 1,
  call: {
    id: "c_1", gen, state: "live", started_by: "ann", started_at: 1, keeper: "ann",
    people: [{ member: "ann", p: "p_a", can: "speak", seat: "s_ann", key: true }, { member: "bo", p: "p_b", can: "speak", seat: "s_bo", key: false }], ...more,
  },
});
const key = (more: Partial<CallKey> = {}): CallKey => ({ kind: "callkey", from: "ann", to: "bo", id: "c_1", gen: 1, bytes: BYTES, ...more });

/** Bo's app, on a clock the test moves, with the relay's answers the test gives. */
function bo() {
  const clock = { at: 1000 };
  const asks: CallAsk[] = [];
  const answers: ((a: CallPass | CallRefusal | null) => void)[] = [];
  const given: unknown[] = [];
  const seat = new CallSeat({
    ask: (ask) => { asks.push(ask); return ask.op === "join" || ask.op === "start" ? new Promise((r) => answers.push(r)) : Promise.resolve(null); },
    give: async (k) => void given.push(k),
  }, undefined, () => clock.at);
  expect(seat.seat).toMatch(/^s_[A-Za-z0-9_-]{22}$/);
  Object.assign(seat, { seat: "s_bo" });
  const hear = (more: Partial<Heard>) => seat.hear({ me: "bo", frame: null, key: null, at: clock.at, ...more });
  const answer = async (a: CallPass | CallRefusal | null) => { answers.shift()!(a); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
  const joined = async () => {
    hear({ frame: frame(1, { people: [frame(1).call!.people[0]] }) });
    seat.join();
    await answer(pass(1));
    hear({ frame: frame(1) });
  };
  return { clock, seat, asks, answers, given, hear, answer, joined };
}

describe("a person's place in a call", () => {
  it.each([
    ["someone who isn't the keeper", { from: "cy" }],
    ["another call", { id: "c_2" }],
    ["an older generation", { gen: 0 }],
    ["a later generation", { gen: 2 }],
    ["another person", { to: "cy" }],
  ])("takes no key from or for %s", async (_, wrong) => {
    const b = bo();
    await b.joined();
    b.hear({ frame: frame(1), key: key(wrong) });
    expect([b.seat.use, b.seat.stage]).toEqual([null, "joining"]);
    expect(b.asks.map((a) => a.op)).toEqual(["join"]);
    b.hear({ frame: frame(1), key: key() });
    expect(b.seat.use).toEqual({ pass: pass(1), key: BYTES });
    expect(b.asks.at(-1)).toEqual({ op: "key_held", id: "c_1", gen: 1, seat: "s_bo" });
  });

  it("keeps the first key of a generation, whatever comes after", async () => {
    const b = bo();
    await b.joined();
    b.hear({ frame: frame(1), key: key() });
    b.hear({ frame: frame(1), key: key({ bytes: OTHER }) });
    expect(b.seat.use!.key).toBe(BYTES);
  });

  it("stops sending 15 seconds after the relay was last heard, with nothing else said", async () => {
    const b = bo();
    await b.joined();
    b.hear({ frame: frame(1), key: key() });
    b.clock.at += 14_999;
    expect(b.seat.use).not.toBeNull();
    b.clock.at += 1;
    expect([b.seat.use, b.seat.stage]).toEqual([null, "joining"]);
  });

  it("sends nothing from the moment the call changes, whatever it still holds", async () => {
    const b = bo();
    await b.joined();
    b.hear({ frame: frame(1), key: key() });
    b.hear({ frame: frame(2, { state: "changing", keeper: null, people: [] }), key: key() });
    expect(b.seat.use).toBeNull();
    b.clock.at += 1000;
    for (const _ of [1, 2]) {
      b.hear({ frame: frame(2, { people: [frame(2).call!.people[0]] }), key: key() });
      b.clock.at += 500;
    }
    await b.answer(pass(2));
    b.hear({ frame: frame(2), key: key() });
    expect([b.seat.use, b.seat.stage]).toEqual([null, "joining"]);
    b.hear({ frame: frame(2), key: key({ gen: 2, bytes: OTHER }) });
    expect(b.seat.use).toEqual({ pass: pass(2), key: OTHER });
    // Changing is enough on its own, whoever the frame still lists.
    b.hear({ frame: frame(2, { state: "changing" }) });
    expect(b.seat.use).toBeNull();
  });

  it("makes no second key when the relay says someone has one and this app, the keeper, doesn't", async () => {
    const b = bo();
    await b.joined();
    b.hear({ frame: frame(1, { keeper: "bo" }) });
    expect([b.seat.use, b.given]).toEqual([null, []]);
    b.clock.at += 3000;
    b.hear({ frame: frame(1, { keeper: "bo" }) });
    expect(b.asks.map((a) => a.op)).toEqual(["join", "join"]);
  });

  /** The call as the relay tells it once this person has joined it from `seat`. */
  const from = (seat: string, key: boolean) =>
    frame(1, { people: [frame(1).call!.people[0], { ...frame(1).call!.people[1], seat, key }] });

  it.each([["with the key", true], ["without it", false]])("is given up, %s, once their other Mac has joined", async (_, had) => {
    const b = bo();
    await b.joined();
    if (had) b.hear({ frame: frame(1), key: key() });
    // Away until long after the other Mac had the key and said so.
    b.clock.at += 20_000;
    b.hear({ frame: from("s_other", true) });
    expect([b.seat.over, b.seat.use, b.seat.stage]).toEqual(["elsewhere", null, "join"]);
    b.hear({ frame: from("s_other", true) });
    expect(b.asks.filter((a) => a.op === "join").length).toBe(1);
  });

  it("is waited for by the Mac they press Join on while the other is still in the call", async () => {
    const b = bo();
    b.hear({ frame: from("s_other", true) });
    b.seat.join();
    await b.answer({ error: "changing", retry_ms: 1000 });
    // It hasn't told of that yet.
    b.clock.at += 1000;
    b.hear({ frame: from("s_other", true) });
    expect([b.seat.over, b.seat.stage]).toEqual([null, "joining"]);
    const press = { op: "join", id: "c_1", seat: "s_bo" };
    // The relay has noted who it's from, so it isn't pressed again.
    expect(b.asks).toEqual([press, { ...press, again: true }]);
    await b.answer({ error: "elsewhere" });
    expect(b.seat.over).toBe("elsewhere");
  });

  it("is asked for once while the call is being replaced, and again when it is live, however long that takes", async () => {
    const b = bo();
    const changing = frame(2, { state: "changing", keeper: null, people: [] });
    b.hear({ frame: changing });
    b.seat.join();
    await b.answer({ error: "changing", retry_ms: 1000 });
    for (let i = 0; i < 40; i++) { b.clock.at += 1000; b.hear({ frame: changing }); }
    const press = { op: "join", id: "c_1", seat: "s_bo" };
    expect([b.asks, b.seat.stage]).toEqual([[press], "joining"]);
    b.hear({ frame: frame(2, { people: [frame(2).call!.people[0]] }) });
    expect(b.asks).toEqual([press, { ...press, again: true }]);
  });

  it("is given up when the relay hasn't answered in 15 seconds, as nobody knows what came after the press", async () => {
    const b = bo();
    const wait = (ms: number) => { b.clock.at += ms; b.hear({ frame: from("s_other", true) }); };
    b.hear({ frame: from("s_other", true) });
    b.seat.join();
    for (const _ of [1, 2, 3, 4]) { await b.answer(null); wait(3000); }
    expect(b.asks).toEqual(Array(5).fill({ op: "join", id: "c_1", seat: "s_bo" }));
    await b.answer(null);
    wait(3000);
    expect([b.seat.over, b.seat.stage, b.asks.length]).toEqual(["server_unreachable", "join", 5]);
    b.seat.join();
    expect(b.asks.length).toBe(6);
    // The same with no word from the relay at all, once there is no answer to wait for.
    const c = bo();
    c.hear({ frame: from("s_other", true) });
    const { at } = c.clock;
    c.seat.join();
    c.clock.at += 20_000;
    c.hear({ frame: from("s_other", true), at });
    expect(c.seat.stage).toBe("joining");
    await c.answer(null);
    c.hear({ frame: from("s_other", true), at });
    expect([c.seat.over, c.asks.length]).toEqual(["server_unreachable", 1]);
  });

  it("isn't given up over what the relay said before this Mac joined", async () => {
    const b = bo();
    // The other Mac has the key, and this one was sent it too.
    b.hear({ frame: from("s_other", true), key: key() });
    b.seat.join();
    await b.answer(pass(1));
    b.hear({ frame: from("s_other", true), key: key() });
    expect(b.seat.use).toBeNull();
    b.hear({ frame: from("s_bo", false), key: key() });
    expect([b.seat.over, b.seat.use?.key]).toEqual([null, BYTES]);
    expect(b.asks.at(-1)).toEqual({ op: "key_held", id: "c_1", gen: 1, seat: "s_bo" });
  });

  it("doesn't join again by itself while the relay can't be heard, as they may have joined elsewhere", async () => {
    const before = frame(1, { people: [frame(1).call!.people[0]] });
    // Cut off before the relay said this Mac is in, and then, on another, before the key came.
    for (const last of [before, from("s_bo", true)]) {
      const b = bo();
      b.hear({ frame: before });
      b.seat.join();
      await b.answer(pass(1));
      const { at } = b.clock;
      b.hear({ frame: last });
      for (b.clock.at += 500; b.clock.at < at + 14_000; b.clock.at += 500) b.hear({ frame: last, at });
      expect(b.asks.map((a) => a.op)).toEqual(["join"]);
      b.hear({ frame: from("s_other", true) });
      expect([b.seat.over, b.asks.length]).toEqual(["elsewhere", 1]);
    }
    // Heard since, and still not listed: the relay did let them go.
    const c = bo();
    c.hear({ frame: before });
    c.seat.join();
    await c.answer(pass(1));
    c.clock.at += 3000;
    c.hear({ frame: before });
    c.hear({ frame: before });
    expect(c.asks).toEqual([{ op: "join", id: "c_1", seat: "s_bo" }, { op: "join", id: "c_1", seat: "s_bo", again: true }]);
    await c.answer({ error: "elsewhere" });
    expect([c.seat.over, c.seat.stage]).toEqual(["elsewhere", "join"]);
    // Pressed there, it is a move back.
    c.seat.join();
    expect(c.asks.at(-1)).toEqual({ op: "join", id: "c_1", seat: "s_bo" });
  });

  it("comes in again when the relay thinks this app has the key and it never came", async () => {
    const b = bo();
    await b.joined();
    const people = frame(1).call!.people.map((p) => ({ ...p, key: true }));
    b.hear({ frame: frame(1, { people }) });
    b.clock.at += 10_500;
    b.hear({ frame: frame(1, { people }) });
    b.hear({ frame: frame(1, { people }) });
    expect(b.asks.map((a) => a.op)).toEqual(["join", "join"]);
  });

  it("says the key hasn't come after ten seconds, and again until it does", async () => {
    const b = bo();
    await b.joined();
    b.clock.at += 10_000;
    b.hear({ frame: frame(1) });
    expect([b.seat.keyMissing, b.asks.length]).toEqual([false, 1]);
    b.clock.at += 500;
    b.hear({ frame: frame(1) });
    expect([b.seat.keyMissing, b.asks.at(-1)]).toEqual([true, { op: "key_missing", id: "c_1", gen: 1, seat: "s_bo" }]);
    b.clock.at += 3000;
    b.hear({ frame: frame(1) });
    expect(b.asks.map((a) => a.op)).toEqual(["join", "key_missing", "key_missing"]);
    b.hear({ frame: frame(1), key: key() });
    expect(b.seat.keyMissing).toBe(false);
  });

  it("isn't taken by an answer that comes after they hung up, and the relay is told", async () => {
    const b = bo();
    b.hear({ frame: frame(1, { people: [] }) });
    b.seat.join();
    b.seat.leave();
    await b.answer(pass(1));
    expect(b.asks.map((a) => a.op)).toEqual(["join", "leave", "leave"]);
    b.hear({ frame: frame(1), key: key() });
    expect([b.seat.use, b.seat.stage]).toEqual([null, "join"]);
    // The same for a start.
    const c = bo();
    c.hear({ frame: { type: "call", v: 1, call: null } });
    const started = c.seat.start();
    expect(c.seat.stage).toBe("joining");
    c.seat.leave();
    await c.answer(pass(1));
    expect(await started).toBeNull();
    expect(c.asks.at(-1)).toEqual({ op: "leave", id: "c_1", seat: "s_bo" });
  });

  it("ends with the call, says why, and starts no other", async () => {
    const b = bo();
    await b.joined();
    b.hear({ frame: { type: "call", v: 1, call: null, ended: { id: "c_1", why: "no_key" } } });
    expect([b.seat.over, b.seat.stage]).toEqual(["no_key", "none"]);
    // Ended while the relay was away: joining again says so.
    const c = bo();
    await c.joined();
    c.clock.at += 20_000;
    c.hear({ frame: { type: "call", v: 1, call: null } });
    c.hear({ frame: { type: "call", v: 1, call: null } });
    await c.answer({ error: "call_ended" });
    expect([c.seat.over, c.seat.stage]).toEqual(["call_ended", "none"]);
    expect(c.asks.map((a) => a.op)).toEqual(["join", "join"]);
  });

  it("has the key at once where the relay makes it, and hands none out", async () => {
    const b = bo();
    b.hear({ frame: { type: "call", v: 1, call: null } });
    const started = b.seat.start();
    await b.answer(pass(1, "relay"));
    expect(await started).toBeNull();
    expect(b.seat.use).toBeNull();
    const people = frame(1).call!.people.map((p) => ({ ...p, key: true }));
    b.hear({ frame: frame(1, { keeper: null, people }) });
    expect(b.seat.use).toEqual({ pass: pass(1, "relay"), key: BYTES });
    expect([b.asks.map((a) => a.op), b.given]).toEqual([["start"], []]);
  });

  it("forgets everything at once on Stop, and tells the relay nothing", async () => {
    const b = bo();
    await b.joined();
    b.hear({ frame: frame(1), key: key() });
    const said = b.asks.length;
    b.seat.drop();
    b.hear({ frame: frame(1), key: key() });
    expect([b.seat.use, b.seat.stage, b.asks.length]).toEqual([null, "join", said]);
  });
});

describe("the Mac app's side", () => {
  it("reads what the app has heard, counting time from before it asked", async () => {
    const { type: _t, v: _v, ...news } = fixtures.on;
    const { kind: _k, ...sent } = fixtures.key;
    const seen = { me: "user_9c", heard_ms: 400, news, key: sent };
    const call = vi.fn(async () => seen);
    const link = macCallLink(call as never, "P");
    expect(await link.heard(1000)).toEqual({ me: "user_9c", at: 600, frame: fixtures.on, key: fixtures.key });
    expect(call).toHaveBeenCalledWith("call_seen", { id: "P" });
    call.mockResolvedValue({ me: null, heard_ms: null, news: null, key: null } as never);
    expect(await link.heard(1000)).toEqual({ me: null, at: -Infinity, frame: null, key: null });
  });

  it("takes a pass, a refusal or nothing for an answer, and anything else for none", async () => {
    const call = vi.fn();
    const link = macCallLink(call, "P");
    for (const [said, is] of [[fixtures.pass_from_keeper, fixtures.pass_from_keeper], [{ error: "changing", retry_ms: 5 }, { error: "changing", retry_ms: 5 }], [null, null]] as const) {
      call.mockResolvedValueOnce(said);
      expect(await link.ask({ op: "join", id: "c_1", seat: "s_1" })).toEqual(is);
    }
    call.mockResolvedValueOnce({ v: 2 });
    await expect(link.ask({ op: "start", seat: "s_1" })).rejects.toThrow();
    expect(call).toHaveBeenLastCalledWith("call_ask", { id: "P", ask: { op: "start", seat: "s_1" } });
    await link.give({ to: "bo", id: "c_1", gen: 2, bytes: BYTES });
    expect(call).toHaveBeenLastCalledWith("call_give", { id: "P", to: "bo", call: "c_1", gen: 2, bytes: BYTES });
  });
});
