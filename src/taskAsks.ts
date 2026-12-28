// Which of an agent's questions were about something a task needed from the person, now that the task
// needs nothing. A question is only taken as over when it names one task and no other, in its opening
// paragraph, and came while Yoke itself saw that task labelled needs-you. A task named in passing, or
// a question from before or after, goes on waiting.
import { beadIdsIn } from "./boardLogic";
import { browserStore } from "./mentionMarksLogic";
import { namesBead, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";

interface Seen {
  /** Each task that needs the person now, and when Yoke first saw it. */
  needs: Record<string, number>;
  /** When the last read of the tasks began. */
  at: number;
  /** Each time a task needed them and stopped, from when to when Yoke saw that it did, newest first. */
  over: [id: string, from: number, to: number][];
}

const KEEP = 200;
/** How often an unchanged list's time is saved. */
const SAVE_MS = 60_000;
/** An agent often asks just before it labels the task, and Yoke reads the label later still. */
const BEFORE_MS = 2 * 60_000;
const seen = new Map<string, Seen>();
const savedAt = new Map<string, number>();
/** Every task of each project, to tell when a question names another one too. */
const known = new Map<string, readonly string[]>();
const key = (project: string) => `yoke.task-asks.${project}`;

function seenIn(project: string): Seen {
  const had = seen.get(project);
  if (had) return had;
  let s: Seen = { needs: {}, at: 0, over: [] };
  try {
    const saved = JSON.parse(browserStore().getItem(key(project)) ?? "null") as Seen | null;
    if (saved && typeof saved.at === "number" && saved.needs && typeof saved.needs === "object" && Array.isArray(saved.over)) s = saved;
  } catch { /* Unreadable: start again. */ }
  seen.set(project, s);
  return s;
}

function save(project: string, s: Seen, now: number) {
  seen.set(project, s);
  savedAt.set(project, now);
  try {
    browserStore().setItem(key(project), JSON.stringify(s));
  } catch { /* Kept for this session only. */ }
}

/** Take a read of the project's tasks, `ids`, and of those that need the person. `began`: when it
 *  started, since a label can go while a slow read is on its way. */
export function noteNeeds(project: string, needs: ReadonlySet<string>, ids: readonly string[], began: number) {
  known.set(project, ids);
  const was = seenIn(project);
  const gone = Object.keys(was.needs).filter((id) => !needs.has(id));
  if (!gone.length && needs.size === Object.keys(was.needs).length) {
    was.at = began;
    if (needs.size && began - (savedAt.get(project) ?? 0) >= SAVE_MS) save(project, was, began);
    return;
  }
  const over = [...gone.map((id): Seen["over"][number] => [id, was.needs[id], was.at]), ...was.over].slice(0, KEEP);
  save(project, { needs: Object.fromEntries([...needs].map((id) => [id, was.needs[id] ?? began])), at: began, over }, began);
}

/** Forget the project's tasks, when it moves to another tracker: that settles nothing. */
export function dropTaskAsks(project: string) {
  known.delete(project);
  save(project, { needs: {}, at: 0, over: [] }, 0);
}

/** Whether the agent's question `e` was about what a task needed from the person, which it no longer
 *  does. While the task needs them again it isn't over: the label may be back for that same question. */
export function taskAskOver(project: string, e: ChatEvent): boolean {
  if (e.type !== "reply" && e.type !== "posted") return false;
  const { needs, over: ended } = seenIn(project);
  const over = ended.filter(([id, from, to]) => !(id in needs) && e.at >= from - BEFORE_MS && e.at <= to);
  if (!over.length) return false;
  const text = stripMarkers(e.text);
  const opening = text.split(/\n[ \t]*\n/)[0];
  const task = over.find(([id]) => namesBead(opening, id))?.[0];
  return task !== undefined && beadIdsIn(text, known.get(project) ?? []).join() === task;
}

/** Changes when `taskAskOver` could answer differently. */
export const taskAsksVersion = (project: string): string => JSON.stringify([seenIn(project).over, Object.keys(seenIn(project).needs), known.has(project)]);

/** `waitingAsks` in `project`, less those whose task no longer needs the person. */
export const openAsksIn = (project: string, events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ChatEvent[] =>
  waitingAsks(events, viewer, reachable).filter((e) => !taskAskOver(project, e));

/** For tests: as if Yoke just opened. */
export function forgetTaskAsks() {
  seen.clear();
  savedAt.clear();
  known.clear();
}
