// Which Urgent tasks may be listed as quiet, and what the Inbox says about them. The Rust core
// (src-tauri/src/urgent.rs) decides which have been quiet, and saves the list and the answers.
import { claimableNow, isEpic, type Bead } from "./boardLogic";
import { spelled } from "./spelledName";

/** A list is offered when more tasks than this are Urgent (`MANY` in urgent.rs). */
export const MANY_URGENT = 10;

export interface UrgentRow { id: string; assignee: string | null; quiet_since: number }
export type UrgentOutcome = "lowered" | "unsure" | "left" | "gone" | "restoring" | "restored";
export interface UrgentAnswer {
  id: number;
  kind: "lowered" | "kept";
  at: number;
  rows: UrgentRow[];
  /** What became of each task lowered; empty when they were kept. */
  tasks: Record<string, UrgentOutcome>;
}
export interface UrgentView { urgent: number; rows: UrgentRow[]; answers: UrgentAnswer[] }

const deferred = (b: Bead, now: number) => Date.parse(b.defer_until ?? "") > now;

/** The open tasks marked Urgent, as urgent.rs counts them. */
export const urgentTasks = (beads: readonly Bead[], now = Date.now()): Bead[] =>
  beads.filter((b) => b.priority === 0 && b.status !== "closed" && !isEpic(b) && !deferred(b, now));

/** The Urgent tasks that wait on nothing: an agent could claim them now, or could if nobody had
 *  them. One that waits on a person, another task or a hold is quiet for that reason, so it isn't
 *  listed. */
export function mayBeListed(beads: readonly Bead[], now = Date.now()): string[] {
  const byId = new Map(beads.map((b) => [b.id, b]));
  return urgentTasks(beads, now)
    .filter((b) => (b.status === "open" || b.status === "in_progress") && claimableNow({ ...b, status: "open", assignee: null }, byId, now))
    .map((b) => b.id);
}

/** The listed rows that still hold by the tasks as last read; none once few enough are Urgent. */
export function standing(rows: readonly UrgentRow[], beads: readonly Bead[], now = Date.now()): UrgentRow[] {
  if (urgentTasks(beads, now).length <= MANY_URGENT) return [];
  const may = new Set(mayBeListed(beads, now));
  const owner = new Map(beads.map((b) => [b.id, b.assignee?.trim() || null]));
  return rows.filter((r) => may.has(r.id) && owner.get(r.id) === r.assignee);
}

export const tasksWord = (n: number) => `${n} task${n === 1 ? "" : "s"}`;

/** Why a row is listed: only what is known of it. */
export function rowWhy(row: UrgentRow, now = Date.now()): string {
  const days = Math.max(1, Math.floor((now - row.quiet_since) / 86_400_000));
  const who = row.assignee ? `Assigned to ${spelled(row.assignee)}` : "Nobody has claimed it";
  return `${who}; no edit or comment for ${days === 1 ? "a day" : `${days} days`}`;
}

/** What an answer did, a sentence for each part, and whether there is anything to undo. */
export function answerWords(a: UrgentAnswer): { words: string; unsure: string[]; undo: boolean } {
  if (a.kind === "kept") return { words: `You kept ${tasksWord(a.rows.length)} Urgent. This Mac won't list ${a.rows.length === 1 ? "it" : "them"} again for 7 days.`, unsure: [], undo: true };
  const of = (o: UrgentOutcome) => Object.keys(a.tasks).filter((id) => a.tasks[id] === o);
  const [lowered, left, gone, restored] = [of("lowered"), of("left"), of("gone"), of("restored")];
  const unsure = [...of("unsure"), ...of("restoring")];
  const words = [
    lowered.length ? `You lowered ${tasksWord(lowered.length)} from Urgent to High.` : "",
    restored.length ? `${tasksWord(restored.length)} ${restored.length === 1 ? "is" : "are"} Urgent again${lowered.length ? "; press Undo for the rest" : ""}.` : "",
    left.length ? `${tasksWord(left.length)} ${left.length === 1 ? "was" : "were"} left as ${left.length === 1 ? "it is" : "they are"}, having changed since.` : "",
    gone.length ? `${tasksWord(gone.length)} ${gone.length === 1 ? "was" : "were"} deleted from the tracker, not by Yoke.` : "",
    unsure.length ? "Yoke couldn't check whether the last change to these went through, and will look again:" : "",
  ].filter(Boolean).join(" ");
  return { words, unsure, undo: lowered.length + unsure.length > 0 };
}

/** Whether the core still has to find out what a change did. */
export const inDoubt = (view: UrgentView | null | undefined): boolean =>
  !!view?.answers.some((a) => Object.values(a.tasks).some((o) => o === "unsure" || o === "restoring"));
