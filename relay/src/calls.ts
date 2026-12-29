import { REFUSED, type CallAsk, type CallPass, type CallRefusal, type Can } from "../../src/callFormats";
import { due, frame, NO_CALL, step, type CallEvent, type Next, type State } from "./callState";
import { base64url, REQUEST_MS, type CallServer, type JoinRule } from "./callServer";
import type { RoomRole } from "./room";

/** How often the relay asks the call server who is in a call. */
export const LOOK_MS = 60_000;
/** How long someone given a pass has to come in before a look counts them as gone. */
export const ARRIVE_MS = 30_000;
/** Looks in a row without an answer before the call server counts as having lost the call's room. */
const SILENT = 5;
/** How long `start` waits for the call's room before it says to ask again. */
const START_WAIT_MS = 8000;
/** How long before a server that failed the check is checked again, when someone connects. */
const CHECK_AGAIN_MS = 5 * 60_000;
/** Between tries at a request that failed: doubling from the first, up to the second while a call
 *  waits on it, else up to the third. */
const RETRY = [500, 5000, 5 * 60_000] as const;
/** How often to look whether the call server's settings are back, while a call or an old room waits for them. */
const SETTINGS_MS = 5 * 60_000;

const KEY = "calls";
type Saved = {
  state: State;
  /** The key of generation `of`, in a project whose keys the relay makes. */
  key?: { of: string; bytes: string };
  /** The room the call server was asked to make. Still here with no answer: the relay restarted. */
  asked?: string;
  /** Requests in a row that failed, and when to send the next. */
  tries: number;
  retry_at: number;
  looked_at: number;
  /** Looks in a row that the call server didn't answer. */
  silent?: number;
  /** The project is deleted, and this goes once nothing is left in `closing`. */
  over?: true;
  /** What the server at `url` did when last checked. Calls are offered while it `refuses`. */
  checked?: { url: string; rule: JoinRule; at: number };
};
const NOTHING: Saved = { state: NO_CALL, tries: 0, retry_at: 0, looked_at: 0 };

const fresh = (prefix: string) => prefix + base64url(crypto.getRandomValues(new Uint8Array(16)));
export const canOf = (role: RoomRole): Can => (role === "viewer" ? "watch" : "speak");

export type CallAnswer = { status: number; body?: CallPass | CallRefusal };
const refused = (body: CallRefusal): CallAnswer => ({ status: REFUSED[body.error], body });

/** A project's video call: runs `callState` against the call server. Each state is saved before
 *  anything is asked of the server, so whatever a restart interrupts, the alarm takes up again. Who
 *  may ask is the room's to check. */
export class Calls {
  private saved?: Saved;
  private erased = false;
  private working?: Promise<void>;
  private checking?: Promise<JoinRule>;

  /** `tell` reaches everyone let in; `later` keeps the room awake for some work; `schedule` sets its
   *  alarm, which `due` has a say in; `relayKeys` is whether the relay makes the project's keys. */
  constructor(
    private kv: SyncKvStorage,
    private server: () => CallServer | null,
    private room: { tell(text: string): void; later(work: Promise<unknown>): void; schedule(): Promise<void>; relayKeys(): boolean },
  ) {}

  private get now(): Saved {
    return (this.saved ??= this.kv.get<Saved>(KEY) ?? NOTHING);
  }

  private save(change: Partial<Saved>) {
    // An answer that comes after the project was deleted leaves nothing behind.
    if (this.erased) return;
    this.saved = { ...this.now, ...change };
    this.kv.put(KEY, this.saved);
  }

  /** The project was deleted, its call ended first, and its storage with it: keeps only which rooms
   *  the call server still has to delete, and nothing once there are none. */
  forget() {
    const { state: { closing }, tries, retry_at } = this.now;
    if (closing.length) {
      this.saved = { ...NOTHING, state: { call: null, closing }, tries, retry_at, over: true };
      this.kv.put(KEY, this.saved);
    } else {
      this.saved = undefined;
      this.erased = true;
      this.kv.delete(KEY);
    }
  }

  private apply(event: CallEvent): Next {
    const { state, key } = this.now;
    const next = step(state, event, Date.now(), fresh);
    if (next.state === state) return next;
    const { call } = next.state;
    const of = call?.key_from === "relay" ? `${call.id} ${call.gen}` : undefined;
    this.save({
      state: next.state,
      key: !of ? undefined : key?.of === of ? key : { of, bytes: base64url(crypto.getRandomValues(new Uint8Array(32))) },
      ...(call?.state === "live" && state.call?.state !== "live" && { looked_at: Date.now(), silent: 0 }),
      // What someone just did isn't held up by how earlier requests went, when it needs new ones.
      ...(!["closed", "made", "unmade", "tick"].includes(event.is)
        && (next.state.closing !== state.closing || call?.room !== state.call?.room) && { retry_at: 0 }),
    });
    const text = JSON.stringify(frame(next.state, next.ended));
    if (text !== JSON.stringify(frame(state))) this.room.tell(text);
    return next;
  }

  /** `apply`, then whatever the new state asks for. */
  private act(event: CallEvent): Next {
    const before = this.now.state;
    const next = this.apply(event);
    if (next.state !== before) {
      this.room.later(this.work());
      this.room.later(this.room.schedule());
    }
    return next;
  }

  /** What a member may do has changed, or they are out (`null`). */
  role(member: string, can: Can | null) {
    this.act({ is: "role", member, can });
  }

  /** Everyone with a pass to the call, whether or not they are connected to the relay. */
  holders(): string[] {
    return Object.keys(this.now.state.call?.passes ?? {});
  }

  /** Ends the call for everyone, with the project or its creator's account. */
  end() {
    const { call } = this.now.state;
    if (call) this.act({ is: "end", member: "", owner: true, id: call.id });
  }

  /** Whether the call server has something to do for the saved state. */
  private get owed(): boolean {
    const { call, closing } = this.now.state;
    return closing.length > 0 || (call?.state === "changing" && !call.made);
  }

  /** Asks the call server for what the state needs, until there is nothing left or a request fails;
   *  the alarm tries that one again. One run at a time. */
  private work(): Promise<void> {
    return (this.working ??= this.serve().finally(() => {
      this.working = undefined;
      return this.room.schedule();
    }));
  }

  private async serve() {
    const server = this.server();
    while (server && this.owed && Date.now() >= this.now.retry_at) {
      if (await this.once(server)) this.save({ tries: 0, retry_at: 0 });
      else {
        const { tries, state } = this.now;
        const wait = Math.min(RETRY[0] * 2 ** tries, state.call ? RETRY[1] : RETRY[2]);
        this.save({ tries: Math.min(tries + 1, 20), retry_at: Date.now() + wait });
      }
    }
    if (this.now.over) this.forget();
  }

  /** The next step: old rooms go before the new one is made. False when a request failed. */
  private async once(server: CallServer): Promise<boolean> {
    const { state: { call, closing }, asked } = this.now;
    if (closing.length) {
      const gone = await Promise.all(closing.map(async ({ id, room }) => {
        const done = await server.drop(room);
        if (done) this.apply({ is: "closed", id });
        return done;
      }));
      return gone.every(Boolean);
    }
    const { room } = call!;
    if (asked === room) {
      this.apply({ is: "unmade", room });
      return true;
    }
    this.save({ asked: room });
    const made = await server.make(room);
    this.apply({ is: made ? "made" : "unmade", room });
    return made;
  }

  /** Asks who is in the call: an app that quit or lost its connection never says it left. */
  private async look(server: CallServer) {
    const { state: { call }, looked_at } = this.now;
    const at = Date.now();
    if (call?.state !== "live" || at < looked_at + LOOK_MS) return;
    this.save({ looked_at: at });
    const there = await server.people(call.room);
    const silent = there === undefined ? (this.now.silent ?? 0) + 1 : 0;
    this.save({ silent });
    if (there === undefined && silent < SILENT) return;
    // Whoever came or went meanwhile, the room is no use to them.
    if (there === undefined || there === "gone") {
      const before = this.now.state;
      const { state } = this.apply({ is: "gone", room: call.room });
      if (state !== before) console.warn(`calls: the call server ${there ? "lost the call's room" : "doesn't say who is in the call"}, so the call moves to a new room`);
      return;
    }
    if (this.now.state.call !== call) {
      // Someone came or went meanwhile, so the answer may be out of date: ask again soon.
      this.save({ looked_at: Date.now() - LOOK_MS + 5000 });
      return;
    }
    const { id } = call;
    for (const { member, since } of call.people) {
      if (!there.includes(call.passes[member].p) && since + ARRIVE_MS < at) this.apply({ is: "leave", member, id });
    }
    for (const [member, { p, can }] of Object.entries(call.passes)) {
      if (there.includes(p) && !call.people.some((x) => x.member === member)) this.apply({ is: "join", member, can, id });
    }
  }

  /** When `alarm` next has something to do. */
  due(): number {
    const { state, looked_at } = this.now;
    // An alarm can't be set for 0, which is what "at once" is saved as.
    const retry_at = Math.max(this.now.retry_at, Date.now());
    // Nothing else wakes the room when they are set again, and someone removed meanwhile holds a pass.
    if (!this.server()) return state.call || state.closing.length ? retry_at : Infinity;
    return Math.min(
      due(state) ?? Infinity,
      !this.owed ? Infinity : this.working ? Date.now() + REQUEST_MS : retry_at,
      state.call?.state === "live" ? looked_at + LOOK_MS : Infinity,
    );
  }

  async alarm() {
    const server = this.server();
    if (!server) {
      const { state: { call, closing }, retry_at } = this.now;
      if ((call || closing.length) && retry_at <= Date.now()) this.save({ retry_at: Date.now() + SETTINGS_MS });
      return;
    }
    // Before the tick, which would end a call whose people the relay missed.
    await this.look(server);
    this.apply({ is: "tick" });
    await this.work();
  }

  /** Checks that a pass to a room that is gone opens nothing, which is what keeps a removed person
   *  out. Tells everyone when that is what makes calls possible. */
  private check(server: CallServer): Promise<JoinRule> {
    return (this.checking ??= server.joinRule().then((rule) => {
      const { checked, state } = this.now;
      const offered = checked?.url === server.url && checked.rule === "refuses";
      this.save({ checked: { url: server.url, rule, at: Date.now() } });
      if (rule === "refuses" && !offered) this.room.tell(JSON.stringify(frame(state)));
      return rule;
    }).finally(() => { this.checking = undefined; }));
  }

  /** Someone connected: they are told what the call is once calls can be had here, and nothing before. */
  greet(tell: (text: string) => void) {
    const server = this.server();
    if (!server) return;
    const { checked, state } = this.now;
    if (checked?.url === server.url) {
      if (checked.rule === "refuses") return tell(JSON.stringify(frame(state)));
      if (Date.now() < checked.at + CHECK_AGAIN_MS) return;
    }
    this.room.later(this.check(server));
  }

  /** What `member` asked for. `access` is their role now, read again after every wait. */
  async ask(member: string, ask: CallAsk, access: () => RoomRole | undefined): Promise<CallAnswer> {
    const server = this.server();
    if (!server) return refused({ error: "calls_off" });
    let role = access();
    if (!role) return refused({ error: "not_member" });
    switch (ask.op) {
      case "start": {
        if (canOf(role) === "speak" && !this.now.state.call) {
          const rule = await this.check(server);
          if (rule !== "refuses") return refused({ error: rule === "makes" ? "calls_off" : "server_unreachable" });
          role = access();
          if (!role) return refused({ error: "not_member" });
        }
        const next = this.act({ is: "start", member, can: canOf(role), key_from: this.room.relayKeys() ? "relay" : "keeper" });
        if (next.refused) return refused(next.refused);
        const { id, state } = next.state.call!;
        if (state === "changing") await Promise.race([this.work(), new Promise((r) => setTimeout(r, START_WAIT_MS))]);
        return this.join(server, member, { id, seat: ask.seat }, access);
      }
      case "join":
        return this.join(server, member, ask, access);
      case "end": {
        const next = this.act({ is: "end", member, owner: role === "owner", id: ask.id });
        return next.refused ? refused(next.refused) : { status: 204 };
      }
      case "leave":
        this.act({ is: "leave", member, id: ask.id, seat: ask.seat });
        return { status: 204 };
      default:
        this.act({ is: ask.op, member, id: ask.id, gen: ask.gen, seat: ask.seat });
        return { status: 204 };
    }
  }

  private async join(server: CallServer, member: string, { id, seat, again }: { id: string; seat: string; again?: true }, access: () => RoomRole | undefined): Promise<CallAnswer> {
    const role = access();
    if (!role) return refused({ error: "not_member" });
    const next = this.act({ is: "join", member, can: canOf(role), id, seat, ...(again && { again }) });
    if (next.refused) return refused(next.refused);
    const { gen, room, passes, key_from } = next.state.call!;
    const { p, can } = passes[member];
    // Read before the wait below, so the key and the pass are of one generation.
    const key: CallPass["key"] = key_from === "relay" ? { from: "relay", bytes: this.now.key!.bytes } : { from: "keeper" };
    return { status: 200, body: { v: 1, id, gen, server: server.url, ...await server.pass(room, p, can), p, can, key } };
  }
}
