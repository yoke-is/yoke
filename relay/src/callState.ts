/** What a project's video call is and how it changes, as a pure function: the state and an event
 *  give the next state. The caller saves each state before it acts on it, then does what the state
 *  asks for, and answers may come back late and in any order:
 *  - Deletes each room in `closing` on the call server, again until the server confirms it is gone,
 *    and says `closed` with the `id` the entry had when it sent that request.
 *  - While the call is `changing` and not `made`, makes `call.room` with one request, never a second
 *    for the same name, and says `made`. When it can't tell whether that worked (an error, no
 *    answer, or it restarted since) it says `unmade`, and the call gets a room with a new name. So a
 *    room someone has a pass to was made once, and no request still on its way can bring it back.
 *  Nothing else is remembered, so a relay that restarts partway carries on from the saved state.
 *  Known limit: a room whose only request reaches the server after its last deletion stays until the
 *  server closes it for being empty. Nobody was ever given a pass to it. */
import type { Call as SharedCall, CallFrame, CallRefusal, Can, Ended } from "../../src/callFormats";

/** How long the call server has to make a call's room, or replace it, before the call ends. */
export const SERVER_WAIT_MS = 60_000;
/** How long a call with nobody in it stays on. */
export const EMPTY_MS = 60_000;
/** How long someone waits for the key before the relay acts on their saying it hasn't come. */
export const KEY_WAIT_MS = 10_000;
/** The call ends when this many generations in a row fail to hand out their key. */
export const KEY_TRIES = 3;
/** When to ask again while a call is changing. */
export const RETRY_MS = 1000;

/** `since`: when they were last given a pass. */
type Person = { member: string; key: boolean; since: number };

export type Call = {
  id: string;
  gen: number;
  state: SharedCall["state"];
  /** Its room on the call server; each generation's is new. */
  room: string;
  /** The call server has made `room`. The call is live once every older room is gone too. */
  made: boolean;
  started_by: string;
  started_at: number;
  /** Who makes the key: the relay, or the app of someone in the call (a project shared from a Mac). */
  key_from: "relay" | "keeper";
  keeper: string | null;
  /** When the keeper was named. */
  keeper_since: number;
  /** Whose app didn't hand the last generation's key out: not the next keeper, unless someone waits
   *  `KEY_WAIT_MS` and nobody else could be. */
  not_keeper: string | null;
  /** Generations in a row whose key didn't reach everyone. */
  key_misses: number;
  /** Who is in the call, longest first. */
  people: Person[];
  /** Everyone given a pass to this generation. It outlives their hanging up, as the pass does. */
  passes: Record<string, { p: string; can: Can }>;
  /** The app each person joined this call from last, kept when they leave and when it is replaced: an
   *  app of theirs that was away doesn't know they have joined from another since. */
  seats: Record<string, string>;
  changing_since: number | null;
  empty_since: number | null;
};

export type State = {
  call: Call | null;
  /** Rooms the call server still has to confirm gone, an ended call's included. */
  closing: Closing[];
};

/** `id` is new each time the room may have been made since the last deletion was asked for, so an
 *  answer to an earlier deletion doesn't count for it. */
export type Closing = { id: string; room: string };

export const NO_CALL: State = { call: null, closing: [] };

/** `member` in each is who the relay's own sign-in check says they are, let in to the project. */
export type CallEvent =
  | { is: "start"; member: string; can: Can; key_from: Call["key_from"] }
  /** Without a `seat`, here and below, it is the relay's own word on whichever app they are in with. */
  | { is: "join"; member: string; can: Can; id: string; seat?: string; again?: true }
  | { is: "leave"; member: string; id: string; seat?: string }
  | { is: "end"; member: string; owner: boolean; id: string }
  | { is: "key_held" | "key_missing"; member: string; id: string; gen: number; seat?: string }
  /** A member's role changed, or they are out of the project (`can: null`), however that came about. */
  | { is: "role"; member: string; can: Can | null }
  /** The call server confirmed a deletion: `id` is its entry's in `closing`. */
  | { is: "closed"; id: string }
  | { is: "made" | "unmade"; room: string }
  /** The call server no longer has a room it made (it restarted, say), or hasn't answered in minutes. */
  | { is: "gone"; room: string }
  /** Time passed: see `due`. */
  | { is: "tick" };

/** `ended` says that this event ended a call, for the last frame about it. */
export type Next = { state: State; ended?: Ended; refused?: CallRefusal };

/** `at` is now, and `fresh` makes a new random id that starts with what it is given. */
export function step(state: State, event: CallEvent, at: number, fresh: (prefix: string) => string): Next {
  const { call, closing } = state;
  /** This came from an app of `member`'s other than the one they joined from last. */
  const elsewhere = (member: string, seat?: string) => seat !== undefined && call?.seats[member] !== undefined && call.seats[member] !== seat;
  const same: Next = { state };
  const refuse = (refused: CallRefusal): Next => ({ state, refused });
  const to = (next: Call): Next => ({ state: { call: next, closing } });
  /** `room` is to be deleted, by a request sent from now on. */
  const close = (room: string): Closing[] => [...closing.filter((x) => x.room !== room), { id: fresh("d_"), room }];
  const end = (over: Call, why: Ended["why"]): Next =>
    ({ state: { call: null, closing: close(over.room) }, ended: { id: over.id, why } });
  /** The next generation, in a room nobody has a pass to. */
  const replace = (old: Call, change?: Partial<Call>): Next => ({
    state: {
      call: {
        ...old, gen: old.gen + 1, state: "changing", room: fresh("r_"), made: false, keeper: null, people: [], passes: {},
        changing_since: at, empty_since: null, ...change,
      },
      closing: close(old.room),
    },
  });

  switch (event.is) {
    case "start":
      if (event.can !== "speak") return refuse({ error: "viewer" });
      // Two people pressed Call at once, or it was on already: the same call for both.
      if (call) return same;
      return to({
        id: fresh("c_"), gen: 1, state: "changing", room: fresh("r_"), made: false, started_by: event.member, started_at: at,
        key_from: event.key_from, keeper: null, keeper_since: at, not_keeper: null, key_misses: 0,
        people: [], passes: {}, seats: {}, changing_since: at, empty_since: null,
      });

    case "join": {
      if (state.call?.id !== event.id) return refuse({ error: "call_ended" });
      const { member, can, seat } = event;
      if (event.again && elsewhere(member, seat)) return refuse({ error: "elsewhere" });
      // Even when it is refused for now: they have moved to this app, so the one before stays out.
      const call = seat === undefined || state.call.seats[member] === seat ? state.call
        : { ...state.call, seats: { ...state.call.seats, [member]: seat } };
      if (call.state === "changing") return { state: call === state.call ? state : { call, closing }, refused: { error: "changing", retry_ms: RETRY_MS } };
      // Their role changed and this came before word of it: the pass to speak they hold still works.
      if (call.passes[member]?.can === "speak" && can !== "speak") {
        return { ...replace(call), refused: { error: "changing", retry_ms: RETRY_MS } };
      }
      const was = call.people.some((x) => x.member === member);
      if (was && call.key_from === "keeper") {
        // Their app may have restarted and lost the key, so they come in as if they had left. An app
        // that still has it says so again.
        const left = step({ call, closing }, { is: "leave", member, id: call.id }, at, fresh).state;
        return left.call?.state === "changing"
          ? { state: left, refused: { error: "changing", retry_ms: RETRY_MS } }
          : step(left, event, at, fresh);
      }
      const p = call.passes[member]?.p ?? fresh("p_");
      return to(withKeeper({
        ...call,
        passes: { ...call.passes, [member]: { p, can } },
        people: was ? call.people.map((x) => (x.member === member ? { ...x, since: at } : x)) : [...call.people, { member, key: call.key_from === "relay", since: at }],
        empty_since: null,
      }, at));
    }

    case "leave": {
      if (call?.id !== event.id || !call.people.some((x) => x.member === event.member) || elsewhere(event.member, event.seat)) return same;
      const people = call.people.filter((x) => x.member !== event.member);
      const rest: Call = { ...call, people, empty_since: people.length ? null : at };
      if (call.keeper !== event.member) return to(rest);
      const next = people.find((x) => x.key && speaks(call, x));
      if (next) return to({ ...rest, keeper: next.member, keeper_since: at });
      // The key it made may be on its way to someone, so another keeper's can't share a generation with it.
      return replace(rest);
    }

    case "end":
      if (call?.id !== event.id) return refuse({ error: "call_ended" });
      return event.owner || event.member === call.started_by ? end(call, "ended") : refuse({ error: "not_yours" });

    case "key_held": {
      if (call?.id !== event.id || call.gen !== event.gen || elsewhere(event.member, event.seat)) return same;
      const people = call.people.map((x) => (x.member === event.member ? { ...x, key: true } : x));
      const all = people.length > 1 && people.every((x) => x.key);
      return to({ ...call, people, ...(all && { key_misses: 0, not_keeper: null }) });
    }

    case "key_missing": {
      if (call?.id !== event.id || call.gen !== event.gen || call.key_from !== "keeper" || elsewhere(event.member, event.seat)) return same;
      const me = call.people.find((x) => x.member === event.member);
      if (!me || me.key || at - Math.max(me.since, call.keeper_since) < KEY_WAIT_MS) return same;
      if (call.keeper === null) {
        // Nobody was asked to make one. If the only one who could is whoever failed last time, ask them.
        const asked = withKeeper({ ...call, not_keeper: null }, at);
        return asked.keeper === null ? same : to(asked);
      }
      // Others have it, so it may be only this person's app that fails: someone else hands it to
      // them, and nobody else's call is touched.
      const other = call.people.find((x) => x.key && x.member !== call.keeper && speaks(call, x));
      if (other) return to({ ...call, keeper: other.member, keeper_since: at });
      // No other speaker has it. A new key would cut off anyone else who does, and is no help to a
      // Viewer while the keeper has one that works: only another speaker could make it.
      if (call.people.some((x) => x.key && (x.member !== call.keeper || !speaks(call, me)))) return same;
      const key_misses = call.key_misses + 1;
      return key_misses >= KEY_TRIES ? end(call, "no_key") : replace(call, { key_misses, not_keeper: call.keeper });
    }

    case "role": {
      const held = call?.passes[event.member];
      if (!call || !held || held.can === event.can) return same;
      // What they hold lets them do more than they now may, and can't be taken back.
      if (event.can !== "speak") return replace(call);
      return to(withKeeper({ ...call, passes: { ...call.passes, [event.member]: { ...held, can: "speak" } } }, at));
    }

    case "closed": {
      const left = closing.filter((x) => x.id !== event.id);
      return left.length === closing.length ? same : { state: opened(call, left, at) };
    }

    case "made":
    case "unmade":
      // Its call has moved on: nothing else would ever delete it, and no deletion asked for so far
      // is sure to have come after it was made.
      if (call?.room !== event.room) return { state: { call, closing: close(event.room) } };
      if (call.made) return same;
      return { state: event.is === "made"
        ? opened({ ...call, made: true }, closing, at)
        : { call: { ...call, room: fresh("r_") }, closing: close(call.room) } };

    case "gone":
      return call?.state === "live" && call.room === event.room ? replace(call) : same;

    case "tick":
      if (!call) return same;
      if (call.changing_since !== null && at - call.changing_since >= SERVER_WAIT_MS) return end(call, "server_unreachable");
      return call.empty_since !== null && at - call.empty_since >= EMPTY_MS ? end(call, "empty") : same;
  }
}

/** The call goes live once its room is made and no older room is left to open. */
const opened = (call: Call | null, closing: Closing[], at: number): State => ({
  call: call?.state === "changing" && call.made && !closing.length
    ? { ...call, state: "live", changing_since: null, empty_since: at } : call,
  closing,
});
const speaks = (call: Call, x: Person) => call.passes[x.member]?.can === "speak";

/** Names whoever has been in the call longest and may speak, when nobody is. */
function withKeeper(call: Call, at: number): Call {
  if (call.key_from !== "keeper" || call.keeper !== null) return call;
  const next = call.people.find((x) => speaks(call, x) && x.member !== call.not_keeper);
  return next ? { ...call, keeper: next.member, keeper_since: at } : call;
}

/** When `tick` next has something to do, or null. */
export function due({ call }: State): number | null {
  if (!call) return null;
  if (call.changing_since !== null) return call.changing_since + SERVER_WAIT_MS;
  return call.empty_since !== null ? call.empty_since + EMPTY_MS : null;
}

/** What everyone let in is told: with `ended`, that a call just did. */
export function frame({ call }: State, ended?: Ended): CallFrame {
  if (!call) return { type: "call", v: 1, call: null, ...(ended && { ended }) };
  const { id, gen, state, started_by, started_at, keeper } = call;
  const people = call.people.map(({ member, key }) => ({ member, ...call.passes[member], seat: call.seats[member], key }));
  return { type: "call", v: 1, call: { id, gen, state, started_by, started_at, keeper, people } };
}
