/** What Project details shows of the project's limit on requests from other people per agent
 * per day. */
export interface RequestCapView {
  /** null is no limit, as it is until the host sets one. */
  per_day: number | null;
  changes: number;
  can_undo: boolean;
}

export const REQUEST_CAP_MAX = 10_000;

/** The limit to save from the field and the No limit box, or why it can't be saved. An empty
 * box with No limit unticked saves nothing yet: the host is about to type the number. */
export function limitToSave(text: string, none: boolean): { per_day: number | null } | { error: string } | { wait: true } {
  if (none) return { per_day: null };
  const t = text.trim();
  if (t === "") return { wait: true };
  const n = Number(t);
  if (!/^\d+$/.test(t) || n < 1 || n > REQUEST_CAP_MAX) return { error: `Pick a number from 1 to ${REQUEST_CAP_MAX}, or No limit.` };
  return { per_day: n };
}

/** The line under the field: what applies now. */
export function capLine(v: RequestCapView): string {
  if (v.per_day === null) return "No limit: this project's agents take any number of requests from other people.";
  const n = v.per_day;
  return `Each of this project's agents on your own Claude or Codex sign-in, or run by Hermes, takes ${n} ${n === 1 ? "request" : "requests"} a day from other people. Past that, a request waits, saying why, until the next day or until you raise or turn off this limit.`;
}
