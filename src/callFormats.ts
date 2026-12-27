/** What a video call's relay and apps say to each other. The relay imports this file, and
 *  `src-tauri/src/calls.rs` holds the same shapes; all three are tested against
 *  test-fixtures/calls.json. A reader returns undefined for anything that isn't the shape it
 *  names, and drops fields it doesn't know, so a later version can add one. */

/** A Viewer watches and listens; everyone else can also speak. */
export type Can = "speak" | "watch";

/** `p` names a person to the call server, which never sees a member id. Each generation has its own.
 *  `seat` is the app they joined from last (`CallAsk`): any other of theirs is out of the call.
 *  `key` is whether that app has said it holds the generation's key. */
export type CallPerson = { member: string; p: string; can: Can; seat: string; key: boolean };

/** A call has generations: when someone is removed the next one replaces it, with its own room on
 *  the call server, passes and key. While that happens it is `changing`, and nobody sends. */
export type Call = {
  id: string;
  gen: number;
  state: "live" | "changing";
  started_by: string;
  /** Milliseconds since the epoch, as every time here is. */
  started_at: number;
  /** Whose app makes and hands out the key, in a project shared from a Mac. */
  keeper: string | null;
  people: CallPerson[];
};

export const ENDED_WHY = ["empty", "ended", "server_unreachable", "no_key"] as const;
export type Ended = { id: string; why: (typeof ENDED_WHY)[number] };

/** From the relay to everyone let in, on connect and on each change. */
export type CallFrame = { type: "call"; v: 1; call: Call | null; ended?: Ended };

/** The body of `POST /api/rooms/<room>/call`. It never says who asks or as what. `seat` is a random
 *  name the asking app gave itself when it opened, so one person's apps can be told apart: only the
 *  one they joined from last can leave for them or say it has the key. `again` is an app coming back
 *  in by itself, which is refused once they have joined from another. */
export type CallAsk =
  | { op: "start"; seat: string }
  | { op: "join"; id: string; seat: string; again?: true }
  | { op: "leave"; id: string; seat: string }
  | { op: "end"; id: string }
  | { op: "key_held" | "key_missing"; id: string; gen: number; seat: string };

/** The answer to `start` and `join`. `bytes` is the key, 32 bytes of unpadded base64url. */
export type CallPass = {
  v: 1;
  id: string;
  gen: number;
  server: string;
  pass: string;
  expires_at: number;
  p: string;
  can: Can;
  key: { from: "relay"; bytes: string } | { from: "keeper" };
};

/** Each refusal and its status. `viewer` is for `start`, and `not_yours` for `end` by someone who is
 *  neither who started the call nor an Owner. `elsewhere` is for `join` with `again`. */
export const REFUSED = {
  calls_off: 404,
  not_member: 403,
  viewer: 403,
  not_yours: 403,
  call_ended: 409,
  changing: 409,
  elsewhere: 409,
  server_unreachable: 503,
} as const;
export type Refused = keyof typeof REFUSED;
/** `changing` always says when to ask again. */
export type CallRefusal = { error: Exclude<Refused, "changing"> } | { error: "changing"; retry_ms: number };

/** The key, sealed in a `dm` frame from the keeper to one person. */
export type CallKey = { kind: "callkey"; from: string; to: string; id: string; gen: number; bytes: string };

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : undefined;
const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isGen = (v: unknown): v is number => whole(v) && v > 0;
/** The relay keeps it and tells everyone, so it is short. */
const isSeat = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const isCan = (v: unknown): v is Can => v === "speak" || v === "watch";
/** 32 bytes of unpadded base64url, whose last character carries only 4 bits. */
const isKey = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(v);

function readPerson(v: unknown): CallPerson | undefined {
  const f = fields(v);
  if (!f || !text(f.member) || !text(f.p) || !isCan(f.can) || !isSeat(f.seat) || typeof f.key !== "boolean") return;
  return { member: f.member, p: f.p, can: f.can, seat: f.seat, key: f.key };
}

function readCall(v: unknown): Call | undefined {
  const f = fields(v);
  if (!f || !text(f.id) || !isGen(f.gen) || (f.state !== "live" && f.state !== "changing")) return;
  if (!text(f.started_by) || !whole(f.started_at) || !(f.keeper === null || text(f.keeper)) || !Array.isArray(f.people)) return;
  const people = f.people.map(readPerson);
  if (!people.every((p) => p !== undefined)) return;
  return { id: f.id, gen: f.gen, state: f.state, started_by: f.started_by, started_at: f.started_at, keeper: f.keeper, people };
}

export function readCallFrame(v: unknown): CallFrame | undefined {
  const f = fields(v);
  if (!f || f.type !== "call" || f.v !== 1) return;
  if (f.call !== null) {
    const call = readCall(f.call);
    return call && { type: "call", v: 1, call };
  }
  if (f.ended === undefined) return { type: "call", v: 1, call: null };
  const ended = fields(f.ended);
  const why = ENDED_WHY.find((w) => w === ended?.why);
  if (!ended || !text(ended.id) || !why) return;
  return { type: "call", v: 1, call: null, ended: { id: ended.id, why } };
}

export function readCallAsk(v: unknown): CallAsk | undefined {
  const f = fields(v);
  if (f?.op === "end" && text(f.id)) return { op: "end", id: f.id };
  if (!f || !isSeat(f.seat)) return;
  const { seat } = f;
  if (f.op === "start") return { op: "start", seat };
  if (!text(f.id)) return;
  if (f.op === "join") return { op: "join", id: f.id, seat, ...(f.again === true && { again: true }) };
  if (f.op === "leave") return { op: "leave", id: f.id, seat };
  if ((f.op === "key_held" || f.op === "key_missing") && isGen(f.gen)) return { op: f.op, id: f.id, gen: f.gen, seat };
}

export function readCallPass(v: unknown): CallPass | undefined {
  const f = fields(v);
  if (!f || f.v !== 1 || !text(f.id) || !isGen(f.gen) || !text(f.server) || !text(f.pass)) return;
  if (!whole(f.expires_at) || !text(f.p) || !isCan(f.can)) return;
  const k = fields(f.key);
  const key = k?.from === "keeper" ? { from: k.from } as const
    : k?.from === "relay" && isKey(k.bytes) ? { from: k.from, bytes: k.bytes } as const : undefined;
  return key && { v: 1, id: f.id, gen: f.gen, server: f.server, pass: f.pass, expires_at: f.expires_at, p: f.p, can: f.can, key };
}

export function readCallRefusal(v: unknown): CallRefusal | undefined {
  const f = fields(v);
  if (!f || typeof f.error !== "string" || !Object.hasOwn(REFUSED, f.error)) return;
  const error = f.error as Refused;
  if (error !== "changing") return { error };
  return whole(f.retry_ms) ? { error, retry_ms: f.retry_ms } : undefined;
}

export function readCallKey(v: unknown): CallKey | undefined {
  const f = fields(v);
  if (!f || f.kind !== "callkey" || !text(f.from) || !text(f.to) || !text(f.id) || !isGen(f.gen) || !isKey(f.bytes)) return;
  return { kind: "callkey", from: f.from, to: f.to, id: f.id, gen: f.gen, bytes: f.bytes };
}
