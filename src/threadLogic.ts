// Reply threads, worked out from what each message quotes. A message that answers another carries a
// quote of it (replyLogic.ts), so no separate thread record is stored: an older quoted reply is in a thread too.
import { decodeReply, quoteText, type ThreadContextMessage } from "./replyLogic";
import { isHelpTurn } from "./help";
import { authorName, type Author, type Turn } from "./thread";

/** One message with every delivery of it. */
export type TurnGroup = [Turn, ...Turn[]];

/** Page and draw one authored message at a time, while every recipient keeps its own turn. */
export function groupTurns(turns: Turn[]) {
  const groups: TurnGroup[] = [];
  const byGroup = new Map<string, TurnGroup>();
  const firstId = new Map<string, string>();
  for (const t of turns) {
    const group = t.group_id ? byGroup.get(t.group_id) : undefined;
    if (group) {
      group.push(t);
      firstId.set(t.id, group[0].id);
    } else {
      const next: TurnGroup = [t];
      if (t.group_id) byGroup.set(t.group_id, next);
      groups.push(next);
    }
  }
  return { groups, firstId };
}

export interface Threads {
  /** The message the thread of message `id` hangs from: itself, for one that answers none. */
  top: (id: string) => string;
  /** The messages in each thread under its first, by that one's id. */
  under: Map<string, TurnGroup[]>;
  /** The thread a message with this context goes in, or null for the channel itself. */
  goesTo: (context: string | undefined) => string | null;
}

/** `groups` sorted into threads. One whose quoted message isn't among them stands on its own. */
export function threadsIn(groups: readonly TurnGroup[], firstId: ReadonlyMap<string, string>): Threads {
  const at = new Map(groups.map(([first]) => [first.id, first]));
  const roots = new Map<string, string>();
  const under = new Map<string, TurnGroup[]>();
  const top = (id: string) => {
    const first = firstId.get(id) ?? id;
    return roots.get(first) ?? first;
  };
  // Help is a talk in the channel itself, so nothing hangs from it.
  const parentOf = (context: string | undefined) => {
    const ref = decodeReply(context);
    const above = ref && at.get(firstId.get(ref.id) ?? ref.id);
    return above && !isHelpTurn(above) ? above : null;
  };
  for (const group of groups) {
    const [first] = group;
    const above = parentOf(first.context);
    // Only what came before can be answered.
    if (!above || above === first || above.at > first.at) continue;
    const root = top(above.id);
    if (root === first.id) continue;
    roots.set(first.id, root);
    const there = under.get(root);
    if (there) there.push(group);
    else under.set(root, [group]);
  }
  return { top, under, goesTo: (context) => { const above = parentOf(context); return above ? top(above.id) : null; } };
}

/** Whether what answers `t` goes in its thread: not Help's, nor the one reply a posted message is. */
export const answersInThread = (t: Turn): boolean => !t.posted && !isHelpTurn(t);

/** Read the conversation, without nesting earlier quotes or copying binary image bodies. The
 *  caller supplies only the groups visible in this channel and belonging to this thread. */
export function threadContext(groups: readonly TurnGroup[]): ThreadContextMessage[] {
  const messages: { at: number; from: string; text: string }[] = [];
  for (const group of groups) {
    const [first] = group;
    if (!first.posted) messages.push({ at: first.at, from: authorName(first.author), text: quoteText(first.text) });
    for (const t of group) for (const r of t.replies) {
      if (!r.isFinal || r.note) continue;
      messages.push({ at: r.at, from: r.from || t.label || "Concierge", text: quoteText(r.text) });
    }
  }
  return messages.sort((a, b) => a.at - b.at).map(({ from, text }) => ({ from, text }));
}

export type Participant = { person: Author } | { agent: string; turn: Turn };
export interface ThreadSummary {
  /** Messages under the first: people's, and agents' answers. */
  count: number;
  /** An agent has said how it goes, and has not answered yet. */
  progress: boolean;
  /** Everyone who wrote one, in the order they joined. */
  who: Participant[];
  /** When the newest came, and the newest that `mine` didn't write. */
  last: number;
  lastOther: number;
}

export function summarize(root: TurnGroup, replies: readonly TurnGroup[], mine: (t: Turn) => boolean): ThreadSummary | null {
  const sum: ThreadSummary = { count: 0, progress: false, who: [], last: 0, lastOther: 0 };
  const said: { at: number; key: string; by: Participant; own: boolean }[] = [];
  for (const group of [root, ...replies]) {
    const [first] = group;
    if (group !== root) said.push({ at: first.at, key: `p|${first.author.role}|${first.author.id ?? first.author.name}`, by: { person: first.author }, own: mine(first) });
    for (const t of group) for (const r of answersInThread(t) ? t.replies : []) {
      if (r.note) continue;
      if (!r.isFinal) {
        sum.progress = true;
        continue;
      }
      const agent = r.from || t.cook || "";
      said.push({ at: r.at, key: `a|${t.to}|${agent || t.label}`, by: { agent, turn: t }, own: false });
    }
  }
  if (!said.length && !sum.progress) return null;
  said.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  for (const s of said) {
    if (!seen.has(s.key)) sum.who.push(s.by);
    seen.add(s.key);
    sum.last = s.at;
    if (!s.own) sum.lastOther = s.at;
  }
  sum.count = said.length;
  return sum;
}

export const repliesLabel = (n: number): string => (n ? `${n} ${n === 1 ? "reply" : "replies"}` : "See progress");
