// One person's place in a project's video call: which generation they hold a pass to, how its key
// reaches everyone in it, and whether they may send. In a project shared from a Mac the relay names a
// keeper for each generation, whose app makes the key and hands it to each person as a sealed `dm`
// frame (`calls::Key`, dm.rs); on the project server the key comes with the pass. The relay's side of
// these rules is relay/src/callState.ts. Everything here is in memory only: an app that restarts holds
// no pass and no key, shows that a call is on, and sends nothing until the person joins again.
import {
  readCallFrame, readCallKey, readCallPass, readCallRefusal,
  type CallAsk, type CallFrame, type CallKey, type CallPass, type CallPerson, type CallRefusal, type Ended,
} from "./callFormats";

/** How long after the relay was last heard someone may go on sending. It is the longest a removed
 *  person could go on receiving from an app that hasn't been told. */
export const LOST_MS = 15_000;
/** How long to wait for the key before saying it hasn't come: the relay's KEY_WAIT_MS and a little,
 *  since it counts from its own clock and ignores one that says so early. */
export const KEY_MISSING_MS = 10_500;
/** Between tries at anything the relay or the other person's app hasn't shown it got. */
export const AGAIN_MS = 3000;

/** What the app has heard: `calls::Seen`, or the web app's own connection. */
export type Heard = {
  /** This person's member id. */
  me: string | null;
  /** The relay's last word on the call; null until it has said there can be one. */
  frame: CallFrame | null;
  /** The last key someone sent this person. */
  key: CallKey | null;
  /** When the relay was last heard, on `now`'s clock. It stands still from when the connection is
   *  lost until a new one has said what the call is. */
  at: number;
};

export type CallLink = {
  /** Null when the relay took it and has nothing to say; rejects when there was no answer. */
  ask(ask: CallAsk): Promise<CallPass | CallRefusal | null>;
  /** Seals the key to one person. Rejects when it couldn't go; it is tried again. */
  give(key: { to: string; id: string; gen: number; bytes: string }): Promise<void>;
};

/** `off`: no calls here. `none`: nobody is in one. `join`: one is on, and this person isn't in it.
 *  `joining`: on the way in, or back in after the call was replaced: nothing is sent. `on`: in it. */
export type Stage = "off" | "none" | "join" | "joining" | "on";

const freshKey = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export class CallSeat {
  private heard: Heard | null = null;
  /** The call this person is in or on the way into, and nothing once they left. */
  private id: string | null = null;
  private pass: CallPass | null = null;
  private passAt = 0;
  /** The one key of generation `gen`. */
  private key: { gen: number; bytes: string } | null = null;
  /** Whom the relay names, and since when this person has waited for the key from them. */
  private waiting = { keeper: null as string | null, since: 0 };
  /** When each thing was last tried: by person for a key handed out. */
  private tried = { join: -Infinity, held: -Infinity, missing: -Infinity, given: new Map<string, number>() };
  private joining = false;
  /** The call was replaced, and this app hasn't yet asked to join the new generation: whether that
   *  has been seen live. */
  private replaced: "changing" | "live" | null = null;
  /** The generation there was at the last ask to join, and the same if that was refused because the
   *  call was changing. */
  private askedAt = 0;
  private refusedAt: number | null = null;
  /** Goes up each time this person leaves, so an answer to an earlier ask isn't taken for this one's. */
  private turn = 0;

  /** Why the last call this person was in ended or let them go; null while they are in one.
   *  `elsewhere`: they joined it from another of their Macs. */
  over: Ended["why"] | CallRefusal["error"] | "elsewhere" | null = null;

  /** `changed` is told after anything a drawing or the call's connection reads may be different. */
  constructor(private link: CallLink, private changed: () => void = () => {}, private now: () => number = () => performance.now()) {}

  private get call() { return this.heard?.frame?.call ?? null; }

  /** The relay's word on this person in the generation their pass is for, while it is live. */
  private get here(): CallPerson | null {
    const { call, pass } = this;
    if (!pass || !call || call.id !== pass.id || call.gen !== pass.gen || call.state !== "live") return null;
    // A frame from before this pass, or after another of their Macs got one, isn't about this one.
    return call.people.find((x) => x.member === this.heard!.me && x.joined === pass.joined) ?? null;
  }

  private get lost() { return !this.heard || this.now() - this.heard.at >= LOST_MS; }

  /** What to connect with, and the key to seal with. Null means send nothing and drop the connection
   *  there is: ask before each use, as it can go with time alone. */
  get use(): { pass: CallPass; key: string } | null {
    const { pass, key } = this;
    return pass && key && key.gen === pass.gen && this.here && !this.lost ? { pass, key: key.bytes } : null;
  }

  get stage(): Stage {
    if (this.id || this.joining) return this.use ? "on" : "joining";
    const { frame } = this.heard ?? {};
    return !frame ? "off" : frame.call ? "join" : "none";
  }

  /** The key hasn't come for longer than it should take. */
  get keyMissing(): boolean {
    return !!this.here && !this.key && this.now() - this.waiting.since >= KEY_MISSING_MS;
  }

  /** The app heard something. Once a second is often enough when nothing did: `tick` does the rest. */
  hear(heard: Heard) {
    this.heard = heard;
    this.tick();
  }

  /** Starts a call, or joins the one that is on. A refusal is returned, and null is no answer. */
  async start(): Promise<CallRefusal | null> {
    if (this.id || this.joining) return null;
    this.over = null;
    const answer = await this.enter({ op: "start" });
    return answer && "error" in answer ? answer : null;
  }

  /** Joins the call that is on, and stays in it, through each generation, until `leave` or its end. */
  join() {
    const { call } = this;
    if (!call || this.id || this.joining) return;
    this.over = null;
    this.id = call.id;
    this.tick();
  }

  /** Hangs up. */
  leave() {
    const { id } = this;
    this.drop();
    if (id) this.say({ op: "leave", id });
  }

  /** Forgets the pass and the key at once without telling the relay, which notices within a minute:
   *  for Stop, which lets nothing be sent, and for when this person joined from another Mac. */
  drop() {
    this.turn++;
    this.id = this.pass = this.key = null;
    this.waiting = { keeper: null, since: 0 };
    this.tried = { join: -Infinity, held: -Infinity, missing: -Infinity, given: new Map() };
    this.joining = false;
    this.replaced = null;
    this.refusedAt = null;
    this.changed();
  }

  private end(why: NonNullable<CallSeat["over"]>) {
    this.over = why;
    this.drop();
  }

  /** Says something that needs no answer: whatever it was for is said again until the relay shows it. */
  private say(ask: CallAsk) {
    this.link.ask(ask).catch(() => {});
  }

  private async enter(ask: CallAsk & { op: "start" | "join" }): Promise<CallPass | CallRefusal | null> {
    const { turn } = this;
    this.joining = true;
    this.replaced = null;
    this.refusedAt = null;
    const answer = await this.link.ask(ask).catch(() => null);
    if (turn !== this.turn) {
      // They left meanwhile, and the relay may have let them in after that.
      if (answer && !("error" in answer) && this.id !== answer.id) this.say({ op: "leave", id: answer.id });
      return null;
    }
    this.joining = false;
    if (answer && !("error" in answer)) {
      this.id = answer.id;
      this.pass = answer;
      this.passAt = this.now();
      if (this.key?.gen !== answer.gen) this.key = null;
      if (answer.key.from === "relay") this.key = { gen: answer.gen, bytes: answer.key.bytes };
      this.waiting = { keeper: null, since: this.passAt };
      this.tried.given.clear();
      this.tick();
    } else if (answer && ask.op === "join" && answer.error !== "changing" && answer.error !== "server_unreachable") {
      this.end(answer.error);
    } else if (answer?.error === "changing") {
      this.tried.join = this.now() - AGAIN_MS + answer.retry_ms;
      this.refusedAt = this.askedAt;
      this.tick();
    }
    return answer;
  }

  /** Does whatever is due. Run it about once a second while `stage` is `joining` or `on`. */
  tick() {
    if (this.id && !this.lost) this.follow(this.id);
    this.changed();
  }

  private follow(id: string) {
    const { frame, me } = this.heard!;
    const at = this.now();
    if (!frame || !me) return;
    if (frame.ended?.id === id) return this.end(frame.ended.why);
    const { call } = frame;
    if (call?.id === id && this.pass && call.gen > this.pass.gen) {
      // Replaced: what this person holds is for a call that is gone.
      this.pass = null;
      this.replaced = "changing";
    }
    if (this.replaced === "changing" && call?.id === id && call.state === "live") {
      // Joining from a second Mac replaces the call too. That Mac asks the moment it is live, so this
      // one waits to see it there: if both asked, each would replace the call under the other.
      this.replaced = "live";
      this.tried.join = at - AGAIN_MS + 200 + Math.random() * 300;
    }
    if (this.replaced && call?.id === id && call.people.some((x) => x.member === me)) return this.end("elsewhere");
    if (call?.id === id && this.key && call.gen > this.key.gen) this.key = null;
    if (!this.pass) {
      if (this.joining || (call?.id === id && call.state === "changing")) return;
      // Refused as the call was changing, and it has: no need to wait out the rest.
      if (this.refusedAt !== null && call?.id === id && call.gen > this.refusedAt) this.tried.join = -Infinity;
      if (at - this.tried.join < AGAIN_MS) return;
      this.tried.join = at;
      this.askedAt = call?.id === id ? call.gen : 0;
      void this.enter({ op: "join", id });
      return;
    }
    if (call?.id === id && call.gen === this.pass.gen && call.people.some((x) => x.member === me && x.joined > this.pass!.joined)) {
      return this.end("elsewhere");
    }
    const mine = this.here;
    if (!mine) {
      // The pass can be ahead of the frame that says so. Longer than that, and the relay has let this
      // person go, or the call has ended: joining again says which. Counted to when the relay was last
      // heard: while it can't be, this person may have joined from another Mac, and this one would
      // take the call back from it.
      if (this.heard!.at - this.passAt >= AGAIN_MS) this.pass = null;
      return;
    }
    if (this.pass.key.from === "keeper") this.keep(call!.keeper, call!.people, mine, at);
  }

  /** The key of this generation, in a project shared from a Mac. */
  private keep(keeper: string | null, people: CallPerson[], mine: CallPerson, at: number) {
    const { id, gen } = this.pass!;
    if (this.waiting.keeper !== keeper) this.waiting = { keeper, since: at };
    const isKeeper = keeper === mine.member;
    if (!this.key) {
      const got = this.heard!.key;
      if (isKeeper) {
        if (people.some((x) => x.key)) {
          // There is a key, and this app lost it. A second one would split the call, so it comes in
          // again and the relay names someone who has it, or replaces the call.
          this.pass = null;
          return;
        }
        this.key = { gen, bytes: freshKey() };
      } else if (got && got.id === id && got.gen === gen && got.from === keeper && got.to === mine.member) {
        this.key = { gen, bytes: got.bytes };
      } else {
        if (this.heard!.at - this.waiting.since >= KEY_MISSING_MS && at - this.tried.missing >= AGAIN_MS) {
          this.tried.missing = at;
          // The relay thinks this app has it, as when another of their Macs said so just as this one
          // joined, so nobody would send it.
          if (mine.key) this.pass = null;
          else this.say({ op: "key_missing", id, gen });
        }
        return;
      }
      this.tried.held = -Infinity;
    }
    if (!mine.key && at - this.tried.held >= AGAIN_MS) {
      this.tried.held = at;
      this.say({ op: "key_held", id, gen });
    }
    const { given } = this.tried;
    for (const { member, key } of people) {
      if (key || !isKeeper || member === mine.member) { given.delete(member); continue; }
      if (at - (given.get(member) ?? -Infinity) < AGAIN_MS) continue;
      given.set(member, at);
      this.link.give({ to: member, id, gen, bytes: this.key.bytes }).catch(() => {});
    }
  }
}

type Call = <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;

/** The Mac app's side: `calls.rs` and the relay, for project `project`. */
export function macCallLink(call: Call, project: string): CallLink & { heard(now: number): Promise<Heard> } {
  return {
    async ask(ask) {
      const got = await call<unknown>("call_ask", { id: project, ask });
      if (got === null) return null;
      const answer = readCallPass(got) ?? readCallRefusal(got);
      if (!answer) throw new Error("an answer about the call that can't be read");
      return answer;
    },
    async give({ to, id, gen, bytes }) {
      await call("call_give", { id: project, to, call: id, gen, bytes });
    },
    /** `now` is from before this asks, so time spent asking counts as time without the relay. */
    async heard(now) {
      const { me, heard_ms, news, key } = await call<{ me: string | null; heard_ms: number | null; news: object | null; key: object | null }>("call_seen", { id: project });
      return {
        me,
        frame: (news && readCallFrame({ type: "call", v: 1, ...news })) ?? null,
        key: (key && readCallKey({ kind: "callkey", ...key })) ?? null,
        at: heard_ms === null ? -Infinity : now - heard_ms,
      };
    },
  };
}
