/** One project's limits on requests from other people per agent per day, as `request_cap.rs` keeps
 * them. A limit that's missing or null is no limit, as each is until the host sets one. */
export interface RequestLimits {
  /** Everyone together: only where it was saved before each role had its own. */
  per_day?: number | null;
  admins?: number | null;
  leads?: number | null;
  collaborators?: number | null;
}
export type LimitKey = keyof RequestLimits;

/** What Settings shows of a project's limits. */
export interface RequestCapView {
  limit: RequestLimits;
  changes: number;
  can_undo: boolean;
}

export const REQUEST_CAP_MAX = 10_000;

/** The boxes to offer, `per_day` only while one is saved. */
export const LIMITS: readonly { key: LimitKey; name: string; who: string }[] = [
  { key: "admins", name: "Admins", who: "Admins" },
  { key: "leads", name: "Team leads", who: "Team leads" },
  { key: "collaborators", name: "Collaborators", who: "Collaborators" },
  { key: "per_day", name: "Everyone together", who: "everyone together" },
];

/** The limit to save from a box, null for an empty one, or why it can't be saved. */
export function limitToSave(text: string): { value: number | null } | { error: string } {
  const t = text.trim();
  if (t === "") return { value: null };
  const n = Number(t);
  if (!/^\d+$/.test(t) || n < 1 || n > REQUEST_CAP_MAX) return { error: `Pick a number from 1 to ${REQUEST_CAP_MAX}, or leave it empty for no limit.` };
  return { value: n };
}

/** What a saved change did, in a line. */
export function savedLine(who: string, value: number | null): string {
  return value === null ? `Saved: no limit for ${who}.` : `Saved: ${value} a day for ${who}.`;
}
