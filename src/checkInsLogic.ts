// What a check-in says and how long it holds. A check-in: someone used Yoke with the project in
// front of them. It isn't a message read, nor being free to work, and none known isn't being away.
import { ago } from "./agoLogic";

/** The host's answer, in seconds since each check-in; someone it leaves out has none it knows. */
export interface Ages {
  host: number | null;
  people: Record<string, number>;
}

/** The answer, and when this window got it. */
export interface Read { ages: Ages; at: number }

/** A check-in goes at most this often for each project. */
export const SEND_MS = 60_000;
/** One that didn't reach the host's app may go again this soon. */
export const RETRY_MS = 5_000;
/** How often People asks again while it is open. */
export const READ_MS = 30_000;
/** Past this an answer is too old to say who is here: the asks since have failed. */
const ANSWER_MS = 120_000;
/** A check-in stands out this long. */
const RECENT_MS = 5 * 60_000;
/** The host's app forgets one after this. */
const KEPT_MS = 60 * 60_000;

export const UNKNOWN = "No recent check-in known";

const isAge = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The host's answer as this window can use it: an age that isn't one is left out. */
export function agesOf(v: unknown): Ages | null {
  const said = v as Partial<Ages> | null;
  if (!said || typeof said !== "object" || !said.people || typeof said.people !== "object") return null;
  return { host: isAge(said.host) ? said.host : null, people: Object.fromEntries(Object.entries(said.people).filter(([, age]) => isAge(age))) };
}

/** What to say at `now` of the member with this id, or of the host. */
export function checkedIn(read: Read | null, who: "host" | { member: string }, now: number): { words: string; recent: boolean } {
  const held = read ? now - read.at : -1;
  const ages = held >= 0 && held < ANSWER_MS ? read!.ages : null;
  const age = who === "host" ? ages?.host : ages && Object.hasOwn(ages.people, who.member) ? ages.people[who.member] : null;
  const ms = age == null ? KEPT_MS : age * 1000 + held;
  return ms < KEPT_MS ? { words: `Checked in ${ago(ms)}`, recent: ms < RECENT_MS } : { words: UNKNOWN, recent: false };
}
