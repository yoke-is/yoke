// Which of an agent's questions were about something a task needed from the person, now that the task
// needs nothing. Losing the needs-you label doesn't settle a question by itself: an agent can take it
// off while it words the same ask again. A question is only taken as over when it names one task and no
// other, in its opening paragraph, came while Yoke itself saw that task labelled needs-you, the label
// then stayed off, and no question about the task that came in the meantime still waits.
import { answeredIn } from "./answeredAsks";
import { beadIdsIn } from "./boardLogic";
import { browserStore } from "./mentionMarksLogic";
import { namesBead, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";

interface Seen {
  /** Each task that needs the person, or stopped a moment ago: from when on a question may be about
   *  that, when Yoke last saw that it does, and since when that it doesn't. */
  needs: Record<string, [from: number, to: number, off?: number]>;
  /** Each stretch Yoke saw a task need them that has ended, newest first, and when that was taken as
   *  final: 0 while the task still needs them, for one that ended only because Yoke stopped reading. */
  over: [id: string, from: number, to: number, final: number][];
  /** When the newest read taken began, and the first of those since Yoke last stopped reading. */
  at?: number;
  since?: number;
}

/** Stretches kept for each project, of those final and of those not yet. */
const KEEP = 1000;
/** And for each task: each time Yoke is closed or hidden for long ends one for every task that needs the
 *  person, and those of one task mustn't push out another's. */
const KEEP_EACH = 50;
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

/** `over` less what is too much to keep: a task's shortest stretches, which are least likely to hold a
 *  question, then the oldest of any task. */
function trimmed(over: Seen["over"]): Seen["over"] {
  const each = new Map<string, Seen["over"]>();
  for (const o of over) each.set(o[0], [...(each.get(o[0]) ?? []), o]);
  const short = new Set([...each.values()].flatMap((own) => own.sort((a, b) => b[2] - b[1] - (a[2] - a[1])).slice(KEEP_EACH)));
  const kept = { final: 0, open: 0 };
  return over.filter((o) => !short.has(o) && ++kept[o[3] ? "final" : "open"] <= KEEP);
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
  // Closed or hidden, Yoke reads nothing. After longer than a label must stay off, one may have gone, and
  // come back for something else, unseen: what was seen before and after is never joined into one stretch.
  const missed = began - (was.at ?? -Infinity) > NEAR_MS;
  const since = missed ? began : was.since ?? began;
  const now: Seen = { needs: { ...was.needs }, over: was.over, at: began, since };
  const end = (id: string, from: number, to: number, final: number) => {
    // A single read after a gap covers no question.
    if (to > from) now.over = [[id, from, to, final], ...now.over];
  };
  for (const id of needs) {
    const had = was.needs[id];
    if (had && missed) end(id, had[0], had[1], 0);
    now.needs[id] = [had && !missed ? had[0] : Math.max(since, began - NEAR_MS), began];
  }
  for (const [id, [from, to, wentOff]] of Object.entries(was.needs)) {
    if (needs.has(id)) continue;
    const off = missed ? began : wentOff ?? began;
    now.needs[id] = [from, to, off];
    if (began - off < NEAR_MS) continue;
    delete now.needs[id];
    now.over = now.over.map((o) => (o[0] === id && !o[3] ? [id, o[1], o[2], began] : o));
    end(id, from, to, began);
  }
  if (now.over !== was.over) now.over = trimmed(now.over);
  const same = Object.keys(now.needs).join() === Object.keys(was.needs).join();
  if (!same) changed(project);
  // The time a label went off is saved, and cleared, at once: a stale one would settle a question after a restart.
  const timed = (s: Seen) => Object.values(s.needs).map(([, , off]) => off).join();
  if (!same || timed(now) !== timed(was) || (Object.keys(now.needs).length && began - (savedAt.get(project) ?? 0) >= SAVE_MS)) save(project, now, began);
  else seen.set(project, now);
  return taskAsksVersion(project) !== before;
}

/** Forget the project's tasks, when it moves to another tracker: that settles nothing. */
export function dropTaskAsks(project: string) {
  known.delete(project);
  save(project, { needs: {}, over: [] }, 0);
  changed(project);
}

const opens = (e: ChatEvent, task: string) => "text" in e && namesBead(stripMarkers(e.text ?? "").split(/\n[ \t]*\n/)[0], task);

/** The task whose need the question `e` was about, once it has stopped needing the person, and when
 *  that became final. While it needs them again there is none: the label may be back for that same
 *  question. */
function endedNeed(project: string, e: ChatEvent): { task: string; final: number } | null {
  if (e.type !== "reply" && e.type !== "posted") return null;
  const { needs, over: ended } = seenIn(project);
  const over = ended.filter(([id, from, to]) => !(id in needs) && e.at >= from && e.at <= to);
  const found = over.find(([id]) => opens(e, id));
  return found && beadIdsIn(stripMarkers(e.text), known.get(project) ?? []).join() === found[0] ? { task: found[0], final: found[3] } : null;
}

/** Of `asks`, all the questions that wait on someone in `project`, those still asked of them. */
export function stillAsked(project: string, asks: readonly ChatEvent[]): ChatEvent[] {
  const ended = new Map(asks.map((e) => [e, endedNeed(project, e)]));
  const open = asks.filter((e) => !ended.get(e));
  return asks.filter((e) => {
    const need = ended.get(e);
    return !need || open.some((o) => o.at >= e.at && o.at <= need.final && opens(o, need.task));
  });
}

/** `waitingAsks` in `project`, less those the viewer marked answered and those whose task no longer needs
 *  the person. */
export const openAsksIn = (project: string, events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ChatEvent[] =>
  stillAsked(project, waitingAsks(events, viewer, reachable, answeredIn(viewer, project)));

/** For tests: as if Yoke just opened. */
export function forgetTaskAsks() {
  seen.clear();
  savedAt.clear();
  known.clear();
}
