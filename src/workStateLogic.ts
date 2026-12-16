/** How far a message's ask has got, from the tasks filed for it: never from a reply alone. */
import type { Column } from "./boardLogic";

export type WorkState = "received" | "claimed" | "working" | "blocked" | "done";

export interface WorkLine {
  state: WorkState;
  /** What the message shows. */
  words: string;
  /** The evidence: which tasks say so. */
  why: string;
  /** Blocked on something only its person can do. */
  needsYou: boolean;
}

/**
 * The state of an ask whose work is the tasks `filed` (a filed epic stands for its tasks: see
 * `workOf` in `./chat`), read from those tasks' own columns and Responsible owners. Done only
 * when every one is done; Blocked when any is blocked; Working when any is in progress; Claimed
 * when an open one has a Responsible owner; else Received (filed, nobody on it yet). Null when no
 * task is filed for it, or none of them has loaded: then nothing is claimed.
 */
export function workLine(filed: readonly string[], columns: ReadonlyMap<string, Column>, owners: ReadonlyMap<string, string>, needsYou: ReadonlySet<string> = new Set()): WorkLine | null {
  const known = filed.filter((id) => columns.has(id));
  if (!known.length) return null;
  const at = (c: Column) => known.filter((id) => columns.get(id) === c);
  const list = (ids: string[]) => (ids.length > 2 ? `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}` : ids.join(" and "));
  const done = at("done");
  if (done.length === known.length) return { state: "done", words: "Done", why: `${list(done)} ${done.length === 1 ? "is" : "are"} done.`, needsYou: false };
  const blocked = at("blocked");
  if (blocked.length) {
    const waits = blocked.some((id) => needsYou.has(id));
    return { state: "blocked", words: waits ? "Blocked, needs you" : "Blocked", why: `${list(blocked)} ${blocked.length === 1 ? "is" : "are"} blocked.`, needsYou: waits };
  }
  const working = at("in_progress");
  if (working.length) {
    const who = [...new Set(working.map((id) => owners.get(id)).filter((n): n is string => !!n))];
    return { state: "working", words: who.length ? `Working: ${list(who)}` : "Working", why: `${list(working)} ${working.length === 1 ? "is" : "are"} in progress.`, needsYou: false };
  }
  // What's left: a finished task's owner isn't on the rest.
  const open = known.filter((id) => columns.get(id) !== "done");
  const claimed = open.filter((id) => owners.get(id));
  if (claimed.length) {
    const who = [...new Set(claimed.map((id) => owners.get(id)!))];
    return { state: "claimed", words: `Claimed by ${list(who)}`, why: `${list(claimed)} ${claimed.length === 1 ? "has" : "have"} a Responsible owner, not started yet.`, needsYou: false };
  }
  return { state: "received", words: "Received", why: `${list(open)} ${open.length === 1 ? "has" : "have"} nobody on ${open.length === 1 ? "it" : "them"} yet.`, needsYou: false };
}
