// How long since an in-progress task last moved, and the Board filter for ones that haven't.

import type { Bead } from "./boardLogic";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** When the task last moved: bd's `updated_at` (status, assignee, labels and other fields),
 *  or its newest comment when that is later, since a comment leaves `updated_at` alone. */
export function lastMoved(b: Bead, lastComment?: string | null): number | null {
  const times = [b.updated_at, lastComment].map((t) => (t ? Date.parse(t) : NaN)).filter((t) => !Number.isNaN(t));
  return times.length ? Math.max(...times) : null;
}

const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"} ago`;

/** "Last update 17 seconds ago", "… 21 minutes ago", "… 3 hours ago", "… 2 days ago". */
export function lastUpdateText(ms: number): string {
  const since = Math.max(0, ms);
  if (since < MINUTE) return `Last update ${unit(Math.floor(since / SECOND), "second")}`;
  if (since < HOUR) return `Last update ${unit(Math.floor(since / MINUTE), "minute")}`;
  if (since < DAY) return `Last update ${unit(Math.floor(since / HOUR), "hour")}`;
  return `Last update ${unit(Math.floor(since / DAY), "day")}`;
}

/** The "Not updated in" choices; `custom` takes the amount and unit the person types. */
export const STALE_CHOICES = [
  { key: "any", label: "Any time", ms: 0 },
  { key: "hour", label: "Over 1 hour", ms: HOUR },
  { key: "day", label: "Over 1 day", ms: DAY },
  { key: "week", label: "Over 1 week", ms: 7 * DAY },
  { key: "custom", label: "Over…", ms: 0 },
] as const;

export type StaleKey = (typeof STALE_CHOICES)[number]["key"];

export const STALE_UNITS = [
  { key: "minutes", ms: MINUTE },
  { key: "hours", ms: HOUR },
  { key: "days", ms: DAY },
] as const;

export type StaleUnit = (typeof STALE_UNITS)[number]["key"];

export interface StaleFilter {
  key: StaleKey;
  /** For `custom`: how many of `unit`. */
  amount?: number;
  unit?: StaleUnit;
}

/** How long a task must have gone unchanged to show, in ms; null shows every task. */
export function staleAfter(f: StaleFilter): number | null {
  if (f.key === "custom") {
    const per = STALE_UNITS.find((u) => u.key === f.unit)?.ms;
    const amount = f.amount ?? NaN;
    return per && Number.isInteger(amount) && amount >= 1 ? amount * per : null;
  }
  const ms = STALE_CHOICES.find((c) => c.key === f.key)?.ms ?? 0;
  return ms > 0 ? ms : null;
}

/** Whether the filter keeps a task last moved at `moved`. One with no time at all is kept:
 *  nothing says it moved, so it may be stuck. */
export function keptByStale(moved: number | null, now: number, f: StaleFilter): boolean {
  const after = staleAfter(f);
  if (after === null || moved === null) return true;
  return now - moved > after;
}

/** The filter as saved, or "any time" for anything else. */
export function readStaleFilter(raw: unknown): StaleFilter {
  const v = raw as Partial<StaleFilter> | null;
  if (!v || !STALE_CHOICES.some((c) => c.key === v.key)) return { key: "any" };
  if (v.key !== "custom") return { key: v.key! };
  const unitKey = STALE_UNITS.some((u) => u.key === v.unit) ? v.unit! : "hours";
  const amount = Number.isInteger(v.amount) && v.amount! >= 1 ? v.amount! : 1;
  return { key: "custom", amount, unit: unitKey };
}
