// Fair use of yoke.is: sharing projects is free, and someone who hosts far more than most gets a
// note by email, one note a month per limit. Nothing is ever refused or slowed for it. Each project room counts the time it was
// awake and tells its owner's Directory, which adds up their rooms. A relay without both limits set
// counts nothing and sends nothing.

export interface FairUseEnv {
  /** Hours a month one person's project rooms may be awake, added up, before the note. */
  FAIR_USE_HOURS?: string;
  /** Bytes one person's project rooms and video links may hold before the note. */
  FAIR_USE_BYTES?: string;
}

export type FairUseLimit = "hours" | "storage";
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

const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });
/** What was used, rounded down to `step`; "just over" the limit when that still reads as the limit. */
const used = (n: number, limit: number, step: number) => {
  const shown = Math.floor(n / step) * step;
  return shown > limit ? `about ${amount(shown)}` : `just over ${amount(limit)}`;
};

/** The note: what went over, and that nothing stops. */
export function fairUseMail(over: FairUseLimit[], use: { ms: number; bytes: number }, limits: FairUseLimits) {
  const lines = over.map((l) => l === "hours"
    ? `- Your shared projects have been active for ${used(use.ms / 3_600_000, limits.hours, 1)} hours this month, added up. Fair use is ${amount(limits.hours)}.`
    : `- Your shared projects hold ${used(use.bytes / 1e9, limits.bytes / 1e9, 0.1)} GB. Fair use is ${amount(limits.bytes / 1e9)} GB.`);
  return {
    subject: "Your shared projects on Yoke are past fair use",
    text:
      `Sharing projects on yoke.is is free, and it stays free. This is only a note that yours use more than most:\n\n` +
      `${lines.join("\n")}\n\n` +
      `Nothing stops, and there is nothing to pay. If you have shared projects you no longer use, you can stop sharing them in Yoke.\n`,
  };
}
