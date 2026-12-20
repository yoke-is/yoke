/** How far a message's ask has got, from the tasks filed for it: never from a reply alone. */
import { needsYou, type Bead, type Column } from "./boardLogic";

export type WorkState = "received" | "assigned" | "working" | "blocked" | "done";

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
 * `workOf`), read from those tasks' own columns and Responsible owners. Done only
 * when every one is done; Blocked when any is blocked; Working when any is in progress; Assigned
 * when an open one has a Responsible owner; else Received (filed, nobody on it yet). Null when no
 * task is filed for it, or none of them has loaded: then nothing is claimed.
 */
export function workLine(
  filed: readonly string[],
  columns: ReadonlyMap<string, Column>,
  owners: ReadonlyMap<string, string>,
  waiting: ReadonlySet<string> = new Set(),
  label: (id: string) => string = (id) => id,
): WorkLine | null {
  const known = filed.filter((id) => columns.has(id));
  if (!known.length) return null;
  const at = (c: Column) => known.filter((id) => columns.get(id) === c);
  const names = (xs: string[]) => (xs.length > 2 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs.join(" and "));
  const list = (ids: string[]) => names(ids.map(label));
  const done = at("done");
  if (done.length === known.length) return { state: "done", words: "Done", why: `${list(done)} ${done.length === 1 ? "is" : "are"} done.`, needsYou: false };
  const blocked = at("blocked");
  if (blocked.length) {
    const mine = blocked.filter((id) => waiting.has(id));
    if (mine.length) return { state: "blocked", words: "Blocked, needs you", why: `${list(mine)} ${mine.length === 1 ? "needs" : "need"} you.`, needsYou: true };
    return { state: "blocked", words: "Blocked", why: `${list(blocked)} ${blocked.length === 1 ? "is" : "are"} blocked.`, needsYou: false };
  }
  const working = at("in_progress");
  if (working.length) {
    const who = [...new Set(working.map((id) => owners.get(id)).filter((n): n is string => !!n))];
    return { state: "working", words: who.length ? `Working: ${names(who)}` : "Working", why: `${list(working)} ${working.length === 1 ? "is" : "are"} in progress.`, needsYou: false };
  }
  // What's left: a finished task's owner isn't on the rest.
  const open = known.filter((id) => columns.get(id) !== "done");
  const claimed = open.filter((id) => owners.get(id));
  if (claimed.length) {
    const who = [...new Set(claimed.map((id) => owners.get(id)!))];
    return { state: "assigned", words: `Assigned to ${names(who)}`, why: `${list(claimed)} ${claimed.length === 1 ? "is" : "are"} assigned but not started.`, needsYou: false };
  }
  return { state: "received", words: "Received", why: `${list(open)} ${open.length === 1 ? "has" : "have"} nobody on ${open.length === 1 ? "it" : "them"} yet.`, needsYou: false };
}

/** For each message that beads cite, the tasks whose state is its work's: a cited task; a closed
 *  epic itself (it's done); an open epic's tasks, through any epics under it, and the epic too when
 *  it has none or is held itself. As on the Board, an epic whose tasks are all done is done unless
 *  it waits on its person. */
export function workOf(beads: readonly Bead[], filed: ReadonlyMap<string, string[]>, columns: ReadonlyMap<string, Column>): Map<string, string[]> {
  const kids = new Map<string, string[]>();
  for (const b of beads) if (b.parent) kids.set(b.parent, [...(kids.get(b.parent) ?? []), b.id]);
  const byId = new Map(beads.map((b) => [b.id, b]));
  const expand = (id: string, seen: Set<string>): string[] => {
    const e = byId.get(id);
    // `seen` only guards against epics that parent each other.
    if (e?.issue_type !== "epic" || columns.get(id) === "done" || seen.has(id)) return [id];
    seen.add(id);
    const under = (kids.get(id) ?? []).flatMap((k) => expand(k, seen));
    if (!under.length) return [id];
    if (under.every((k) => columns.get(k) === "done")) return needsYou(e) ? [...under, id] : under;
    return columns.get(id) === "blocked" ? [...under, id] : under;
  };
  const out = new Map<string, string[]>();
  for (const [msg, ids] of filed) out.set(msg, [...new Set(ids.flatMap((id) => expand(id, new Set())))]);
  return out;
}
