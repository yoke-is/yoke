import { expect, it } from "vitest";
import calls from "../../test-fixtures/calls.json";
import { readCallAsk, readCallRefusal, REFUSED, type Can } from "../../src/callFormats";
import { due, frame, NO_CALL, step, type Call, type CallEvent, type Next, type State } from "../src/callState";

/** A project's call, driven the way the relay does, with ids r_1, p_2… in the order they are made. */
class Project {
  state: State = NO_CALL;
  at = 1_000_000;
  private made = 0;
  constructor(private key_from: Call["key_from"]) {}
  get call(): Call { return this.state.call!; }
  get gen(): number { return this.call.gen; }
  get here(): string[] { return this.call.people.map((x) => x.member); }
  do(event: CallEvent): Next {
    const before = JSON.stringify(this.state);
    const next = step(this.state, event, this.at, (prefix) => `${prefix}${++this.made}`);
    expect(JSON.stringify(this.state)).toBe(before);
    // Saved and read back between any two events, as a relay that restarts does.
    this.state = JSON.parse(JSON.stringify(next.state)) as State;
    return next;
  }
  start(member: string) { return this.do({ is: "start", member, can: "speak", key_from: this.key_from }); }
  /** An app of `member`'s asks, by itself or because they pressed Join there. */
  from(member: string, seat: string, again?: true) { return this.do({ is: "join", member, can: "speak", id: this.call.id, seat, ...(again && { again }) }); }
  join(member: string, can: Can = "speak", id = this.call.id) { return this.do({ is: "join", member, can, id }); }
  leave(member: string) { return this.do({ is: "leave", member, id: this.call.id }); }
  held(member: string, gen = this.gen) { return this.do({ is: "key_held", member, id: this.call.id, gen }); }
  missing(member: string, gen = this.gen) { return this.do({ is: "key_missing", member, id: this.call.id, gen }); }
  role(member: string, can: Can | null) { return this.do({ is: "role", member, can }); }
  get closing(): string[] { return this.state.closing.map((x) => x.room); }
  /** The call server confirms every deletion asked for so far. */
  closed() { for (const { id } of this.state.closing) this.do({ is: "closed", id }); }
  /** The call server does what the state asks. */
  serve() {
    this.closed();
    return this.do({ is: "made", room: this.call.room });
  }
  later(ms: number) { this.at += ms; return this.do({ is: "tick" }); }
}
const project = (key_from: Call["key_from"] = "keeper") => new Project(key_from);

/** A live call with `ada`, who started it, then `bo`, both holding the key. */
function talking(key_from: Call["key_from"] = "keeper") {
  const p = project(key_from);
  p.start("ada");
  p.serve();
  for (const member of ["ada", "bo"]) { p.join(member); p.held(member); }
  return p;
}

it("two starts at once give one call", () => {
  const p = project();
  p.start("ada");
  const { id } = p.call;
  expect(p.start("bo").refused).toBeUndefined();
  p.serve();
  p.start("cy");
  expect(p.call).toMatchObject({ id, gen: 1, state: "live", started_by: "ada" });
  p.join("ada");
  p.join("bo");
  expect(p.here).toEqual(["ada", "bo"]);
});

it("a Viewer can't start a call, and can watch one", () => {
  const p = project();
  expect(p.do({ is: "start", member: "vi", can: "watch", key_from: "keeper" }).refused).toEqual({ error: "viewer" });
  expect(p.state).toEqual(NO_CALL);
  p.start("ada");
  p.serve();
  p.join("vi", "watch");
  // Someone who only watches makes no key: the first who can speak does.
  expect(p.call.keeper).toBeNull();
  p.join("ada");
  expect(p.call.keeper).toBe("ada");
});

it("nobody gets in until the call server has made the room", () => {
  const p = project();
  p.start("ada");
  expect(p.join("ada").refused).toEqual({ error: "changing", retry_ms: 1000 });
  p.serve();
  expect(p.join("ada").refused).toBeUndefined();
});

it("removing someone in the call replaces it, and it is live only once the old room is gone", () => {
  const p = talking();
  const old = p.call;
  p.role("bo", null);
  expect(p.call).toMatchObject({ id: old.id, gen: 2, state: "changing", keeper: null, people: [], passes: {} });
  expect(p.call.room).not.toBe(old.room);
  expect(p.closing).toEqual([old.room]);
  expect(p.join("ada").refused).toMatchObject({ error: "changing" });
  p.do({ is: "made", room: p.call.room });
  expect(p.call.state).toBe("changing");
  p.closed();
  expect(p.call.state).toBe("live");
  p.join("ada");
  // A new name for the call server, and a new key to make.
  expect(p.call.passes.ada.p).not.toBe(old.passes.ada.p);
  expect(p.call).toMatchObject({ keeper: "ada", people: [{ member: "ada", key: false }] });
});

it("removing someone who hung up replaces the call too: their pass still opens it", () => {
  const p = talking();
  p.leave("bo");
  expect(p.gen).toBe(1);
  p.role("bo", null);
  expect(p.gen).toBe(2);
});

it("removing someone who was never in the call changes nothing", () => {
  const p = talking();
  const before = p.state;
  p.role("cy", null);
  expect(p.state).toEqual(before);
});

it("making a speaker a Viewer replaces the call; they come back to watch", () => {
  const p = talking();
  p.role("bo", "watch");
  expect(p.gen).toBe(2);
  p.serve();
  p.join("ada");
  p.join("bo", "watch");
  expect(p.call.passes.bo.can).toBe("watch");
  p.role("bo", "watch");
  expect(p.gen).toBe(2);
});

it("a speaker who asks to come back as a Viewer before the relay says their role changed replaces the call", () => {
  for (const key_from of ["relay", "keeper"] as const) {
    const p = talking(key_from);
    p.leave("bo");
    expect(p.join("bo", "watch").refused).toEqual({ error: "changing", retry_ms: 1000 });
    expect(p.gen).toBe(2);
    p.role("bo", "watch");
    expect(p.gen).toBe(2);
  }
});

it("letting a Viewer speak needs only a new pass", () => {
  const p = talking();
  p.join("vi", "watch");
  const { room } = p.call;
  p.role("vi", "speak");
  expect(p.join("vi").refused).toBeUndefined();
  expect(p.call).toMatchObject({ gen: 1, room, keeper: "ada" });
  expect(frame(p.state).call!.people.find((x) => x.member === "vi")!.can).toBe("speak");
  // Someone let speak and then not again holds a pass to speak.
  p.role("vi", "watch");
  expect(p.gen).toBe(2);
});

it("a second removal while the call is changing doesn't replace it again or give it longer", () => {
  const p = talking();
  p.join("cy");
  p.role("bo", null);
  const before = p.state;
  p.at += 5000;
  p.role("cy", null);
  expect(p.state).toEqual(before);
  expect(due(p.state)).toBe(1_060_000);
});

it("when the keeper leaves, whoever has been there longest with the key and may speak takes over", () => {
  const p = project();
  p.start("ada");
  p.serve();
  for (const member of ["ada", "vi", "bo", "cy"]) p.join(member, member === "vi" ? "watch" : "speak");
  for (const member of ["ada", "vi", "cy"]) p.held(member);
  p.leave("ada");
  expect(p.call).toMatchObject({ gen: 1, keeper: "cy" });
  expect(p.here).toEqual(["vi", "bo", "cy"]);
});

it("when the keeper leaves and nobody else has the key, the call is replaced", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("ada");
  p.join("bo");
  p.held("ada");
  p.leave("ada");
  expect(p.call).toMatchObject({ gen: 2, state: "changing" });
  p.serve();
  p.join("bo");
  expect(p.call).toMatchObject({ keeper: "bo", key_misses: 0 });
});

it("a key that doesn't come moves on to another keeper, and the third time in a row ends the call", () => {
  const p = project();
  p.start("ada");
  p.serve();
  const keepers = [];
  for (const gen of [1, 2]) {
    p.join("ada");
    p.join("bo");
    keepers.push(p.call.keeper);
    const waiting = p.call.keeper === "ada" ? "bo" : "ada";
    p.at += 9_999;
    p.missing(waiting);
    expect(p.gen).toBe(gen);
    p.at += 1;
    p.missing(waiting);
    // The other person waiting says so too, about the generation that is gone.
    p.missing(waiting, gen);
    expect(p.gen).toBe(gen + 1);
    p.serve();
  }
  expect(keepers).toEqual(["ada", "bo"]);
  p.join("ada");
  p.join("bo");
  p.at += 10_000;
  const { id, room } = p.call;
  expect(p.missing("bo").ended).toEqual({ id, why: "no_key" });
  expect(p.state.call).toBeNull();
  expect(p.closing).toEqual([room]);
});

it("what an app says about the key of a generation that is gone counts for nothing", () => {
  const p = talking();
  p.join("cy");
  p.role("cy", null);
  p.serve();
  p.join("ada");
  p.join("bo");
  p.at += 10_000;
  const before = p.state;
  p.held("bo", 1);
  p.missing("bo", 1);
  expect(p.state).toEqual(before);
});

it("the keeper whose key didn't come is asked again only when nobody else could make one", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("ada");
  p.join("bo");
  p.at += 10_000;
  p.missing("bo");
  p.serve();
  p.join("ada");
  p.join("vi", "watch");
  expect(p.call.keeper).toBeNull();
  p.at += 9_999;
  p.missing("vi");
  expect(p.call.keeper).toBeNull();
  p.at += 1;
  p.missing("vi");
  expect(p.call).toMatchObject({ gen: 2, keeper: "ada", key_misses: 1 });
});

it("Viewers with nobody to make a key wait: that is no failure", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("vi", "watch");
  for (let i = 0; i < 5; i++) {
    p.at += 10_000;
    expect(p.missing("vi").ended).toBeUndefined();
  }
  expect(p.call).toMatchObject({ gen: 1, state: "live", key_misses: 0, keeper: null });
});

it("a key that reaches everyone starts the count again", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("ada");
  p.join("bo");
  p.at += 10_000;
  p.missing("bo");
  p.serve();
  p.join("bo");
  p.join("ada");
  expect(p.call).toMatchObject({ keeper: "bo", key_misses: 1 });
  p.held("bo");
  expect(p.call.key_misses).toBe(1);
  p.held("ada");
  expect(p.call).toMatchObject({ key_misses: 0, not_keeper: null });
});

it("one person whose key never comes can't disturb those who have it", () => {
  const p = talking();
  p.join("vi", "watch");
  for (let i = 0; i < 10; i++) {
    p.at += 10_000;
    expect(p.missing("vi").ended).toBeUndefined();
  }
  expect(p.call).toMatchObject({ gen: 1, state: "live", key_misses: 0 });
  // Each time, another of those who have it is asked to send it.
  const keeper = p.call.keeper;
  p.at += 10_000;
  p.missing("vi");
  expect(new Set([keeper, p.call.keeper])).toEqual(new Set(["ada", "bo"]));
});

it("a Viewer whose key never comes can't disturb a call whose one speaker has it", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("ada");
  p.held("ada");
  p.join("vi", "watch");
  // Someone who may speak has just come in, and may yet get the key.
  p.at += 9_000;
  p.join("bo");
  for (let i = 0; i < 5; i++) {
    p.at += 1_000;
    expect(p.missing("vi").ended).toBeUndefined();
    expect(p.call).toMatchObject({ gen: 1, state: "live", keeper: "ada", key_misses: 0 });
  }
});

it("a speaker whose key never comes can't disturb a Viewer who has it", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("ada");
  p.join("vi", "watch");
  p.join("bo");
  p.held("ada");
  p.held("vi");
  for (let i = 0; i < 5; i++) {
    p.at += 10_000;
    expect(p.missing("bo").ended).toBeUndefined();
    expect(p.call).toMatchObject({ gen: 1, state: "live", keeper: "ada", key_misses: 0 });
  }
});

it("when only the keeper has the key, a speaker it doesn't reach makes the next one", () => {
  const p = project();
  p.start("ada");
  p.serve();
  p.join("ada");
  p.join("bo");
  p.held("ada");
  p.at += 10_000;
  p.missing("bo");
  expect(p.call).toMatchObject({ gen: 2, state: "changing", key_misses: 1 });
  p.serve();
  p.join("ada");
  p.join("bo");
  expect(p.call.keeper).toBe("bo");
});

it("someone who joins again may have lost the key, so the relay no longer says they have it", () => {
  const p = talking();
  p.join("bo");
  expect(p.call).toMatchObject({ gen: 1, keeper: "ada", people: [{ member: "ada", key: true }, { member: "bo", key: false }] });
  // The keeper back without it: nobody else has it, so there is no key left to hand out.
  expect(p.join("ada").refused).toMatchObject({ error: "changing" });
  expect(p.gen).toBe(2);
});

it("the relay's own key needs no keeper, and joining again keeps your place", () => {
  const p = project("relay");
  p.start("ada");
  p.serve();
  p.join("ada");
  p.join("bo");
  const before = p.state;
  p.join("ada");
  expect(p.state).toEqual(before);
  expect(p.call).toMatchObject({ keeper: null, people: [{ key: true }, { key: true }] });
  p.leave("ada");
  expect(p.gen).toBe(1);
  p.role("bo", null);
  expect(p.gen).toBe(2);
});

it("a call server that doesn't answer for 60 seconds ends the call, and its rooms are still to be deleted", () => {
  const p = talking();
  const old = p.call.room;
  p.role("bo", null);
  const { id, room } = p.call;
  expect(p.later(59_999).ended).toBeUndefined();
  expect(due(p.state)).toBe(p.at + 1);
  expect(p.later(1).ended).toEqual({ id, why: "server_unreachable" });
  expect(p.state.call).toBeNull();
  expect(p.closing).toEqual([old, room]);
  p.closed();
  expect(p.state).toEqual(NO_CALL);
});

it("a room made after its call ended is deleted", () => {
  const p = project();
  p.start("ada");
  const { id, room } = p.call;
  p.do({ is: "end", member: "ada", owner: false, id });
  p.closed();
  expect(p.state).toEqual(NO_CALL);
  p.do({ is: "made", room });
  expect(p.state.call).toBeNull();
  expect(p.closing).toEqual([room]);
});

it("a deletion confirmed late doesn't clear a room made after it", () => {
  for (const is of ["made", "unmade"] as const) {
    const p = project();
    p.start("ada");
    const { id, room } = p.call;
    p.do({ is: "end", member: "ada", owner: false, id });
    const early = p.state.closing[0].id;
    // The server had nothing to delete, then made the room, and the first answer comes last.
    p.do({ is, room });
    p.do({ is: "closed", id: early });
    expect(p.closing).toEqual([room]);
    p.closed();
    expect(p.state).toEqual(NO_CALL);
  }
});

it("a room the call server may or may not have made is given up for one with a new name", () => {
  const p = project();
  p.start("ada");
  const { room } = p.call;
  p.at += 5000;
  p.do({ is: "unmade", room });
  expect(p.call).toMatchObject({ gen: 1, state: "changing", made: false });
  expect(p.call.room).not.toBe(room);
  expect(p.closing).toEqual([room]);
  // Trying again gives the call no longer to be made.
  expect(due(p.state)).toBe(1_060_000);
  p.do({ is: "made", room });
  expect(p.call.state).toBe("changing");
  p.serve();
  expect(p.call.state).toBe("live");
  const before = p.state;
  p.do({ is: "unmade", room: p.call.room });
  expect(p.state).toEqual(before);
});

it("whatever order the call server works and answers in, no old pass opens a room and none is left", () => {
  // A small repeatable random source, so a failure names its seed.
  const random = (seed: number) => () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let lives = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const next = random(seed);
    const p = project("relay");
    const rooms = new Set<string>();
    const asked = new Set<string>();
    const old = new Set<string>();
    let requests: (() => void)[] = [];
    let answers: CallEvent[] = [];
    const take = <T>(from: T[]): T | undefined => from.splice(Math.floor(next() * from.length), 1)[0];
    /** What the caller asks of the server for the state as it is. */
    const act = () => {
      for (const { id, room } of p.state.closing) {
        requests.push(() => { rooms.delete(room); answers.push({ is: "closed", id }); });
      }
      const call = p.state.call;
      if (call?.state !== "changing" || call.made) return;
      const { room } = call;
      if (asked.has(room)) return;
      asked.add(room);
      requests.push(() => { rooms.add(room); answers.push({ is: "made", room }); });
    };
    const check = () => {
      if (p.state.call?.state !== "live") return;
      lives++;
      expect(rooms.has(p.call.room), `seed ${seed}`).toBe(true);
      expect([...old].filter((x) => rooms.has(x)), `seed ${seed}`).toEqual([]);
    };
    p.start("ada");
    for (let i = 0; i < 60; i++) {
      const roll = next();
      if (roll < 0.3) act();
      else if (roll < 0.6) take(requests)?.();
      else if (roll < 0.85) { const answer = take(answers); if (answer) p.do(answer); }
      else if (roll < 0.92 && p.state.call?.state === "changing" && asked.has(p.call.room)) p.do({ is: "unmade", room: p.call.room });
      else if (p.state.call?.state === "live") {
        p.join("bo");
        old.add(p.call.room);
        p.role("bo", null);
      }
      check();
    }
    p.do({ is: "end", member: "ada", owner: false, id: p.call.id });
    while (requests.length || answers.length || p.state.closing.length) {
      if (!requests.length && !answers.length) act();
      take(requests)?.();
      const answer = take(answers);
      if (answer) p.do(answer);
    }
    expect([...rooms], `seed ${seed}`).toEqual([]);
  }
  expect(lives).toBeGreaterThan(500);
});

it("a call ends a minute after the last person leaves, unless someone comes back", () => {
  const p = talking("relay");
  p.leave("ada");
  expect(due(p.state)).toBeNull();
  p.leave("bo");
  p.later(59_999);
  p.join("bo");
  expect(p.later(60_000).ended).toBeUndefined();
  p.leave("bo");
  const { id } = p.call;
  expect(p.later(60_000).ended).toEqual({ id, why: "empty" });
});

it("a call nobody comes back to after it is replaced ends too", () => {
  const p = talking();
  p.role("bo", null);
  p.serve();
  expect(p.later(60_000).ended?.why).toBe("empty");
});

it("joining a call that ended says so, and doesn't start one", () => {
  const p = talking();
  const { id } = p.call;
  expect(p.do({ is: "end", member: "bo", owner: false, id }).refused).toEqual({ error: "not_yours" });
  expect(p.do({ is: "end", member: "bo", owner: true, id }).ended).toEqual({ id, why: "ended" });
  expect(p.join("ada", "speak", id).refused).toEqual({ error: "call_ended" });
  expect(p.state.call).toBeNull();
  p.start("bo");
  p.serve();
  expect(p.join("ada", "speak", id).refused).toEqual({ error: "call_ended" });
});

it("lets an app come back in by itself only while it is the one its person joined from last", () => {
  const p = project("keeper");
  p.start("ada");
  p.serve();
  p.from("ada", "s_ada");
  p.held("ada");
  p.from("bo", "s_old");
  const seat = () => frame(p.state).call!.people.find((x) => x.member === "bo")?.seat;
  expect(p.from("bo", "s_old", true).refused).toBeUndefined();
  expect(seat()).toBe("s_old");
  p.from("bo", "s_new");
  expect(seat()).toBe("s_new");
  const before = p.state;
  expect(p.from("bo", "s_old", true).refused).toEqual({ error: "elsewhere" });
  const from = { member: "bo", id: p.call.id, seat: "s_old" };
  p.do({ is: "leave", ...from });
  p.do({ is: "key_held", ...from, gen: 1 });
  p.later(20_000);
  p.do({ is: "key_missing", ...from, gen: 1 });
  expect(p.state).toEqual(before);
  // They hang up there, and then the call is replaced: the old one still can't bring them back.
  p.do({ is: "leave", ...from, seat: "s_new" });
  expect(p.here).toEqual(["ada"]);
  expect(p.from("bo", "s_old", true).refused).toEqual({ error: "elsewhere" });
  p.leave("ada");
  expect(p.gen).toBe(2);
  expect(p.from("bo", "s_old", true).refused).toEqual({ error: "elsewhere" });
  p.serve();
  expect(p.from("bo", "s_old", true).refused).toEqual({ error: "elsewhere" });
  expect(p.from("bo", "s_new", true).refused).toBeUndefined();
  // Pressing Join there is another matter.
  expect(p.from("bo", "s_old").refused).toMatchObject({ error: "changing" });
  p.serve();
  expect(p.from("bo", "s_new", true).refused).toEqual({ error: "elsewhere" });
  expect(p.from("bo", "s_old", true).refused).toBeUndefined();
});

it("remembers the app someone joins from even when it has to wait for the next generation", () => {
  const p = project("keeper");
  p.start("ada");
  p.serve();
  p.from("ada", "s_old");
  p.held("ada");
  // Only she has the key, so her second app's coming in replaces the call.
  expect(p.from("ada", "s_new").refused).toMatchObject({ error: "changing" });
  p.serve();
  expect(p.from("ada", "s_old", true).refused).toEqual({ error: "elsewhere" });
  expect(p.from("ada", "s_new").refused).toBeUndefined();
  expect(p.gen).toBe(2);
  // And when it was being replaced already.
  p.leave("ada");
  expect(p.from("ada", "s_third").refused).toMatchObject({ error: "changing" });
  // Asking again until then is no change: the relay would save it, and ask the call server again.
  const waiting = step(p.state, { is: "join", member: "ada", can: "speak", id: p.call.id, seat: "s_third", again: true }, p.at, String);
  expect(waiting.refused).toMatchObject({ error: "changing" });
  expect(waiting.state).toBe(p.state);
  expect(p.from("ada", "s_new", true).refused).toEqual({ error: "elsewhere" });
});

it("tells everyone the state in the shared format", () => {
  const { call } = calls.on;
  const at = { since: 1, keeper_since: 1, not_keeper: null, key_misses: 0, changing_since: null, empty_since: null, key_from: "keeper" as const };
  const { people, ...rest } = call;
  const state: State = {
    closing: [],
    call: {
      ...at, ...rest, state: "live", room: "r_secret", made: true,
      people: people.map(({ member, key }) => ({ member, key, since: 1 })),
      seats: Object.fromEntries(people.map(({ member, seat }) => [member, seat])),
      passes: Object.fromEntries(people.map(({ member, p, can }) => [member, { p, can: can as Can }])),
    },
  };
  expect(frame(state)).toEqual(calls.on);
  expect(frame({ closing: [], call: { ...state.call!, gen: 4, state: "changing", keeper: null, people: [], passes: {} } })).toEqual(calls.changing);
  expect(frame(NO_CALL)).toEqual(calls.off);
  expect(frame(NO_CALL, { id: "c_7Qm2", why: "empty" })).toEqual(calls.ended);
});

it("reads each ask and knows each refusal in the shared format", () => {
  expect(calls.asks.map(readCallAsk)).toEqual(calls.asks);
  for (const { status, body } of calls.refusals) {
    const refusal = readCallRefusal(body);
    expect(refusal).toEqual(body);
    expect(REFUSED[refusal!.error]).toBe(status);
  }
});

it("a room the call server lost is replaced, and the people in it come back to a new one", () => {
  const p = talking();
  const { room, id, gen } = p.call;
  p.do({ is: "gone", room: "r_other" });
  expect(p.call).toMatchObject({ room, state: "live" });
  p.do({ is: "gone", room });
  expect(p.call).toMatchObject({ id, gen: gen + 1, state: "changing", people: [] });
  expect(p.call.room).not.toBe(room);
  // One already being replaced isn't replaced again.
  p.do({ is: "gone", room: p.call.room });
  expect(p.gen).toBe(gen + 1);
});

it("someone given another pass has only just arrived", () => {
  const p = talking("relay");
  p.at += 5000;
  p.join("ada");
  expect(p.call.people).toMatchObject([{ member: "ada", since: p.at }, { member: "bo", since: p.at - 5000 }]);
});
