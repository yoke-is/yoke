// Reply threads, worked out from what each message answers. One a person sends carries a quote of
// what it answers (replyLogic.ts), so an older quoted reply is in a thread too; one an agent posts
// unasked names it.
import { lineAbout } from "./imessageLogic";
import { decodeReply, quoteText } from "./replyLogic";
import { channelOf, type ChannelsView } from "./channelsLogic";
import { isHelpTurn } from "./help";
import { mentionsAny } from "./peopleMentionLogic";
import { goneFrom, isMine, onlyRoomMarker, type Author, type ChatEvent, type Turn } from "./thread";

/** One message with every delivery of it. */
export type TurnGroup = [Turn, ...Turn[]];

/** Page and draw one authored message at a time, while every recipient keeps its own turn. `firstId`
 *  also places what answers Yoke's note that a send may not have arrived: with that message. */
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
    if (t.unconfirmed) firstId.set(t.unconfirmed, (group ?? [t])[0].id);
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

/** `groups` sorted into threads. One that answers a message not among them stands on its own. */
export function threadsIn(groups: readonly TurnGroup[], firstId: ReadonlyMap<string, string>): Threads {
  const at = new Map(groups.map(([first]) => [first.id, first]));
  const roots = new Map<string, string>();
  const under = new Map<string, TurnGroup[]>();
  const top = (id: string) => {
    const first = firstId.get(id) ?? id;
    return roots.get(first) ?? first;
  };
  // Help is a talk in the channel itself, so nothing hangs from it.
  const parent = (id: string | undefined) => {
    const above = id ? at.get(firstId.get(id) ?? id) : undefined;
    return above && !isHelpTurn(above) ? above : null;
  };
  const parentOf = (context: string | undefined) => parent(decodeReply(context)?.id);
  for (const group of groups) {
    const [first] = group;
    const above = first.posted ? parent(first.answers) : parentOf(first.context);
    // Only what came before can be answered. A post's was checked when it was made, by a Mac whose
    // clock can be behind an invited person's.
    if (!above || above === first || (!first.posted && above.at > first.at)) continue;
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
/** Whether an agent's words in `t` are under `root`, the message its thread hangs from: a posted
 *  message there is one of its replies. */
export const underRoot = (t: Turn, root: string): boolean => (t.posted ? t.id !== root : answersInThread(t));

/** A message as a thread lists it: its anchors, and whose it is when a person sent it. */
interface ThreadRow { keys: string[]; at: number; sent?: Turn; progress?: boolean }

/** The messages of a thread, the one it hangs from first, in the order they are listed. */
export function threadRows(groups: readonly TurnGroup[]): ThreadRow[] {
  const rows: ThreadRow[] = [];
  for (const group of groups) for (const t of group) {
    if (t.interrupted) continue;
    if (t === group[0] && !t.posted) rows.push({ keys: group.map((x) => x.id), at: group === groups[0] ? 0 : t.at, sent: t });
    if (!t.steered) t.replies.forEach((r, n) => {
      // The front line's to the first message shows under that one, and is no progress update.
      const listed = underRoot(t, groups[0][0].id) && !(r.front && group === groups[0]);
      if (!r.note && !onlyRoomMarker(r.text)) rows.push({ keys: [`${t.id}#${n}`], at: listed ? r.at : 0, progress: !r.isFinal && !r.front });
    });
  }
  return rows.sort((a, b) => a.at - b.at);
}

/** Whether the message at `key` is what a reader sees `by` answering without a quote: the one right
 *  above their message `reply` (or the thread's end, for one not in it yet). Their own messages and
 *  agents' progress don't count as between, since the message box answers the newest answer. */
export function answersAbove(rows: readonly ThreadRow[], key: string, by: Author, reply?: Turn): boolean {
  const end = reply ? rows.findIndex((row) => row.sent?.id === reply.id) : rows.length;
  for (let i = end - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.keys.includes(key)) return true;
    if (!row.progress && !(row.sent && isMine(row.sent, by))) return false;
  }
  return false;
}

/** Whether reply `r` to `t`, the first message of a thread, shows in the thread. The front line's shows
 *  under the message in the channel. */
export const replyInThread = (t: Turn, r: { front?: boolean } | undefined): boolean => answersInThread(t) && !r?.front;

/** The first message of a thread with only the replies that show in the thread. */
export const rootInThread = (group: TurnGroup): TurnGroup =>
  group.map((t) => (t.replies.some((r) => r.front) ? { ...t, replies: t.replies.filter((r) => !r.front) } : t)) as TurnGroup;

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
  /** The newest message under the first, and who wrote it. */
  newest: { by: Participant; text: string; own: boolean } | null;
}

/** `project` is the one the thread is in, whose Concierge posts there. */
export function summarize(root: TurnGroup, replies: readonly TurnGroup[], mine: (t: Turn) => boolean, project: string): ThreadSummary | null {
  root = rootInThread(root);
  const sum: ThreadSummary = { count: 0, progress: false, who: [], last: 0, lastOther: 0, newest: null };
  const said: { at: number; key: string; by: Participant; own: boolean; text: string }[] = [];
  for (const group of [root, ...replies]) {
    const [first] = group;
    if (group !== root && !first.posted) said.push({ at: first.at, key: `p|${first.author.role}|${first.author.id ?? first.author.name}`, by: { person: first.author }, own: mine(first), text: first.text });
    for (const t of group) for (const r of underRoot(t, root[0].id) ? t.replies : []) {
      if (r.note || onlyRoomMarker(r.text)) continue;
      if (!r.isFinal) {
        sum.progress = true;
        continue;
      }
      const agent = r.from || t.cook || "";
      said.push({ at: r.at, key: `a|${t.posted ? project : t.to}|${agent || t.bot || ""}`, by: { agent, turn: t }, own: false, text: r.text });
    }
  }
  if (!said.length && !sum.progress) return null;
  said.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  for (const s of said) {
    if (!seen.has(s.key)) sum.who.push(s.by);
    seen.add(s.key);
    sum.last = s.at;
    sum.newest = { by: s.by, text: s.text, own: s.own };
    if (!s.own) sum.lastOther = s.at;
  }
  sum.count = said.length;
  return sum;
}

/** One thread the viewer is in or follows, for the list of them all. `named`: when someone else last @-mentioned
 *  them there, 0 for never. */
export interface MyThread { root: Turn; turns: Turn[]; channel: string; sum: ThreadSummary; named: number }

/** When someone else last @-mentioned `viewer`, by one of the handles `me`, in `turns`; 0 for never. */
const lastNamed = (turns: readonly Turn[], viewer: Author, me: readonly string[]): number =>
  Math.max(0, ...turns.flatMap((t) => [!isMine(t, viewer) && mentionsAny(t.text, me) ? t.at : 0, ...t.replies.map((r) => (r.isFinal && !r.note && mentionsAny(r.text, me) ? r.at : 0))]));

/** Whether a thread made of `turns` is the viewer's without following it: they wrote in it or are named there. */
export const takesPart = (turns: readonly Turn[], viewer: Author, me: readonly string[]): boolean =>
  turns.some((t) => isMine(t, viewer)) || lastNamed(turns, viewer, me) > 0;

/** The threads with replies that `viewer` started, wrote in, was @-mentioned in (by one of the
 *  handles `me`) or follows (`followed`, by first message), in every channel of `view`, the one with
 *  the newest reply first. `project` is the one they are in. */
export function threadsOf(turns: readonly Turn[], view: ChannelsView, viewer: Author, me: readonly string[], project: string, followed: ReadonlySet<string> = new Set()): MyThread[] {
  const byChannel = new Map<string, Turn[]>();
  for (const t of turns) {
    const channel = channelOf(t, view);
    const there = byChannel.get(channel);
    if (there) there.push(t);
    else byChannel.set(channel, [t]);
  }
  const mine = (t: Turn) => isMine(t, viewer);
  const out: MyThread[] = [];
  for (const [channel, there] of byChannel) {
    const { groups, firstId } = groupTurns(there);
    const { top, under } = threadsIn(groups, firstId);
    for (const group of groups) {
      const [root] = group;
      if (top(root.id) !== root.id || isHelpTurn(root)) continue;
      const replies = under.get(root.id) ?? [];
      const sum = summarize(group, replies, mine, project);
      const turns = [group, ...replies].flat();
      const named = lastNamed(turns, viewer, me);
      if (sum?.count && (named || turns.some(mine) || followed.has(root.id))) out.push({ root, turns, channel, sum, named });
    }
  }
  return out.sort((a, b) => b.sum.last - a.sum.last);
}

/** `all`, already newest reply first, with those that @-mention the viewer before the rest, the newest mention first. */
export const mentionsFirst = (all: readonly MyThread[]): MyThread[] => [...all].sort((a, b) => b.named - a.named);

/** The rows of a list that shows `count` at first: every later one that `keep` says matters shows too. */
export const pageOf = <T>(all: readonly T[], count: number, keep: (x: T) => boolean): T[] => all.filter((x, i) => i < count || keep(x));

/** A whole thread's secret link is a message's, under its first message's id with this before it. */
const THREAD_LINK = "thread-";
export const threadLinkId = (root: string): string => `${THREAD_LINK}${root}`;
/** The first message of the thread a link's id is for; null when it is for one message. */
export const threadLinked = (id: string): string | null => (id.startsWith(THREAD_LINK) ? id.slice(THREAD_LINK.length) : null);

const privates = new WeakMap<readonly ChatEvent[], Set<string>>();
/** The messages only the host may see, by id, which no secret link may hold: their iMessages, and
 *  what quotes or answers one, and the lines about either. Yoke marks the first two in their text; an answer has its message's id. */
export function privateIds(events: readonly ChatEvent[]): ReadonlySet<string> {
  let ids = privates.get(events);
  if (ids) return ids;
  privates.set(events, (ids = new Set()));
  for (const e of events) {
    const is = (id: string | undefined) => ids!.has(id ?? "");
    if (e.type === "sent" ? e.text.includes("<!-- yoke:imessage") || is(decodeReply(e.context)?.id) : is(lineAbout(e)) || (e.type === "posted" && is(e.answers))) ids.add(e.id);
  }
  return ids;
}

const joined = new WeakMap<readonly ChatEvent[], (id: string) => string>();
/** For any message of `events`, deleted ones too, one id that all those joined to it share: by what
 *  each answers, and as deliveries of one message. As wide as the host's Mac reads a thread (`link`
 *  in src-tauri/src/room/answer_names.rs), and never narrower than the one drawn. */
function joinedIn(events: readonly ChatEvent[]): (id: string) => string {
  const had = joined.get(events);
  if (had) return had;
  const above = new Map<string, string>();
  const end = (id: string) => {
    for (let next = above.get(id); next !== undefined; next = above.get(id)) id = next;
    return id;
  };
  for (const e of events) {
    for (const to of e.type === "sent" ? [e.group_id, decodeReply(e.context)?.id] : e.type === "posted" ? [e.answers, lineAbout(e)] : []) {
      const [from, onto] = [end(e.id), end(to || e.id)];
      if (from !== onto) above.set(from, onto);
    }
  }
  joined.set(events, end);
  return end;
}

/** The longest a thread's name is shown, and the most the host can type (`MAX_THREAD_NAME` in channels.rs). */
export const THREAD_NAME_MAX = 140;
const NAMED = /^[ \t]*<!-- yoke:thread-name (.+?) -->[ \t]*$/m;
/** A block of code, where the mark is only an example. */
const CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^[ \t]*\1|[\s\S]*)/gm;

/** `text` on one line, in at most `THREAD_NAME_MAX` characters, cut after a whole word if it can be. */
function short(text: string): string {
  const line = text.replace(/[\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, " ").replace(/\s+/g, " ").trim();
  const chars = [...line];
  if (chars.length <= THREAD_NAME_MAX) return line;
  const cut = chars.slice(0, THREAD_NAME_MAX - 1).join("");
  return `${cut.replace(/\s+\S*$/, "") || cut}…`;
}

/** On an answer whose name the host's Mac found everyone it went to may read (`AnswerNames` in
 *  src-tauri/src/room/answer_names.rs). */
const CHECKED = "<!-- yoke:thread-name-checked -->";

/** The name the thread under `root` got from its answers: the newest one's that gave it any. An
 *  answer sums up the whole thread, and its name goes where the thread does, so none counts that
 *  only the host may see, or that came after something in the thread only they may see, even one
 *  deleted since; nor does a deleted one. An invited person's window (`invited`) can't tell what it
 *  was never sent, so there only a name the host's Mac checked replaces the first. */
export function nameFromAnswers(events: readonly ChatEvent[], threads: Threads, root: string, invited: boolean): string {
  let newest = "";
  for (const e of events) {
    if (privateIds(events).has(e.id) && joinedIn(events)(e.id) === joinedIn(events)(root)) break;
    if (e.type !== "reply" || !e.is_final || !e.text.includes("<!-- yoke:thread-name ") || threads.top(e.id) !== root || goneFrom(events)(e)) continue;
    if (newest && invited && !e.text.includes(CHECKED)) continue;
    const name = short(quoteText(NAMED.exec(e.text.replace(CODE, "code"))?.[1] ?? ""));
    if (name) newest = name;
  }
  return newest;
}

/** What a thread is called until it has a name: the first words of its first message. */
export const firstWords = (text: string): string => short(quoteText(text).split("\n").find((line) => line.trim()) ?? "") || "Thread";

/** When a message in a shared thread was written, with the zone, since anyone may read it. */
export const threadTime = (at: number): string =>
  new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });

/** `text` with nothing left open that would take in the messages after it: a code block, or one of
 *  Yoke's marks, whose words the link leaves out to the end (`shared_text` in item_share_snapshots.rs). */
function closed(text: string): string {
  const words = text.replace(/<!--\s*yoke:[\s\S]*$/, "").trim();
  let fence = "";
  // As the link's page reads them (`formatted` in relay/src/shared-item-client.js).
  for (const line of words.split(/\r\n?|\n/)) {
    if (!fence) fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    else if (line.trimStart().startsWith(fence)) fence = "";
  }
  return fence ? `${words}\n${fence}` : words;
}

/** A thread as its link's page reads it: every message in turn, under who wrote it and when. The
 *  link's title says that of the first, so its card starts with the first's words; the
 *  card stops at the first line between messages (`first_message` in item_share_preview.rs). */
export function threadText(rows: readonly { who: string; at: number; text: string }[]): string {
  return rows.map((r, i) => `${i ? `**${r.who}** · ${threadTime(r.at)}\n\n` : ""}${closed(r.text)}`).join("\n\n---\n\n");
}

export const repliesLabel = (n: number): string => (n ? `${n} ${n === 1 ? "reply" : "replies"}` : "See progress");
