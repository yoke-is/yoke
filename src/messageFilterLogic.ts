/** Narrowing ⌘K's chat messages: the modifiers typed in the search and the toggles under it. */
import type { ChannelsView } from "./channelsLogic";
import { channelOf } from "./channelsLogic";
import { normalized, type MessageHit } from "./commandPaletteLogic";
import { isHelpTurn } from "./help";
import { mentionsAny } from "./peopleMentionLogic";
import { answersInThread, groupTurns, threadsIn } from "./threadLogic";
import { authorName, drawnPlaces, isMine, stripMarkers, turns, yokeSentAsHost, type Author, type ChatEvent, type Turn } from "./thread";

export type Toggle = "mine" | "me" | "link" | "thread" | "inbox";
/** Each toggle as it is drawn, with what it keeps. */
export const TOGGLES: readonly { id: Toggle; label: string; title: string }[] = [
  { id: "mine", label: "From me", title: "Messages you wrote" },
  { id: "me", label: "Includes me", title: "Messages that @-mention you, and threads you wrote in or were @-mentioned in" },
  { id: "link", label: "Has a link", title: "Messages with a web link in them" },
  { id: "thread", label: "Threads only", title: "Messages in a thread, its first one included (is:thread)" },
  { id: "inbox", label: "In Activity", title: "Chat messages listed in your Inbox now" },
];

export interface Filters {
  on: ReadonlySet<Toggle>;
  /** Who each `with:` names, as `nameKey` writes them; all of them must be in the thread. */
  with: readonly string[];
}

/** A name as `with:` compares it: "Mark Smith" and "@Mark-Smith" are both "mark-smith". */
const nameKey = (s: string) => normalized(s).split(/[^\p{L}\p{M}\p{N}_]+/u).filter(Boolean).join("-");
const isThread = (word: string) => /^is:thread$/i.test(word);
const withOf = (word: string) => /^with:(.*)$/i.exec(word)?.[1];
const wordsOf = (query: string) => query.trim().split(/\s+/).filter(Boolean);

/** A search split into the words to look for and its modifiers. A `with:` that names no one yet is
 *  still being typed: it is neither. */
export function parseSearch(query: string): { words: string; thread: boolean; with: string[] } {
  const all = wordsOf(query);
  return {
    words: all.filter((w) => !isThread(w) && withOf(w) === undefined).join(" "),
    thread: all.some(isThread),
    with: all.map((w) => nameKey(withOf(w) ?? "")).filter(Boolean),
  };
}

/** `query` without its `is:thread`. */
export const withoutThread = (query: string): string => wordsOf(query).filter((w) => !isThread(w)).join(" ");

export const isFiltering = (f: Filters): boolean => f.on.size > 0 || f.with.length > 0;

/** What the filters need to know of the person searching, in one project. */
export interface Viewpoint {
  viewer: Author;
  /** The @-names that reach the viewer there. */
  handles: readonly string[];
  /** The @-names a person there answers to. */
  names: (a: Author) => readonly string[];
  /** The name shown for each agent the host renamed there, by its handle. */
  agents: Readonly<Record<string, string>>;
  view: ChannelsView;
  /** What the Inbox lists from there. */
  inbox: readonly { key: string; at: number; text: string }[];
}

interface Place {
  turn: Turn;
  /** The first message of the thread it is in, or null outside one. */
  root: string | null;
  /** Another delivery of a message already listed. */
  copy: boolean;
}

const places = new WeakMap<ChatEvent[], { length: number; view: ChannelsView; byId: Map<string, Place> }>();

/** Each message's place, by its turn's id; threads are the ones the chat draws, channel by channel. */
function placesIn(events: ChatEvent[], view: ChannelsView): Map<string, Place> {
  const had = places.get(events);
  if (had?.length === events.length && had.view === view) return had.byId;
  const channels = new Map<string, Turn[]>();
  for (const t of turns(events)) {
    const channel = channelOf(t, view);
    const there = channels.get(channel);
    if (there) there.push(t);
    else channels.set(channel, [t]);
  }
  const byId = new Map<string, Place>();
  for (const there of channels.values()) {
    const { groups, firstId } = groupTurns(there);
    const { top, under } = threadsIn(groups, firstId);
    const answered = new Set(groups.filter((g) => g.some((t) => answersInThread(t) && t.replies.some((r) => !r.note))).map(([first]) => first.id));
    for (const group of groups) for (const turn of group) {
      const root = top(turn.id);
      byId.set(turn.id, { turn, root: !isHelpTurn(turn) && (under.has(root) || answered.has(root)) ? root : null, copy: turn !== group[0] });
    }
  }
  places.set(events, { length: events.length, view, byId });
  return byId;
}

const turnOf = (key: string) => key.split("#")[0];
const isReply = (key: string) => key.includes("#");

/** The messages the Inbox's `items` stand for, as ⌘K keys them. An item is an event of the thread;
 *  a reviewer's edit is found as the reply it is drawn in place of. Replies read together share an
 *  id and a time, so their words, saved or as drawn, tell them apart. */
function listedKeys(items: Viewpoint["inbox"], events: ChatEvent[], byId: ReadonlyMap<string, Place>): Set<string> {
  if (!items.length) return new Set();
  const listed = new Map(items.map((i) => [`${i.key} ${i.at}`, i.text]));
  const keys = new Map<string, string>();
  const replies = new Map<string, { key: string; text: string }>();
  for (const { turn } of byId.values()) turn.replies.forEach((r, n) => replies.set(r.key, { key: `${turn.id}#${n}`, text: r.text }));
  const drawn = drawnPlaces(events);
  events.forEach((e, i) => {
    const item = `${e.id} ${e.at}`;
    if (!("text" in e) || !listed.has(item)) return;
    const reply = replies.get(drawn[i].key);
    // Of two with the same words, the Inbox lists the later.
    if ((!reply && e.type !== "reply") || [e.text, reply?.text].includes(listed.get(item))) keys.set(item, reply?.key ?? e.id);
  });
  return new Set(keys.values());
}

/** One project's messages, as the person searching sees them. */
export interface Searched { project: string; events: ChatEvent[]; messages: readonly MessageHit[]; v: Viewpoint }

/** Which messages of `all`, the projects searched together, pass every filter in `f`. */
export function keeps(f: Filters, all: readonly Searched[]): (m: MessageHit) => boolean {
  const read = all.map((s) => ({ project: s.project, ...testsIn(f, s) }));
  // A whole name means that person alone; a name still being typed, everyone it could become. One
  // project's whole name settles it for all of them, since their results are one list.
  const whole = new Set(f.with.filter((who) => read.some((r) => r.said.some((s) => s.names.includes(who)))));
  const byProject = new Map(read.map(({ project, tests, said, rootOf, mine }) => {
    for (const who of f.with) {
      // "me" is the viewer, whoever else has that name.
      const wrote = (s: Said) => (who === "me" ? mine(s.m) : s.names.some((n) => (whole.has(who) ? n === who : n.startsWith(who))));
      const roots = new Set(said.filter(wrote).map((s) => rootOf(s.m)));
      roots.delete(null);
      tests.push((m) => roots.has(rootOf(m)));
    }
    return [project, tests] as const;
  }));
  return (m) => !!byProject.get(m.project)?.every((test) => test(m));
}

/** A message and the names whoever wrote it answers to. */
interface Said { m: MessageHit; names: string[] }

/** The tests one project's messages take, all but `with:`'s, and who wrote each message when a
 *  `with:` needs it. */
function testsIn(f: Filters, { events, messages, v }: Searched) {
  const byId = placesIn(events, v.view);
  const rootOf = (m: MessageHit) => byId.get(turnOf(m.key))?.root ?? null;
  // Sent under the host's name, but not in their words.
  const yokes = new Set(events.filter(yokeSentAsHost).map((e) => e.id));
  const mine = (m: MessageHit) => {
    const t = byId.get(turnOf(m.key))?.turn;
    return !!t && !isReply(m.key) && !yokes.has(t.id) && isMine(t, v.viewer);
  };
  const tests: ((m: MessageHit) => boolean)[] = [(m) => isReply(m.key) || !byId.get(turnOf(m.key))?.copy];
  if (f.on.has("mine")) tests.push(mine);
  if (f.on.has("link")) tests.push((m) => [m.text, ...(m.links ?? [])].some(text => /https?:\/\/[^\s/?#]/i.test(text)));
  if (f.on.has("thread")) tests.push((m) => rootOf(m) !== null);
  if (f.on.has("inbox")) {
    const listed = listedKeys(v.inbox, events, byId);
    tests.push((m) => listed.has(m.key));
  }
  const replyOf = (m: MessageHit) => byId.get(turnOf(m.key))!.turn.replies[Number(m.key.split("#")[1])];
  if (f.on.has("me")) {
    // As written: a found message's own text is one line, and quotes and code are told by theirs.
    // A mention follows a space, so the marks before a name in bold or italics go.
    const written = (m: MessageHit) => (isReply(m.key) ? replyOf(m) : byId.get(m.key)!.turn).text;
    const named = new Set(messages.filter((m) => m.text.includes("@") && mentionsAny(stripMarkers(written(m)).replace(/\*+(?=@)/g, ""), v.handles)).map((m) => m.key));
    const roots = new Set(messages.filter((m) => mine(m) || named.has(m.key)).map(rootOf));
    roots.delete(null);
    tests.push((m) => roots.has(rootOf(m)) || (named.has(m.key) && !mine(m)));
  }
  // The handles each shown name has stood for: the agents' names now, and as messages were sent to them.
  const handles = new Map<string, Set<string>>();
  const shownAs = [...Object.entries(v.agents), ...[...byId.values()].map(({ turn }) => [turn.cook, turn.label] as const)];
  for (const [handle, shown] of f.with.length ? shownAs : []) if (handle) handles.set(shown, (handles.get(shown) ?? new Set()).add(handle));
  /** The one agent called `shown`; none when two were, as nothing says which of them wrote. */
  const handleOf = (shown: string) => (handles.get(shown)?.size === 1 ? [...handles.get(shown)!] : []);
  const namesOf = (m: MessageHit): string[] => {
    const { author, bot, cook } = byId.get(turnOf(m.key))!.turn;
    // An agent answers to its @-handle as well as to the name shown.
    if (isReply(m.key)) {
      const from = replyOf(m).from;
      return [m.who, ...(!from ? [cook ?? ""] : bot ? [] : handleOf(from)), bot ?? ""].map(nameKey).filter(Boolean);
    }
    if (yokes.has(m.key)) return [];
    return [authorName(author), ...v.names(author)].map(nameKey);
  };
  const said: Said[] = f.with.length ? messages.map((m) => ({ m, names: namesOf(m) })) : [];
  return { tests, said, rootOf, mine };
}
