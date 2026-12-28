// Which of an agent's questions were about something a task needed from the person, now that the task
// needs nothing. Losing the needs-you label doesn't settle a question by itself: an agent can take it
// off while it words the same ask again. A question is only taken as over when it names one task and no
// other, in its opening paragraph, came while Yoke itself saw that task labelled needs-you, the label
// has stayed off since, and no later question that names the task still waits.
import { beadIdsIn } from "./boardLogic";
import { browserStore } from "./mentionMarksLogic";
import { namesBead, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";

interface Seen {
  /** Each task that needs the person, or stopped a moment ago: from when to when Yoke saw that it did. */
  needs: Record<string, [from: number, to: number]>;
  /** Each time a task needed them and then stopped for good, newest first. */
  over: [id: string, from: number, to: number][];
}

const KEEP = 200;
/** How often an unchanged list's time is saved. */
const SAVE_MS = 60_000;
/** An agent often asks just before it labels the task, and asks again just after it takes the label off. */
const NEAR_MS = 2 * 60_000;
const seen = new Map<string, Seen>();
const savedAt = new Map<string, number>();
/** Every task of each project, to tell when a question names another one too. */
const known = new Map<string, readonly string[]>();
const versions = new Map<string, number>();
const key = (project: string) => `yoke.task-asks.${project}`;

/** Changes when `stillAsked` could answer differently for the same questions. */
export const taskAsksVersion = (project: string): number => versions.get(project) ?? 0;
const changed = (project: string) => void versions.set(project, taskAsksVersion(project) + 1);

function seenIn(project: string): Seen {
  const had = seen.get(project);
  if (had) return had;
  let s: Seen = { needs: {}, over: [] };
  try {
    const saved = JSON.parse(browserStore().getItem(key(project)) ?? "null") as Seen | null;
    if (saved && saved.needs && typeof saved.needs === "object" && Array.isArray(saved.over)) s = saved;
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
 *  started, since a label can go while a slow read is on its way. True if a question may now be over,
 *  or wait again. */
export function noteNeeds(project: string, needs: ReadonlySet<string>, ids: readonly string[], began: number): boolean {
  const before = taskAsksVersion(project);
  const knew = known.get(project);
  known.set(project, ids);
  if (knew?.length !== ids.length || knew.some((id, i) => id !== ids[i])) changed(project);
  const was = seenIn(project);
  const now: Seen = { needs: { ...was.needs }, over: was.over };
  for (const id of needs) now.needs[id] = [was.needs[id]?.[0] ?? began, began];
  for (const [id, [from, to]] of Object.entries(was.needs)) {
    if (needs.has(id) || began - to < NEAR_MS) continue;
    delete now.needs[id];
    now.over = [[id, from, to] as Seen["over"][number], ...now.over].slice(0, KEEP);
  }
  const same = Object.keys(now.needs).join() === Object.keys(was.needs).join();
  if (!same) changed(project);
  if (!same || (needs.size && began - (savedAt.get(project) ?? 0) >= SAVE_MS)) save(project, now, began);
  else seen.set(project, now);
  return taskAsksVersion(project) !== before;
}

/** Forget the project's tasks, when it moves to another tracker: that settles nothing. */
export function dropTaskAsks(project: string) {
  known.delete(project);
  save(project, { needs: {}, over: [] }, 0);
  changed(project);
}

/** The task whose need the question `e` was about, once it has stopped needing the person. While it
 *  needs them again there is none: the label may be back for that same question. */
function endedNeed(project: string, e: ChatEvent): string | null {
  if (e.type !== "reply" && e.type !== "posted") return null;
  const { needs, over: ended } = seenIn(project);
  const over = ended.filter(([id, from, to]) => !(id in needs) && e.at >= from - NEAR_MS && e.at <= to);
  if (!over.length) return null;
  const text = stripMarkers(e.text);
  const opening = text.split(/\n[ \t]*\n/)[0];
  const task = over.find(([id]) => namesBead(opening, id))?.[0];
  return task !== undefined && beadIdsIn(text, known.get(project) ?? []).join() === task ? task : null;
}

/** Of `asks`, all the questions that wait on someone in `project`, those still asked of them. */
export function stillAsked(project: string, asks: readonly ChatEvent[]): ChatEvent[] {
  const ended = new Map(asks.map((e) => [e, endedNeed(project, e)]));
  const open = asks.filter((e) => !ended.get(e));
  return asks.filter((e) => {
    const task = ended.get(e);
    return !task || open.some((o) => "text" in o && o.at >= e.at && namesBead(stripMarkers(o.text ?? ""), task));
  });
}

/** `waitingAsks` in `project`, less those whose task no longer needs the person. */
export const openAsksIn = (project: string, events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ChatEvent[] =>
  stillAsked(project, waitingAsks(events, viewer, reachable));

/** For tests: as if Yoke just opened. */
export function forgetTaskAsks() {
  seen.clear();
  savedAt.clear();
  known.clear();
}
