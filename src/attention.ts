// What newly needs the person at this Mac: the dock badge counts it, and a banner says so when
// Yoke isn't in front. Pure tracking first; the wiring to the window and the backend after.

import { listen } from "@tauri-apps/api/event";
import { call, inboxShown, select, setMode, setView, showNotice, state } from "./app";
import { speaksToAgent, type AgentNames } from "./addressedLogic";
import { conciergeName } from "./agentLogic";
import { GENERAL } from "./channelsLogic";
import { toast } from "./components/toast";
import { mentionsAny } from "./peopleMentionLogic";
import type { Project } from "./logic";
import { drawnPlaces } from "./thread";
import { readingMarker } from "./readingLogic";
import { readOnce } from "./readOnce";
import { askedSince, questionKey, routeFor } from "./questionRoutes";
import { asksPerson, authorName, eventAsks, eventKey, isMine, isRoomConversation, needsAnswer, isQuiet, isUrgent, markerLines, readPart, stripMarkers, talkIn, turns, type Author, type ChatEvent } from "./thread";

export interface Item {
  key: string;
  who: string;
  text: string;
  /** Someone else's message, or an agent's, that @-mentions the viewer. */
  mentionsYou?: boolean;
  /** A question for another agent: told to no one, and never news later, when that agent is gone. */
  forAgent?: true;
  /** Where the message is in the chat, for `showInChat`: a turn's id, or `id#n` for its nth reply. */
  message?: string;
}

export interface Banner {
  thread: string;
  title: string;
  body: string;
  /** Said in the window, not as a Mac banner: Yoke is in front, showing something else. */
  inApp?: boolean;
  /** The message a click opens, when the banner is about one. */
  message?: string;
}

/** Whether an agent's message needs the person to see it: it asks them something, warns of
 *  something urgent, or holds two people's asks that need one reading. */
export const needsPerson = (text: string) => needsAnswer(text) || isUrgent(text) || readingMarker(text) !== undefined;

const NO_AGENTS: AgentNames = { leads: [], agents: [], viewer: [] };

/** Whether an agent's message asks a question outside code and quotes, for an ask its agent
 *  didn't mark. presence.rs decides the same for Away (test-fixtures/unasked-posts.json). */
const asksUnmarked = (text: string) =>
  markerLines(text).some((line) => !line.startsWith(">") && /[？؟]|\?(?:$|[^\p{L}\p{N}])/u.test(line.replace(/"[^"]*"|“[^“”]*”/g, "")));

/** Another person's message, what the Concierge posted unasked when it needs the viewer or
 *  @-mentions them (its routine updates only show in the chat), and each answer to one of the
 *  viewer's own (not progress notes, not room conversation). `me`: the handles that mention the
 *  viewer. `known`: the names that tell a question for another agent, marked `forAgent`. */
export function itemsIn(events: ChatEvent[], viewer: Author, concierge = "Concierge", me: readonly string[] = [], known: AgentNames = NO_AGENTS): Item[] {
  const { talk } = talkIn(events);
  const quiet = (e: ChatEvent) => ["reply", "posted", "agent_chat"].includes(e.type) && "text" in e && readOnce(e, e.text, "quiet", isQuiet);
  const whole = talk;
  // The same array when nothing in it is quiet: its turns are then the ones the chat draws.
  events = talk.some(quiet) ? talk.filter((e) => !quiet(e)) : talk;
  const all = turns(events);
  const mine = new Map(all.filter((t) => isMine(t, viewer)).map((t) => [t.id, t]));
  const byId = new Map(all.map((t) => [t.id, t]));
  // Kept per message, for these handles.
  const names = `names ${JSON.stringify(me)}`;
  const namesMe = (text: string) => mentionsAny(text, me);
  const mention = (named: boolean, message: string) => ({ message, ...(named ? { mentionsYou: true } : {}) });
  const asks = (s: string) => needsPerson(s) || asksUnmarked(s);
  // Kept per message, for these names.
  const forAgent = `forAgent ${JSON.stringify(known)}`;
  const asksAgent = (s: string) => asks(s) && speaksToAgent(s, known);
  let spots: Map<string, string> | undefined;
  /** Where the chat draws the reply with event key `key`, as `showInChat` names it. The chat draws
   *  quiet replies too, so they count, and an edit in place of the reply it corrects. */
  const spot = (key: string, missing: string) => {
    if (!spots) {
      const drawn = new Map(turns(whole).flatMap((t) => t.replies.map((r, n) => [r.key, `${t.id}#${n}`] as const)));
      spots = new Map(drawn);
      for (const [i, d] of drawnPlaces(whole).entries()) {
        const own = eventKey(whole[i]);
        if (!spots.has(own) && drawn.has(d.key)) spots.set(own, drawn.get(d.key)!);
      }
    }
    return spots.get(key) ?? missing;
  };
  const out: Item[] = all
    .filter((t) => !isMine(t, viewer) && (!t.posted || (t.replies[0] && (readPart(t.replies[0], "forPerson", asks) || readPart(t.replies[0], names, namesMe)))))
    .map((t) => (t.posted ? { key: `posted|${t.id}`, who: concierge, text: t.replies[0]?.text ?? "", ...mention(!!t.replies[0] && readPart(t.replies[0], names, namesMe), spot(t.replies[0]?.key ?? "", `${t.id}#0`)), ...(t.replies[0] && !readPart(t.replies[0], names, namesMe) && readPart(t.replies[0], forAgent, asksAgent) ? { forAgent: true as const } : {}) } : { key: `sent|${t.id}`, who: authorName(t.author), text: t.text, ...mention(readPart(t, names, namesMe), t.id) }));
  for (const e of events) {
    if (e.type === "agent_chat" && (asksPerson(e) || isUrgent(e.text))) out.push({ key: `agent_chat|${e.id}`, who: e.from.name, text: e.text, ...(asksPerson(e) ? { message: e.id } : {}) });
    const t = byId.get(e.id);
    if (!t || t.posted) continue;
    // An agent's answer counts when it answers the viewer, or when it @-mentions them whoever it
    // answers. A mention names the agent that wrote it; any other answer, the one it was sent to.
    const ours = mine.has(e.id);
    if (e.type === "reply" && e.is_final) {
      const at = spot(eventKey(e), t.id);
      const named = mention(readOnce(e, e.text, names, namesMe), at);
      if (named.mentionsYou || (ours && (isUrgent(e.text) || eventAsks(e, e.text) || !readOnce(e, e.text, "room", isRoomConversation)))) out.push({ key: `reply|${e.id}|${e.file}`, who: ours && !named.mentionsYou ? t.label : e.from || t.label, text: e.text, ...named, ...(!named.mentionsYou && readOnce(e, e.text, forAgent, asksAgent) ? { forAgent: true as const } : {}) });
    }
    if (e.type === "bot" && e.role === "bot") {
      const named = mention(readOnce(e, e.text, names, namesMe), spot(eventKey(e), t.id));
      if (ours || named.mentionsYou) out.push({ key: `bot|${e.id}|${e.at}`, who: e.from || t.label, text: e.text, ...named });
    }
  }
  return routed(whole, viewer, out, (e, key) => {
    const t = byId.get(e.id);
    const agents = !readOnce(e, e.text, names, namesMe) && readOnce(e, e.text, forAgent, asksAgent);
    return { who: e.type === "posted" ? concierge : e.from || t?.label || concierge, message: spot(key, e.id), ...(agents ? { forAgent: true as const } : {}) };
  });
}

/** `items`, with a question the Owner's app says waits on named people told to them alone: when it
 *  first goes to them, and again when it comes back to them. A mention in one stays. */
function routed(events: ChatEvent[], viewer: Author, items: Item[], about: (e: Extract<ChatEvent, { type: "reply" | "posted" }>, key: string) => Pick<Item, "who" | "message" | "forAgent">): Item[] {
  if (!events.some((e) => e.type === "route")) return items;
  const out = items.filter((i) => i.mentionsYou || !routeFor(events, i.key));
  for (const e of events) {
    if (e.type !== "reply" && e.type !== "posted") continue;
    const key = eventKey(e);
    const since = askedSince(events, key, viewer);
    if (!since || since.why.rule === "taken") continue;
    // Told under its own key the first time, so one told before its route came isn't told twice.
    const as = since.rev === 1 ? key : `route|${questionKey(since)}|${since.rev}`;
    if (!out.some((i) => i.key === as)) out.push({ key: as, text: e.text, ...about(e, key) });
  }
  return out;
}

/** The "re: <id>" a message about a task opens with, when its words start on the very next line. */
export const REF_LINE = /^(?:@\S+ )?re: [^\s-]+-\S+(?: re: [^\s-]+-\S+)*\n(?=.*\S)/;

/** A message's first line or heading, as plain text short enough for a banner. */
export function firstLine(text: string, max = 140): string {
  const line =
    stripMarkers(text)
      .replace(REF_LINE, "")
      .split("\n")
      .map((l) => l.replace(/^\s*(?:(?:#+|[-*>]|\d+[.)])\s+)+/, "").replace(/[*_`]/g, "").trim())
      .find((l) => l && !l.startsWith("<!--")) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** At most one banner per thread in this long; what arrives meanwhile still counts on the badge. */
export const QUIET_MS = 30_000;

/** Whether the chat on screen shows this item: its channel, and its thread when it is in one;
 *  undefined when not known yet. */
type OnScreen = (i: Item) => boolean | undefined;

export class Attention {
  private seen = new Map<string, Set<string>>();
  private unread = new Map<string, Map<string, Item>>();
  private bannerAt = new Map<string, number>();

  /**
   * Take in a thread's events. The first look at a thread is its history: nothing in it counts.
   * After that, what is new is unread unless the viewer is `looking` at the thread, and gets a
   * banner unless Yoke is `inFront` or the thread had one in the last `QUIET_MS`. One that needs
   * the person gets a banner however recent the last, and is the one it names. A message that
   * @-mentions the viewer (`me`, their handles) gets its own banner, however recent the last, and
   * while Yoke is in front, showing something else, a notice in the window (`inApp`) instead.
   * Looking at the thread shows one channel of it, with replies folded away: `onScreen` says whether
   * a mention shows there, and one that doesn't is told as one elsewhere is. While it answers undefined (not
   * known yet) the mention stays new, for the next look.
   */
  observe(thread: string, events: ChatEvent[], viewer: Author, o: { looking: boolean; inFront: boolean; now: number; concierge?: string; me?: readonly string[]; known?: AgentNames; onScreen?: OnScreen }): Banner | null {
    const items = itemsIn(events, viewer, o.concierge, o.me, o.known);
    const seen = this.seen.get(thread);
    if (!seen) {
      this.seen.set(thread, new Set(items.map((i) => i.key)));
      return null;
    }
    // A question that went to someone else, or was settled, no longer counts.
    const held = this.unread.get(thread);
    for (const key of held?.keys() ?? []) if (routeFor(events, key.replace(/^route\|(.*)\|\d+$/, "$1")) && !items.some((i) => i.key === key)) held!.delete(key);
    if (held && !held.size) this.unread.delete(thread);
    const fresh: Item[] = [];
    for (const i of items) {
      if (seen.has(i.key)) continue;
      if (i.forAgent) {
        seen.add(i.key);
        continue;
      }
      const inChannel = !i.mentionsYou || !o.onScreen || o.onScreen(i);
      if (o.looking && inChannel === undefined) continue;
      const shown = o.looking && inChannel;
      seen.add(i.key);
      if (!shown) fresh.push(i);
    }
    if (!fresh.length) return null;
    const unread = this.unread.get(thread) ?? new Map<string, Item>();
    for (const i of fresh) unread.set(i.key, i);
    this.unread.set(thread, unread);
    const mentions = fresh.filter((i) => i.mentionsYou);
    const mention = mentions.at(-1);
    const others = mentions.length > 1 ? ` (+${mentions.length - 1} more)` : "";
    const opens = mention?.message ? { message: mention.message } : {};
    // In front, elsewhere in the window: only a mention is told, in the window itself.
    if (o.inFront) return mention ? { thread, title: `${mention.who} mentioned you${others}`, body: firstLine(mention.text), inApp: true, ...opens } : null;
    if (mention) {
      this.bannerAt.set(thread, o.now);
      return { thread, title: `${mention.who} mentioned you${others}`, body: firstLine(mention.text), ...opens };
    }
    // A post is an item only when it needs the person, marked or not.
    const ask = fresh.filter((i) => i.key.startsWith("posted|") || i.key.startsWith("route|") || needsPerson(i.text)).at(-1);
    if (!ask && o.now - (this.bannerAt.get(thread) ?? -Infinity) < QUIET_MS) return null;
    this.bannerAt.set(thread, o.now);
    const last = ask ?? fresh[fresh.length - 1];
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : "";
    return { thread, title: `${last.who}${more}`, body: firstLine(last.text), ...(last.message ? { message: last.message } : {}) };
  }

  /** The thread was looked at: what is new in it is read, but for a mention `onScreen` says
   *  isn't showing. */
  read(thread: string, onScreen?: OnScreen) {
    const unread = this.unread.get(thread);
    if (!unread) return;
    for (const [key, i] of unread) if (!i.mentionsYou || !onScreen || onScreen(i)) unread.delete(key);
    if (!unread.size) this.unread.delete(thread);
  }

  /** Forget threads no longer shown (a removed project, a room left). */
  keepOnly(threads: Set<string>) {
    for (const map of [this.seen, this.unread, this.bannerAt]) for (const id of map.keys()) if (!threads.has(id)) map.delete(id);
  }

  count(): number {
    let n = 0;
    for (const s of this.unread.values()) n += s.size;
    return n;
  }
}

// ---- wiring ----

const attention = new Attention();
let badge = 0;

/** Whether Yoke is the app in front, its window showing. */
export const inFront = () => document.visibilityState === "visible" && document.hasFocus();
const looking = (thread: string) => inFront() && state.mode.kind === "view" && state.view === "chat" && state.selected === thread;

function showBadge() {
  const n = attention.count();
  if (n === badge) return;
  badge = n;
  void call("set_badge", { count: n || null }).catch(() => {});
}

let ownHandles: (p: Project) => string[] = () => [];
/** How to find the handles that @-mention the viewer in a project: the chat, which knows them,
 *  says when it loads. */
export function mentionHandlesFrom(f: (p: Project) => string[]) {
  ownHandles = f;
}

let agentNames: (p: Project) => AgentNames = () => NO_AGENTS;
/** How to find who a message can speak to in a project besides the viewer: the chat says when it loads. */
export function agentNamesFrom(f: (p: Project) => AgentNames) {
  agentNames = f;
}

/** What the chat knows of a project's channels, which it says when it loads. */
export interface Channels {
  /** The channel message `id` is in; undefined when no channel is recorded for it, as for one in
   *  General or one that came since the channels were read. */
  of(project: string, id: string): string | undefined;
  /** The channel on screen; null when the chat shows the whole thread. */
  shown(project: string): string | null;
  /** Where the list of threads is shown instead of a channel: whether message `id` is in the thread open
   *  beside it. Null where a channel is shown. */
  listed?(project: string): ((id: string) => boolean) | null;
  /** Tells whether message `id` of the channel on screen, or with `answer` what answers it, is in a
   *  thread that isn't open, so only the thread's line shows. */
  folded?(project: string): (id: string, answer: boolean) => boolean;
  name(project: string, channel: string): string;
  /** Read the channels again. */
  refresh(project: string): Promise<void>;
}
let channels: Channels | null = null;
export function channelsFrom(c: Channels) {
  channels = c;
}

const idOf = (i: Item) => (i.message ?? "").split("#")[0];

/** Mentions whose project's channels were read since they came, so one with none recorded is in General. */
const settled = new Set<string>();

/** Which channel an item is in; undefined when that isn't known yet. */
function placeOf(thread: string, i: Item): string | undefined {
  return channels?.of(thread, idOf(i)) ?? (settled.has(`${thread}|${idOf(i)}`) ? GENERAL : undefined);
}
const onScreen = (thread: string): OnScreen => {
  // Worked out once for all the items looked at together.
  let folded: ReturnType<NonNullable<Channels["folded"]>> | undefined;
  return (i) => {
    const shown = channels?.shown(thread) ?? null;
    const drawn = () => !(folded ??= channels?.folded?.(thread))?.(idOf(i), !i.key.startsWith("sent|"));
    if (shown === null) return drawn();
    const place = placeOf(thread, i);
    if (place === undefined) return undefined;
    const inOpen = channels?.listed?.(thread);
    return inOpen ? inOpen(idOf(i)) : place === shown && drawn();
  };
};

/** Each thread whose channels are being read: the messages that read is for, those that came since
 *  it started, which need another, and the thread's newest events. */
const asking = new Map<string, { reading: Set<string>; next: Set<string>; events: ChatEvent[]; viewer: Author }>();

/** Read a thread's channels again for `ids`, then look at its newest events once more. */
async function askChannels(thread: string, ids: Set<string>, events: ChatEvent[], viewer: Author) {
  const had = asking.get(thread);
  if (had) {
    Object.assign(had, { events, viewer });
    for (const id of ids) if (!had.reading.has(id)) had.next.add(id);
    return;
  }
  const ask = { reading: ids, next: new Set<string>(), events, viewer };
  asking.set(thread, ask);
  while (ask.reading.size || ask.next.size) {
    await channels?.refresh(thread).catch(() => {});
    for (const id of ask.reading) settled.add(`${thread}|${id}`);
    ask.reading = ask.next;
    ask.next = new Set();
    noteThread(thread, ask.events, ask.viewer);
    readShown();
  }
  asking.delete(thread);
}

/** A thread's events, after any load or poll. */
export function noteThread(thread: string, events: ChatEvent[], viewer: Author) {
  const project = state.projects.find((p) => p.id === thread);
  const concierge = project ? conciergeName(project) : undefined;
  const me = project ? ownHandles(project) : [];
  const known = project ? agentNames(project) : undefined;
  const looks = looking(thread);
  const unplaced = new Set<string>();
  let place: string | undefined;
  const sees = onScreen(thread);
  const banner = attention.observe(thread, events, viewer, { looking: looks, inFront: inFront(), now: Date.now(), concierge, me, known, onScreen: (i) => {
    const shown = sees(i);
    // Told from elsewhere, it is asked for even while the chat has no channels, which may come before it is opened.
    if (shown === undefined || (!looks && channels && placeOf(thread, i) === undefined)) unplaced.add(idOf(i));
    else if (!shown) place = placeOf(thread, i);
    return shown;
  } });
  const ask = asking.get(thread);
  if (ask) Object.assign(ask, { events, viewer });
  // For one told from elsewhere too: opening it has to find its channel.
  if (unplaced.size) void askChannels(thread, unplaced, events, viewer);
  // In the project already, the channel says where; elsewhere in Yoke, or with no channels to see, the project does.
  const where = looks && place && channels?.shown(thread) ? `#${channels.name(thread, place)}` : project?.name;
  if (banner?.inApp) toast(`${banner.title}${where ? ` in ${where}` : ""}: ${banner.body}`, { plain: true });
  else if (banner) void call("notify", { ...banner, title: project ? `${banner.title} · ${project.name}` : banner.title }).catch(() => {});
  showBadge();
}

/** Task news told only by banner while Yoke was in the background, said again once it's in front. */
const unsaid: string[] = [];

/** Something about a task the person should hear: a banner that opens `thread` while Yoke is in
 *  the background, a notice in the window while it's in front. A banner may be off or missed, and a
 *  guest has no Inbox to find the news in later, so it is said in the window too when they're back. */
export function tellAboutTask(thread: string, title: string, body: string) {
  // A list of tasks starts on its own line, one task to a line.
  const line = !body ? title : body.includes("\n") ? `${title}:\n${body}` : `${title}: ${body}`;
  if (inFront()) return say(line);
  unsaid.push(line);
  void call("notify", { thread, title, body }).catch(() => {});
}

/** A host's news of a task's change: a banner that opens `thread` while Yoke is in the background,
 *  and nothing in the window, where the Inbox lists it until it's read. */
export function bannerAboutTask(thread: string, title: string, body: string) {
  if (!inFront()) void call("notify", { thread, title, body }).catch(() => {});
}

/** Someone's request waits for the host's Approve: a banner that opens the Inbox while Yoke is in
 *  the background, and a notice in the window while it's in front, unless the Inbox is on screen.
 *  `admitted`: they're let in, without which Approve can't go. */
export function tellAboutRequest(thread: string, news: string, admitted: boolean) {
  const name = state.projects.find((p) => p.id === thread)?.name;
  // Someone who only joined projects has no Inbox: what waits for them is in the chat.
  const inbox = state.role !== "guest";
  const body = !inbox ? "Approve or deny it in the chat." : admitted ? "Approve or deny it in the Inbox." : "Admit them in Share first, or deny it in the Inbox.";
  if (!inFront()) void call("notify", { thread, title: name ? `${news} · ${name}` : news, body, ...(inbox ? { inbox } : {}) }).catch(() => {});
  else if (!inboxShown()) toast(`${news}${name ? ` in ${name}` : ""}. ${body}`, { plain: true });
}

let said: string | null = null;
/** The last task news said in the window: shown with its line breaks, one task to a line. */
export function saidNews(): string | null {
  return said;
}

function say(line: string) {
  said = line;
  showNotice(line);
  // The Board keeps that line in sight, unless a narrow window has another pane over it. A long
  // chat has it far above what's on screen, and the other pages don't have it.
  if (state.mode.kind !== "view" || state.view !== "board" || document.querySelector("main")?.inert) toast(line, { lines: true, plain: true });
}

/** Yoke is in front again: say what only a banner told meanwhile, each once, one under another. */
function sayUnsaid() {
  if (!unsaid.length || !inFront()) return;
  say([...new Set(unsaid.splice(0))].join("\n"));
}

/** The viewer is looking at the selected thread (after a render, or when the window comes to the front). */
export function noteSeen(threads: Iterable<string>) {
  attention.keepOnly(new Set(threads));
  readShown();
}

/** What the chat on screen shows is read. */
function readShown() {
  const shown = state.selected;
  if (shown && looking(shown)) attention.read(shown, onScreen(shown));
  showBadge();
}

let showMessage: (project: string, key: string) => void = () => {};
/** How to bring a message into view in the chat: the chat, which draws it, says when it loads. */
export function showMessagesWith(f: (project: string, key: string) => void) {
  showMessage = f;
}

/** Bring message `key` into view in the chat, in its own channel. */
export const bringIntoView = (project: string, key: string) => showMessage(project, key);

let openTaskChat: (project: string, task: string) => void = () => {};
/** How to open a task's chat on the Board, for a banner about the task. */
export function openTaskChatWith(f: (project: string, task: string) => void) {
  openTaskChat = f;
}

/** A click on a banner opens its thread, and the message it is about when it names one, or the
 *  chat of the task it names; one about a request waiting on the host opens the Inbox. */
export function watchBanners(threads: () => Iterable<string>) {
  void listen<{ thread: string; message?: string | null; task?: string | null; inbox?: boolean }>("attention://open", (e) => {
    const { thread, task, inbox } = e.payload;
    if (inbox) {
      setMode({ kind: "inbox" });
      sayUnsaid();
      return;
    }
    if (task && state.projects.some((p) => p.id === thread)) {
      openTaskChat(thread, task);
      noteSeen(threads());
      sayUnsaid();
      return;
    }
    setMode({ kind: "view" });
    setView("chat");
    if (state.projects.some((p) => p.id === e.payload.thread)) select(e.payload.thread);
    if (e.payload.message) showMessage(e.payload.thread, e.payload.message);
    noteSeen(threads());
    sayUnsaid();
  });
  const back = () => {
    noteSeen(threads());
    sayUnsaid();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
}
