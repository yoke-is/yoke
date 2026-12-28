// Which of an agent's questions were over a task that has since stopped needing the person: the task
// was labelled needs-you after the question came, and no longer is. Only what Yoke saw itself counts,
// so a question about a task never seen needing them goes on waiting.
import { browserStore } from "./mentionMarksLogic";
import { namesBead, stripMarkers, waitingAsks, type Author, type ChatEvent } from "./thread";

interface Seen {
  /** The tasks that need the person now. */
  needs: string[];
  /** When Yoke last read that list. */
  at: number;
  /** Tasks that stopped needing them, and when Yoke last saw each still need them. */
  over: Record<string, number>;
}

const KEEP = 200;
/** How often an unchanged list's time is saved. */
const SAVE_MS = 60_000;
const seen = new Map<string, Seen>();
const savedAt = new Map<string, number>();
const key = (project: string) => `yoke.task-asks.${project}`;

function seenIn(project: string): Seen {
  const had = seen.get(project);
  if (had) return had;
  let s: Seen = { needs: [], at: 0, over: {} };
  try {
    const saved = JSON.parse(browserStore().getItem(key(project)) ?? "null") as Seen | null;
    if (saved && Array.isArray(saved.needs) && typeof saved.at === "number" && saved.over && typeof saved.over === "object") s = saved;
  } catch { /* Unreadable: start again. */ }
  seen.set(project, s);
  return s;
}

/** Take a fresh read of the tasks that need the person. */
export function noteNeeds(project: string, needs: ReadonlySet<string>, now = Date.now()) {
  const was = seenIn(project);
  const gone = was.needs.filter((id) => !needs.has(id));
  const changed = gone.length > 0 || needs.size !== was.needs.length;
  if (!changed && (!needs.size || now - (savedAt.get(project) ?? 0) < SAVE_MS)) {
    was.at = now;
    return;
  }
  const over = Object.entries({ ...was.over, ...Object.fromEntries(gone.map((id) => [id, was.at])) })
    .filter(([id]) => !needs.has(id)).sort((a, b) => b[1] - a[1]).slice(0, KEEP);
  const next = { needs: [...needs], at: now, over: Object.fromEntries(over) };
  seen.set(project, next);
  savedAt.set(project, now);
  try {
    browserStore().setItem(key(project), JSON.stringify(next));
  } catch { /* Kept for this session only. */ }
}

/** The tasks `text` names that need the person now. */
export const needsNamed = (project: string, text: string): string[] => seenIn(project).needs.filter((id) => namesBead(stripMarkers(text), id));

/** Whether the question `e` was over tasks that needed the person, and none it names still does. */
export function taskAskOver(project: string, e: { at: number; text?: string }): boolean {
  const { text } = e;
  if (!text) return false;
  const over = Object.entries(seenIn(project).over).filter(([, at]) => e.at <= at);
  return over.some(([id]) => namesBead(stripMarkers(text), id)) && !needsNamed(project, text).length;
}

/** Changes when `taskAskOver` could answer differently. */
export const taskAsksVersion = (project: string): string => {
  const { needs, over } = seenIn(project);
  return JSON.stringify([needs, over]);
};

/** `waitingAsks` in `project`, less those whose task no longer needs the person. */
export const openAsksIn = (project: string, events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ChatEvent[] =>
  waitingAsks(events, viewer, reachable).filter((e) => !("text" in e) || !taskAskOver(project, e));

/** For tests: as if Yoke just opened. */
export function forgetTaskAsks() {
  seen.clear();
  savedAt.clear();
}
