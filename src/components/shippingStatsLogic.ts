/** Shipping stats: for each person, the tasks they were Accountable for that shipped, by day. */

export interface ClosedTask {
  id: string;
  status: string;
  issue_type: string;
  closed_at: string | null;
  close_reason?: string | null;
}

/** Words a closing uses when the work went out: a merge, a release or a live deploy. */
const SHIPPED = /\b(merged|landed|shipped|released|published|deployed|went live|is live|live on)\b/i;
/** Closings that name a merge without shipping this task: a duplicate, a replaced, dropped or
 *  obsolete task, work that didn't go out ("not yet merged", "wasn't deployed"), or work that
 *  went out before ("already landed"), or a lesson merged into a memory whose name may itself
 *  say "merged". */
const NOT_SHIPPED = new RegExp([
  String.raw`^\s*(duplicate|superseded|obsolete|won'?t (do|fix)|wontfix|not needed|dropped)\b`,
  String.raw`\b(not|never|isn'?t|wasn'?t|hasn'?t|haven'?t|aren'?t|weren'?t|didn'?t)(\s+yet)?(\s+been)?(\s+get)?\s+(merged|shipped|shipping|deployed|released|published|live)\b`,
  String.raw`\bunmerged\b`,
  String.raw`\b(merged|folded) into\b[^.;]*\bmemor(y|ies)\b`,
  String.raw`\balready\s+(merged|landed|shipped|released|published|deployed|live)\b`,
].join("|"), "i");
/** "Merged into" or "folded into" anything but the main branch: a task, a memory or a card,
 *  which on its own ships nothing. */
const MERGED_ELSEWHERE = /\b(merged|folded)\s+into\b(?!\s+(main|master)(?![a-z]))/gi;

/** Words anywhere in a closing that say the task was given up rather than done. Matching anywhere
 *  also catches work that merely mentions one ("Removed duplicate rows"): that only leaves a day
 *  unmarked, never marks one that wasn't worked. */
const DROPPED = /\b(duplicate|superseded|obsolete|won'?t (do|fix)|wontfix|(not|no longer) needed|dropped|cancell?ed|rejected|abandoned|invalid|can(not|'?t) reproduce|already (done|fixed))\b/i;

/** How a closed task, not an epic, ended: "shipped" when its closing says it went out; "quiet"
 *  when it names no merge, release or deploy at all (often a bare "Closed") and wasn't given up,
 *  so it may have shipped but the closing can't tell; otherwise null, as for anything not closed. */
export function closing(b: ClosedTask): "shipped" | "quiet" | null {
  if (b.status !== "closed" || b.issue_type === "epic" || !b.closed_at) return null;
  // One apostrophe for every pattern: "Wasn’t deployed" reads as "Wasn't deployed".
  const why = (b.close_reason ?? "").replace(/’/g, "'");
  if (SHIPPED.test(why.replace(MERGED_ELSEWHERE, " ")) && !NOT_SHIPPED.test(why)) return "shipped";
  // A closing that names a merge, even one elsewhere or one that didn't happen, says what became
  // of it, and DROPPED says it was given up: neither is quiet.
  return SHIPPED.test(why) || DROPPED.test(why) ? null : "quiet";
}

/** A closed task, not an epic, whose closing says it went out. */
export const shippedWork = (b: ClosedTask) => closing(b) === "shipped";

const pad = (n: number) => String(n).padStart(2, "0");
/** A date's local day, as YYYY-MM-DD. */
export const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** `count` whole weeks, Sunday to Saturday, the last holding `today`: each week's seven day keys. */
export function weeksEnding(today: Date, count: number): string[][] {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay() - 7 * (count - 1));
  return Array.from({ length: count }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => dayKey(new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + d))));
}

export interface PersonShipped {
  name: string;
  total: number;
  /** Day key → tasks shipped that day; days with none are absent. */
  days: Map<string, number>;
  /** The most shipped on any one day shown. */
  busiest: number;
  /** Tasks closed quietly over the days shown, by day key as `days` is, and in all. */
  closed: Map<string, number>;
  closedTotal: number;
}

/** Each person's shipped tasks over `days` (day keys, oldest first), most shipped first. Everyone
 *  in `people` is listed, with none when they shipped none; so is anyone else a task names. */
export function shippedBy<T extends ClosedTask>(
  beads: readonly T[],
  accountable: (b: T) => string,
  days: readonly string[],
  people: readonly string[],
): PersonShipped[] {
  const shown = new Set(days);
  const out: PersonShipped[] = [];
  const of = (name: string) => {
    let p = out.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!p) out.push((p = { name, total: 0, days: new Map(), busiest: 0, closed: new Map(), closedTotal: 0 }));
    return p;
  };
  for (const name of people) of(name);
  for (const b of beads) {
    const how = closing(b);
    if (!how) continue;
    const at = new Date(b.closed_at!);
    if (Number.isNaN(at.getTime())) continue;
    const day = dayKey(at);
    if (!shown.has(day)) continue;
    const p = of(accountable(b));
    if (how === "quiet") {
      p.closed.set(day, (p.closed.get(day) ?? 0) + 1);
      p.closedTotal += 1;
      continue;
    }
    const n = (p.days.get(day) ?? 0) + 1;
    p.days.set(day, n);
    p.total += 1;
    p.busiest = Math.max(p.busiest, n);
  }
  return out.map((p, i) => ({ p, i })).sort((a, b) => b.p.total - a.p.total || a.i - b.i).map(({ p }) => p);
}

/** A day's shade, 0 for none and 1 to 4 up to the person's busiest day. */
export const level = (count: number, busiest: number) => (count <= 0 || busiest <= 0 ? 0 : Math.min(4, Math.ceil((count / busiest) * 4)));

/** A person's agent sessions, as the host's Mac reads them: each one's start time and messages. */
export type AgentSession = readonly [start: string, messages: number];

/** Agent sessions over `days` (day keys), by the local day each one started. */
export function sessionsByDay(sessions: readonly AgentSession[], days: readonly string[]): { days: Map<string, number>; total: number } {
  const shown = new Set(days);
  const byDay = new Map<string, number>();
  let total = 0;
  for (const [start] of sessions) {
    const at = new Date(start);
    if (Number.isNaN(at.getTime())) continue;
    const day = dayKey(at);
    if (!shown.has(day)) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
    total++;
  }
  return { days: byDay, total };
}
