// Which of the host's asks have all their tasks done, and which answers were given. Pure: no DOM, no Tauri.

import { citedMessages, type Bead } from "./boardLogic";
import { shippedIn } from "./shipStageLogic";

/** One of the host's chat messages whose tasks are all done, at least one of them by a pull request. */
export interface FinishedAsk {
  project: string;
  message: string;
  /** What the host wrote. */
  text: string;
  /** Its tasks. Epics stand for their tasks. */
  tasks: string[];
  /** The task that shipped last, not one closed without a pull request: the answer goes on it. */
  last: Bead;
  /** When the last of all its tasks was done, in ms. */
  at: number;
  /** The close reasons, which name the pull requests. */
  reasons: string;
}

const DAY = 24 * 60 * 60_000;
/** An unanswered ask leaves the Inbox this long after it was first shown: it is a question worth
 *  one look, not a chore that piles up. */
export const ASK_FOR_MS = 7 * DAY;
/** How long after its tasks were done an ask may still wait for its release. A project that never
 *  releases stops being checked then. */
export const RELEASE_WITHIN_MS = 30 * DAY;

/** The same tasks finished at the same time are the same question; reopened and done again, a new one. */
export const askKey = (a: Pick<FinishedAsk, "project" | "tasks" | "at">): string => JSON.stringify([a.project, a.tasks, a.at]);

/** The host's asks in `project` that are finished, newest first. `said`: a message's words when the
 *  host wrote it, else null; `group` ties one message sent to several agents together. Two messages with the same tasks are one ask, under the newer. */
export function finishedAsks(project: string, beads: readonly Bead[], said: (message: string) => { text: string; at: number; group?: string } | null): FinishedAsk[] {
  const byId = new Map(beads.map((b) => [b.id, b]));
  const children = new Map<string, Bead[]>();
  for (const b of beads) if (b.parent) children.set(b.parent, [...(children.get(b.parent) ?? []), b]);
  const leaves = (b: Bead, seen: Set<string>): Bead[] => {
    if (seen.has(b.id)) return [];
    seen.add(b.id);
    if (b.issue_type !== "epic") return [b];
    const under = children.get(b.id) ?? [];
    // An epic with no tasks yet is work of its own.
    return under.length ? under.flatMap((c) => leaves(c, seen)) : [b];
  };
  const found = new Map<string, FinishedAsk & { said: number }>();
  // Each agent a message went to has its own copy of it, and its tasks cite that copy.
  const asked = new Map<string, { message: string; words: { text: string; at: number }; ids: Set<string> }>();
  for (const [message, ids] of citedMessages([...beads])) {
    const words = said(message);
    if (!words) continue;
    const key = words.group ?? message;
    const had = asked.get(key);
    // The lowest id stands for them all, whatever order the tasks are listed in.
    asked.set(key, had && had.message < message ? had : { message, words, ids: had?.ids ?? new Set() });
    for (const id of ids) asked.get(key)!.ids.add(id);
  }
  for (const { message, words, ids } of asked.values()) {
    const seen = new Set<string>();
    const tasks = [...ids].flatMap((id) => leaves(byId.get(id)!, seen));
    if (!tasks.length || tasks.some((b) => b.status !== "closed")) continue;
    const shipped = tasks.filter((b) => shippedIn(b.close_reason).length);
    if (!shipped.length) continue;
    const when = (b: Bead) => Date.parse(b.closed_at ?? "") || 0;
    const last = shipped.reduce((a, b) => (when(b) > when(a) ? b : a));
    const ask = { project, message, text: words.text, tasks: tasks.map((b) => b.id).sort(), last, at: Math.max(...tasks.map(when)), reasons: shipped.map((b) => b.close_reason).join("\n"), said: words.at };
    const key = askKey(ask);
    if ((found.get(key)?.said ?? -Infinity) < ask.said) found.set(key, ask);
  }
  return [...found.values()].map(({ said: _, ...ask }) => ask).sort((a, b) => b.at - a.at);
}

/** What this Mac keeps: when it began asking, and by ask, when each was answered and first shown. */
interface Kept {
  since: number;
  answered: Record<string, number>;
  shown: Record<string, number>;
}
/** An ask this old can't be asked again, so what is kept of it can go. */
const FORGET_MS = RELEASE_WITHIN_MS + ASK_FOR_MS;

const KEY = "yoke.inbox.shipped";
type Store = Pick<Storage, "getItem" | "setItem">;

/** The answers as last read or saved, which hold for this window even when storage doesn't. */
let kept: Kept | null = null;

function read(now: number, store: Store | undefined): Kept {
  if (kept) return kept;
  try {
    const v = JSON.parse(store?.getItem(KEY) ?? "null") as Partial<Kept> | null;
    if (v && typeof v.since === "number" && v.answered && typeof v.answered === "object") return (kept = { since: v.since, answered: v.answered, shown: v.shown ?? {} });
  } catch {
    // Unreadable: it starts over from now, so nothing answered before is asked again.
  }
  kept = { since: now, answered: {}, shown: {} };
  save(store);
  return kept;
}

function save(store: Store | undefined) {
  try {
    store?.setItem(KEY, JSON.stringify(kept));
  } catch {
    // Kept for this window only.
  }
}

/** Begin asking, the first time Yoke runs with this: what is finished from now on is asked about. */
export function startAsking(now: number, store: Store | undefined = globalThis.localStorage) {
  read(now, store);
}

/** Whether to ask about `a`: its last task was done since this Mac began asking, it has no
 *  answer, and it hasn't been on show, or waited for its release, too long. Asks finished before that are history, not questions. */
export function toAsk(a: FinishedAsk, now: number, store: Store | undefined = globalThis.localStorage): boolean {
  const k = read(now, store);
  const key = askKey(a);
  const shown = k.shown[key];
  return a.at >= k.since && !(key in k.answered) && (shown === undefined ? now - a.at < RELEASE_WITHIN_MS : now - shown < ASK_FOR_MS);
}

/** Keep that `a` was answered, or, with `on` false, take it back. */
export function setAnswered(a: FinishedAsk, on: boolean, now: number, store: Store | undefined = globalThis.localStorage) {
  const k = read(now, store);
  const answered = recent(k.answered, now);
  if (on) answered[askKey(a)] = now;
  else delete answered[askKey(a)];
  kept = { ...k, answered };
  save(store);
}

/** `a` is on screen: its time there starts now, unless it has. */
export function noteShown(a: FinishedAsk, now: number, store: Store | undefined = globalThis.localStorage) {
  const k = read(now, store);
  if (askKey(a) in k.shown) return;
  kept = { ...k, shown: { ...recent(k.shown, now), [askKey(a)]: now } };
  save(store);
}

const recent = (all: Record<string, number>, now: number) => Object.fromEntries(Object.entries(all).filter(([, at]) => now - at < FORGET_MS));

/** Read storage again, for tests. */
export function forgetKept() {
  kept = null;
}
