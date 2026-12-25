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
  /** The task finished last: the answer goes on it. */
  last: Bead;
  /** When that was, in ms. */
  at: number;
  /** The close reasons, which name the pull requests. */
  reasons: string;
}

/** An unanswered ask leaves the Inbox this long after its last task was done: it is a question
 *  worth one look, not a chore that piles up. */
export const ASK_FOR_MS = 7 * 24 * 60 * 60_000;

/** The same tasks finished at the same time are the same question; reopened and done again, a new one. */
export const askKey = (a: Pick<FinishedAsk, "project" | "tasks" | "at">): string => JSON.stringify([a.project, a.tasks, a.at]);

/** The host's asks in `project` that are finished, newest first. `said`: a message's words when the
 *  host wrote it, else null. Two messages with the same tasks are one ask, under the newer. */
export function finishedAsks(project: string, beads: readonly Bead[], said: (message: string) => { text: string; at: number } | null): FinishedAsk[] {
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
  for (const [message, ids] of citedMessages([...beads])) {
    const words = said(message);
    if (!words) continue;
    const seen = new Set<string>();
    const tasks = ids.flatMap((id) => leaves(byId.get(id)!, seen));
    if (!tasks.length || tasks.some((b) => b.status !== "closed")) continue;
    const reasons = tasks.map((b) => b.close_reason ?? "").filter((r) => shippedIn(r).length);
    if (!reasons.length) continue;
    const when = (b: Bead) => Date.parse(b.closed_at ?? "") || 0;
    const last = tasks.reduce((a, b) => (when(b) > when(a) ? b : a));
    const ask = { project, message, text: words.text, tasks: tasks.map((b) => b.id).sort(), last, at: when(last), reasons: reasons.join("\n"), said: words.at };
    const key = askKey(ask);
    if ((found.get(key)?.said ?? -Infinity) < ask.said) found.set(key, ask);
  }
  return [...found.values()].map(({ said: _, ...ask }) => ask).sort((a, b) => b.at - a.at);
}

/** What this Mac keeps: when it began asking, and each answered ask with when its last task was done. */
interface Kept {
  since: number;
  answered: Record<string, number>;
}

const KEY = "yoke.inbox.shipped";
type Store = Pick<Storage, "getItem" | "setItem">;

/** The answers as last read or saved, which hold for this window even when storage doesn't. */
let kept: Kept | null = null;

function read(now: number, store: Store | undefined): Kept {
  if (kept) return kept;
  try {
    const v = JSON.parse(store?.getItem(KEY) ?? "null") as Partial<Kept> | null;
    if (v && typeof v.since === "number" && v.answered && typeof v.answered === "object") return (kept = { since: v.since, answered: v.answered });
  } catch {
    // Unreadable: it starts over from now, so nothing answered before is asked again.
  }
  kept = { since: now, answered: {} };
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

/** Whether to ask about `a`: its last task was done since this Mac began asking, not too long ago,
 *  and it has no answer. Asks finished before that are history, not questions. */
export function toAsk(a: FinishedAsk, now: number, store: Store | undefined = globalThis.localStorage): boolean {
  const k = read(now, store);
  return a.at >= k.since && now - a.at < ASK_FOR_MS && !(askKey(a) in k.answered);
}

/** Keep that `a` was answered, or, with `on` false, take it back. */
export function setAnswered(a: FinishedAsk, on: boolean, now: number, store: Store | undefined = globalThis.localStorage) {
  const k = read(now, store);
  const answered = Object.fromEntries(Object.entries(k.answered).filter(([, at]) => now - at < ASK_FOR_MS));
  if (on) answered[askKey(a)] = a.at;
  else delete answered[askKey(a)];
  kept = { ...k, answered };
  save(store);
}

/** Read storage again, for tests. */
export function forgetKept() {
  kept = null;
}
