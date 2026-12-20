/** What Settings shows of the limit on requests from other people per agent per day. */
export interface RequestCapView {
  /** null is Off: no limit. */
  per_day: number | null;
  changes: number;
  can_undo: boolean;
}

export const REQUEST_CAP_MAX = 10_000;
/** The limit when the host never picked one, as request_cap.rs has it. */
export const REQUEST_CAP_DEFAULT = 50;

/** The limit to save from the field and the Off box, or why it can't be saved. */
export function limitToSave(text: string, off: boolean): { per_day: number | null } | { error: string } {
  if (off) return { per_day: null };
  const t = text.trim();
  const n = Number(t);
  if (!/^\d+$/.test(t) || n < 1 || n > REQUEST_CAP_MAX) return { error: `Pick a number from 1 to ${REQUEST_CAP_MAX}, or Off.` };
  return { per_day: n };
}

/** The line under the field: what applies now. */
export function capLine(v: RequestCapView): string {
  if (v.per_day === null) return "Off: agents on your own Claude or Codex sign-in take any number of requests from other people.";
  const n = v.per_day;
  return `Each agent on your own Claude or Codex sign-in takes ${n} ${n === 1 ? "request" : "requests"} a day from other people. Past that, a request waits, saying why, until the next day or until you raise this.`;
}
