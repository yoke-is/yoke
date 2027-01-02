/** What Catch up lists from a project's messages besides the questions waiting on the viewer, which
 *  are the Inbox's (`inboxOf`). Nothing here is kept: each list is worked out from the thread, so
 *  opening something never takes it off a list, and only what happened to it does. */
import { isReaction } from "./imageFeedbackLogic";
import { underRoot, type MyThread } from "./threadLogic";
import { awaitsAgent, isMine, isQuiet, onlyRoomMarker, stripMarkers, type Author, type Turn } from "./thread";

/** The decision a message opens with, in the one form the Concierge reports a choice it made for the person. */
export function decisionIn(text: string): string | null {
  const summary = stripMarkers(text).split(/\r?\n/, 1)[0].replace(/\*\*/g, "");
  return /^Unblocked (?:task|epic)-[a-z0-9]+(?:[.-][a-z0-9]+)*: I decided \S.*/i.test(summary) ? summary : null;
}

/** One message to go to: `key` is a message id, or a reply's `id#n`. */
export interface Said { key: string; at: number; text: string; turn: Turn; /** An agent wrote it, not the person whose message `turn` is. */ agent?: true }

/** The viewer's messages that no agent has answered yet, newest first. One a front desk handed on is
 *  still unanswered; a thumb on a picture asks nothing. */
export const waitingOnOthers = (turns: readonly Turn[], viewer: Author): Turn[] =>
  turns.filter((t) => isMine(t, viewer) && awaitsAgent({ ...t, handedOff: false }) && !isReaction(t)).sort((a, b) => b.at - a.at);

/** The viewer's messages that reached no agent, newest first: they go only when the viewer sends them again. */
export const unsentBy = (turns: readonly Turn[], viewer: Author): Turn[] =>
  turns.filter((t) => t.notSent && isMine(t, viewer) && awaitsAgent({ ...t, notSent: false }) && !isReaction(t)).sort((a, b) => b.at - a.at);

const answers = (t: Turn): Said[] => t.replies.flatMap((r, n) => (r.isFinal && !r.note && r.text.trim() && !onlyRoomMarker(r.text) ? [{ key: `${t.id}#${n}`, at: r.at, text: r.text, turn: t, agent: true as const }] : []));

/** The newest message in a thread that `viewer` didn't write, under the one it hangs from. */
export function newestFromOthers({ root, turns }: MyThread, viewer: Author): Said | null {
  const isRoot = (t: Turn) => t.id === root.id || (!!t.group_id && t.group_id === root.group_id);
  const said = turns.flatMap((t): Said[] => [
    ...(t.posted || isRoot(t) || isMine(t, viewer) ? [] : [{ key: t.id, at: t.at, text: t.text, turn: t }]),
    ...(underRoot(t, root.id) ? answers(t).filter((s) => !isQuiet(s.text)) : []),
  ]);
  return said.reduce<Said | null>((a, b) => (a && a.at > b.at ? a : b), null);
}

export interface Update extends Said { decision?: string; thread?: MyThread }

/** What was decided and said, newest first: each decision; the newest message from someone else in
 *  each thread the viewer is in or follows; and what the Concierge posted on its own. A message is listed once,
 *  and one whose key is in `asked` waits on the viewer, so it isn't news. */
export function updatesIn(turns: readonly Turn[], threads: readonly MyThread[], viewer: Author, asked: ReadonlySet<string>): Update[] {
  const out = new Map<string, Update>();
  const add = (u: Update) => { if (!asked.has(u.key)) out.set(u.key, { ...out.get(u.key), ...u }); };
  const news = threads.flatMap((thread) => { const s = newestFromOthers(thread, viewer); return s ? [{ ...s, thread }] : []; });
  // A thread is one row, so the post it hangs from isn't another.
  const roots = new Set(news.map((u) => u.thread.root.id));
  for (const t of turns) {
    for (const s of t.bot ? [] : answers(t)) {
      const decision = decisionIn(s.text);
      if (decision) add({ ...s, decision });
      else if (t.posted && !t.answers && !roots.has(t.id) && !isQuiet(s.text)) add(s);
    }
  }
  news.forEach(add);
  return [...out.values()].sort((a, b) => b.at - a.at);
}
