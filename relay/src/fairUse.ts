// Fair use of yoke.is: sharing projects is free, so what each person's projects use is counted, and
// nothing else: nothing is refused, slowed, charged or sent. Each project room counts the time it was
// awake and tells its owner's Directory, which keeps it beside what the room holds. A relay without
// both limits set counts nothing. Setting them only turns counting on: nothing compares use with them yet.

export interface FairUseEnv {
  /** Hours a month one person's project rooms may be awake, added up, and still be fair use. */
  FAIR_USE_HOURS?: string;
  /** Bytes one person's project rooms and video links may hold and still be fair use. */
  FAIR_USE_BYTES?: string;
}

export interface FairUseLimits { hours: number; bytes: number }

/** How long one event keeps a room awake: Cloudflare puts an idle room with only sleeping sockets to
 *  sleep about this long after it. */
export const AWAKE_MS = 10_000;
/** A room in use tells its owner's Directory this often. */
export const REPORT_MS = 60 * 60 * 1000;

/** What a room keeps: the UTC month it is counting, its awake time in that month, when the time
 *  already counted ends, and when it last told the Directory. */
export interface Awake { month: string; ms: number; until: number; told: number }

export function fairUseLimits(env: FairUseEnv): FairUseLimits | null {
  const [hours, bytes] = [env.FAIR_USE_HOURS, env.FAIR_USE_BYTES].map((v) => (/^[1-9]\d*$/.test(v ?? "") ? Number(v) : 0));
  return hours && bytes ? { hours, bytes } : null;
}

export const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7);

/** `had` with an event at `now` counted; null when the time it covers is counted already. */
export function countAwake(had: Awake | null, now: number): Awake | null {
  if (had && now < had.until) return null;
  const month = monthOf(now);
  return { month, ms: (had?.month === month ? had.ms : 0) + AWAKE_MS, until: now + AWAKE_MS, told: had?.told ?? 0 };
}
