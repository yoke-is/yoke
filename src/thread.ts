import { pageSummary } from "./pageMediaLogic";
import { holdsPage, publishedPages, withPublishedPages } from "./pagePublicationLogic";
import { spelled } from "./spelledName";
import { readOnce } from "./readOnce";
import { isFrontReply } from "./frontLine";
import type { HandoffLine } from "./handoffLogic";
// Pure chat logic: the thread's events folded into turns, and @-mention routing.

import { beadReferences, referenceTokens } from "./beadReferenceLogic";
import { conciergeName } from "./agentLogic";
import { ALL_AGENTS } from "./groupMentionLogic";
import type { AgentChat } from "./agentChatLogic";
import { quotesImessage, withoutImessageMark } from "./imessageLogic";
import { beadIdsIn } from "./boardLogic";
import { routeBot, type BotSettings } from "./bots";
import type { Project } from "./logic";
import { closesCodeFence, codeFenceMarker, parseMarkdown, type Block, type Inline } from "./markdown";

/** Who sent a message. Lines recorded before authors existed are the host's. */
export interface Author {
  /** The room member id the relay authenticated; absent for the host outside a room. */
  id?: string;
  name: string;
  /** "notice": Yoke's own line to an agent on a task's Informed list, which wants no reply. */
  role: "host" | "guest" | "notice";
}

export const HOST: Author = { name: "", role: "host" };

/** Per thread array, what the passes over the whole thread worked out. A thread that changes is
 *  given a new array (each poll sets one), so an answer kept here stands while the array does; one
 *  grown in place, as `askersWaiting` also allows for, is worked out again. A long thread is asked
 *  the same things several times in one redraw, and again by each redraw. */
const perThread = new WeakMap<ChatEvent[], { length: number; answers: Map<string, unknown> }>();
function kept<T>(events: ChatEvent[], key: string, work: () => T): T {
  let held = perThread.get(events);
  if (!held || held.length !== events.length) perThread.set(events, (held = { length: events.length, answers: new Map() }));
  if (!held.answers.has(key)) held.answers.set(key, work());
  return held.answers.get(key) as T;
}

/** Per event, whether it only records what agents did among themselves: a ticket, a report, one
 *  added or stopped. Nearly all of a long thread is that. One that carries a mark of Yoke's (an ask,
 *  an urgent warning) can be the person's to act on, so it isn't. */
const routine = new WeakMap<ChatEvent, boolean>();
function isRoutine(e: ChatEvent): boolean {
  if (e.type !== "agent_chat" || !e.activity) return false;
  let is = routine.get(e);
  if (is === undefined) routine.set(e, (is = !e.reply_to && !e.thread && !e.from.person && !e.text.includes("<!-- yoke:")));
  return is;
}

/** The message `e` says may not have arrived, when it is Yoke's note of that, stored as a post
 *  (`unconfirmed_file` in src-tauri/src/chat.rs). It is a detail of that message, not a post. */
export const unconfirmedSend = (e: ChatEvent): string | undefined =>
  e.type === "posted" ? /^send-unconfirmed-(.+)\.md$/.exec(e.file)?.[1] : undefined;

/** For each array `talkIn` gave, the notes it left out by the message each is about. */
const unconfirmed = new WeakMap<ChatEvent[], ReadonlyMap<string, string>>();

/** `events` without the agents' routine records and Yoke's notes that a message may not have
 *  arrived, which the chat, the questions in it and the Inbox say nothing of, and where each one
 *  left stands in `events`. A record that another event names stays. Asked of its own answer, it
 *  gives the same array back. */
export function talkIn(events: ChatEvent[]): { talk: ChatEvent[]; at: readonly number[] } {
  return kept(events, "talkIn", () => {
    const named = new Set<string>();
    for (const e of events) {
      if (isRoutine(e)) continue;
      named.add(e.id);
      if (e.type === "agent_chat" && e.reply_to) named.add(e.reply_to);
    }
    const at: number[] = [];
    const notes = new Map<string, string>();
    events.forEach((e, i) => {
      const about = unconfirmedSend(e);
      if (about !== undefined) notes.set(about, e.id);
      else if (!isRoutine(e) || named.has(e.id)) at.push(i);
    });
    const talk = at.length === events.length ? events : at.map((i) => events[i]);
    if (notes.size) unconfirmed.set(talk, notes);
    return { talk, at };
  });
}

/** The event each drawn message's or reply's words came from, which `readPart` keeps its readings by. */
const behind = new WeakMap<ReplyPart | Turn, ChatEvent>();

/** The event a drawn message or reply is, whatever a reviewer's edit or a published page put in place
 *  of its words. */
export const eventOf = (r: ReplyPart | Turn): ChatEvent | undefined => behind.get(r);

/** The durable event behind a folded message, so cached readings survive another fold. */
export const sourceOfPart = (part: ReplyPart | Turn): object => behind.get(part) ?? part;

/** `readOnce` for a message or a reply as the chat draws it. */
export const readPart = <T>(r: ReplyPart | Turn, what: string, read: (text: string) => T): T => readOnce(sourceOfPart(r), r.text, what, read);

export type ChatEvent =
  | AgentChat
  /** `context`: what the user had selected in the window, sent ahead of `text`. */
  /** `cook`: the cook in `to`'s kitchen it went to. `group_id` ties one message's deliveries together.
   *  `unwatched`: Yoke's own setup message, sent as the host's, or a message to people (`toPeople`). */
  | { type: "sent"; id: string; at: number; text: string; to: string; label: string; context?: string; author?: Author; cook?: string; group_id?: string; unwatched?: boolean }
  | { type: "reply"; id: string; at: number; file: string; seq: number | null; is_final: boolean; text: string; from?: string }
  /** A message the Concierge posted unasked, from its outbox. */
  | { type: "posted"; id: string; at: number; file: string; text: string; /** The message it answers, by id. */ answers?: string }
  /** A line of an @-bot exchange over Plow: the message ("me"), a reply ("bot"), or a status "note". */
  | { type: "bot"; id: string; at: number; alias: string; role: "me" | "bot" | "note"; from: string; text: string; author?: Author }
  /** The host typed `text` into `cook`'s live session mid-task instead of queueing it; no answer is
   *  awaited. `entered`: false when Enter didn't go through, leaving the line in the agent's input. */
  | { type: "steered"; id: string; at: number; text: string; to: string; label: string; cook: string; entered: boolean; author?: Author }
  /** The host pressed Escape on `cook`, ending the turn it was in the middle of. */
  | { type: "interrupted"; id: string; at: number; to: string; label: string; cook: string; author?: Author }
  /** The human cancelled message `id` before it was answered; `deleted` when they deleted it before
   *  any agent replied, so it isn't shown to anyone. */
  | { type: "cancelled"; id: string; at: number; deleted?: boolean }
  /** `author` put `emoji` on the message whose reply source is `target`; `on` false takes it back. */
  | { type: "reaction"; id: string; at: number; target: string; emoji: string; on: boolean; author?: ReactionAuthor }
  /** `author` asked again for an answer to message `id`, which waits afresh from `at`. `resent`: its
   *  words went again, since its agent no longer had it; otherwise its agent was reminded of it.
   *  With a `retry` of `FROM_LIST`, nobody asked: only its ticket changed, or without a `ticket` nothing did. */
  | { type: "asked_again"; id: string; at: number; resent: boolean; ticket?: string; retry?: number; author?: Author }
  /** How far sending message `id` has got, which was saved before anything was sent; the latest one
   *  holds. `lead`: the agent it was for had left, so the project's lead, so labelled, has it. */
  | { type: "delivery"; id: string; at: number; attempt: number; state: "saved" | "sending" | "queued" | "unconfirmed" | "refused"; ticket?: string; lead?: string }
  /** The Concierge's reply `file` to message `id` was written by `model`, as its session log names it. */
  | { type: "model"; id: string; at: number; file: string; model: string };

/** Who reacted: a person, as any author, or an agent by its roster name. */
export type ReactionAuthor = Author | { id?: string; name: string; role: "agent" };

export interface ReplyPart {
  at: number;
  text: string;
  isFinal: boolean;
  /** Bot replies: who sent it, per Plow. */
  from?: string;
  /** A status line, not a reply. */
  note?: boolean;
  /** The front line wrote it: the first word on the message, before whoever it is passed to. */
  front?: boolean;
  /** The model that wrote it, as its agent's session log names it. */
  model?: string;
  /** Its event's `eventKey`, which a redraw doesn't change; `turn#n` can name another reply. */
  key: string;
  /** A reviewer's edit replaced the words: why, and what the agent first said. */
  review?: Review;
}

export interface Review {
  note: string;
  original: string;
}

/** Whether `e` is a message a person wrote to other people, naming no agent: `to_people` in
 *  src-tauri/src/chat/people.rs, which decides it as the message is sent. Yoke's own setup
 *  message is unwatched too, but is always the host's and mentions no one. One with no label had no
 *  agent in the project to go to. */
function toPeople(e: ChatEvent): boolean {
  if (e.type !== "sent" || !e.unwatched) return false;
  const role = (e.author ?? HOST).role;
  return role === "guest" || (role === "host" && (!e.label || authoredMentions(e.text).length > 0));
}

/** Whether `e` is a message to people that no agent was given: an invited person's
 *  (`given_to_no_agent` in src-tauri/src/chat/people.rs), or the host's own in a project without agents. */
function noAgent(e: ChatEvent): boolean {
  return e.type === "sent" && !e.label && !e.cook && toPeople(e);
}

/** One message from the human and what came back for it. */
export interface Turn {
  id: string;
  /** Written to people, not to an agent: no agent's answer is awaited, though one may come. */
  toPeople?: boolean;
  /** No agent was given it, so none can be told to drop it. */
  noAgent?: boolean;
  /** Shared by deliveries of one message. Each delivery keeps its own id for actions and replies. */
  group_id?: string;
  at: number;
  text: string;
  /** Project whose chief of staff got the message. */
  to: string;
  label: string;
  replies: ReplyPart[];
  answered: boolean;
  /** A front desk handoff has an outcome. The desk is no longer working this turn. */
  handedOff?: boolean;
  /** When a researcher's findings came for a message the lead handed it: the lead answers from then. */
  foundAt?: number;
  /** Set for a message to a bot (its alias); `to` is then empty. */
  bot?: string;
  /** Set for a message to one of `to`'s cooks (its kitchen name); `label` is how it's shown. */
  cook?: string;
  /** The selection's context block, for a message sent from a drag. */
  context?: string;
  /** It quotes the host's iMessage or an answer to one, so only they see it; `text` is without its mark. */
  quotesImessage?: true;
  author: Author;
  /** The Concierge posted it unasked: `text` is empty and its one reply is the message. */
  posted?: boolean;
  /** The message a posted one answers, by id. */
  answers?: string;
  /** Cancelled by the human before an answer came. */
  cancelled?: boolean;
  /** Cancelled because the host deleted it; a message to several agents shows until each send is. */
  deleted?: boolean;
  /** Typed into the cook's live session mid-task: "entered", or "typed" when Enter didn't go through. */
  steered?: "entered" | "typed";
  /** The host pressed Escape on the cook mid-turn; the turn has no words of its own. */
  interrupted?: boolean;
  /** The latest time someone asked again for an answer, and whether the words went again.
   *  `retry`: Yoke asked on its own, and this was its retry number, from 1. */
  askedAgain?: { at: number; resent: boolean; retry?: number };
  /** When a person last asked again for its answer. */
  askedByHand?: number;
  /** The id of Yoke's note that this send may not have arrived. */
  unconfirmed?: string;
  /** It is saved, and Yoke is still sending it: no agent is known to have it. */
  sending?: boolean;
  /** Yoke quit before it sent this and couldn't send it since: no agent has it. */
  notSent?: boolean;
  /** It was so once: the chat goes on showing it, whatever became of it since. */
  onceNotSent?: boolean;
}

/** Whether `viewer` wrote the turn, so it is drawn as "me". */
export function isMine(t: Turn, viewer: Author): boolean {
  return !t.posted && sameAuthor(t.author, viewer);
}

function sameAuthor(a: Author, viewer: Author): boolean {
  return a.role === viewer.role && (a.role === "host" || (!!a.id && a.id === viewer.id));
}

/** How a turn someone else wrote names them. */
export function authorName(a: Author): string {
  return spelled(a.name.trim()) || (a.role === "host" ? "Owner" : "Invited person");
}

/** How an agent is told its author's place: the project's owner, someone invited to it, or Yoke itself.
 *  What a person reads says the role instead (`placeBefore` in components/personPanel.ts). */
export function authorPlace(a: Author): string {
  return a.role === "notice" ? "automatic" : a.role === "host" ? "owner" : "invited";
}

/**
 * The message `mine` waits behind, only when the thread shows it is ahead in the same agent's
 * line (an agent takes its tickets in order): the earliest one someone else sent that agent
 * before it that is still open. Not one handed off, or handed back since, one past the 10 minutes the thread calls
 * slow, one that needs no answer (`answerless`, such as a reaction), or one the agent moved past
 * by answering a later message. A message whose agent isn't known yet (`to` unset, as one still
 * in the outbox) waits behind nobody Yoke can name.
 */
export function queuedBehind(all: Turn[], mine: { id?: string; at: number; to?: string; cook?: string }, viewer: Author, now: number, answerless: (t: Turn) => boolean = () => false): Turn | null {
  if (mine.to === undefined) return null;
  const sameAgent = (t: Turn) => !t.bot && !t.posted && !t.toPeople && !t.notSent && !answerless(t) && t.to === mine.to && (t.cook ?? "") === (mine.cook ?? "");
  const before = all.filter((t) => t.id !== mine.id && t.at <= mine.at && sameAgent(t));
  return before.find((t, i) =>
    !t.answered && !t.cancelled && !t.handedOff && (t.foundAt ?? 0) <= mine.at && !isMine(t, viewer) && now - Math.max(t.at, t.foundAt ?? 0) < SLOW_MS
    && !before.slice(i + 1).some((later) => later.answered && !later.steered && !later.interrupted),
  ) ?? null;
}

/** How the front desk's handoff receipt starts: the desk is no longer working the message. */
const RECEIPT = "<!-- yoke:front-desk-receipt -->";

/** After this long with no answer the thread says so and offers "Ask again", if Yoke's own tries
 *  haven't made it say so already (`noAnswerYet`). */
export const SLOW_MS = 10 * 60 * 1000;

export function turns(events: ChatEvent[]): Turn[] {
  const { talk } = talkIn(events);
  return kept(talk, "turns", () => buildTurns(talk)).slice();
}

/** Per event, its words with their page cards opening the builds `published` names. Only the newest:
 *  a card can hold a picture of several MB. */
const rewritten = new WeakMap<object, { from: string; published: string; text: string }>();

function buildTurns(events: ChatEvent[]): Turn[] {
  const out: Turn[] = [];
  // Messages their sender deleted, shown to no one here: nor is a deleted edit put in its post.
  const deleted = deletedIds(events);
  const gone = goneFrom(events);
  const byId = new Map<string, Turn>();
  const posts = new Map<string, Turn>();
  const notes = unconfirmed.get(events);
  const part = <T extends ReplyPart | Turn>(e: ChatEvent, r: T): T => {
    behind.set(r, e);
    return r;
  };
  for (const e of events) {
    if (e.type === "sent") {
      const t: Turn = { id: e.id, at: e.at, text: e.text, to: e.to, label: e.label, replies: [], answered: e.author?.role === "notice", author: e.author ?? HOST };
      if (t.author.role === "host" && quotesImessage(e.text)) {
        t.text = readOnce(e, e.text, "unmarked", withoutImessageMark);
        t.quotesImessage = true;
      }
      const note = notes?.get(e.id);
      if (note !== undefined) t.unconfirmed = note;
      if (e.context) t.context = e.context;
      if (e.cook) t.cook = e.cook;
      if (e.group_id) t.group_id = e.group_id;
      if (toPeople(e)) t.toPeople = true;
      if (noAgent(e)) t.noAgent = true;
      byId.set(e.id, t);
      out.push(part(e, t));
    } else if (e.type === "bot" && e.role === "me") {
      // Bot exchanges are never polled for, so they count as answered.
      const t: Turn = { id: e.id, at: e.at, text: e.text, to: "", label: `@${e.alias}`, replies: [], answered: true, bot: e.alias, author: e.author ?? HOST };
      byId.set(e.id, t);
      out.push(part(e, t));
    } else if (e.type === "interrupted") {
      out.push({ id: e.id, at: e.at, text: "", to: e.to, label: e.label, cook: e.cook, replies: [], answered: true, interrupted: true, author: e.author ?? HOST });
    } else if (e.type === "steered") {
      // No ticket, so no report: nothing waits on an answer.
      out.push(part(e, { id: e.id, at: e.at, text: e.text, to: e.to, label: e.label, cook: e.cook, replies: [], answered: true, steered: e.entered ? "entered" : "typed", author: e.author ?? HOST }));
    } else if (e.type === "posted" && !gone(e)) {
      if (onlyExpired(e, e.text)) continue;
      const edit = postedEdit(e, e.text);
      const target = edit && posts.get(edit.of);
      if (edit && target && applyEdit(target.replies[0], e, edit.words)) continue;
      const t: Turn = { id: e.id, at: e.at, text: "", to: "", label: "", replies: [part(e, { key: eventKey(e), at: e.at, text: e.text, isFinal: true })], answered: true, posted: true, author: HOST };
      if (e.answers) t.answers = e.answers;
      if (!posts.has(e.id)) posts.set(e.id, t);
      out.push(t);
    }
  }
  const seen = new Set<string>();
  const models = new Map(events.flatMap((e) => (e.type === "model" ? [[`${e.id}/${e.file}`, e.model] as const] : [])));
  for (const e of events) {
    if (e.type === "bot" && e.role !== "me") {
      byId.get(e.id)?.replies.push(part(e, { key: eventKey(e), at: e.at, text: e.text, isFinal: true, from: e.from, note: e.role === "note" }));
      continue;
    }
    if (e.type === "asked_again") {
      if (e.retry === FROM_LIST) continue;
      const asked = byId.get(e.id);
      if (asked && !e.retry) asked.askedByHand = Math.max(e.at, asked.askedByHand ?? 0);
      if (asked && e.at >= (asked.askedAgain?.at ?? 0)) asked.askedAgain = { at: e.at, resent: e.resent, ...(e.retry ? { retry: e.retry } : {}) };
      continue;
    }
    if (e.type === "delivery") {
      const sent = byId.get(e.id);
      if (sent) {
        sent.sending = e.state === "saved" || e.state === "sending";
        sent.notSent = e.state === "refused";
        if (sent.notSent) sent.onceNotSent = true;
      }
      if (sent && e.lead !== undefined) {
        sent.label = e.lead;
        delete sent.cook;
      }
      continue;
    }
    if (e.type === "cancelled") {
      const c = byId.get(e.id);
      if (c) c.cancelled = true;
      if (c && e.deleted) c.deleted = true;
      continue;
    }
    const t = e.type === "reply" ? byId.get(e.id) : undefined;
    if (!t || e.type !== "reply") continue;
    if (deletedAnswer(e, deleted)) {
      // It was answered: nothing waits on its agent.
      t.answered ||= e.is_final;
      continue;
    }
    // Two writers (the app and yoke-chat) can record the same file once each.
    if (seen.has(`${e.id}/${e.file}`)) continue;
    seen.add(`${e.id}/${e.file}`);
    if (!e.is_final && e.text.startsWith(RECEIPT)) {
      t.handedOff = true;
      t.replies.push(part(e, { key: eventKey(e), at: e.at, text: e.text.slice(RECEIPT.length), isFinal: false, note: true }));
    } else {
      t.replies.push(part(e, { key: eventKey(e), at: e.at, text: e.text, isFinal: e.is_final, ...(isFrontReply(e) ? { front: true } : {}), ...(e.from ? { from: e.from } : {}), ...(models.has(`${e.id}/${e.file}`) ? { model: models.get(`${e.id}/${e.file}`) } : {}) }));
      t.answered ||= e.is_final;
      // A researcher's findings on what the lead handed it: the message waits for the lead again.
      if (e.from && !e.is_final && !isFrontReply(e)) [t.handedOff, t.foundAt] = [false, e.at];
    }
  }
  // Progress notes in order, the answer last.
  for (const t of out) t.replies.sort((a, b) => Number(a.isFinal) - Number(b.isFinal) || a.at - b.at);
  for (const t of out) t.replies = withEdits(t.id, t.replies);
  // Two bot lines can share an event key (same exchange, same ms): number the later ones.
  for (const t of out) {
    const count = new Map<string, number>();
    for (const r of t.replies) {
      const n = count.get(r.key) ?? 0;
      count.set(r.key, n + 1);
      if (n) r.key = `${r.key}#${n}`;
    }
  }
  const publications = publishedPages(events);
  if (publications.length) {
    // The rewrite follows these fields alone (`publishedPage`).
    const published = `published ${JSON.stringify(publications.map((p) => [p.id, p.src, p.publishedFrom, p.revision]))}`;
    const withPages = (r: ReplyPart | Turn) => {
      if (!readPart(r, "holdsPage", holdsPage)) return r.text;
      const e = behind.get(r) ?? r;
      let had = rewritten.get(e);
      if (had?.from !== r.text || had.published !== published) rewritten.set(e, (had = { from: r.text, published, text: withPublishedPages(r.text, publications) }));
      return had.text;
    };
    for (const turn of out) {
      turn.text = withPages(turn);
      for (const reply of turn.replies) reply.text = withPages(reply);
    }
  }
  const hidden = hiddenIds(events);
  return hidden.size ? out.filter((t) => !hidden.has(t.id)) : out;
}

/** What a busy lead's waiting line says about a message sent to it that no word yet shows it
 *  started on. `queued` is how many tickets its swarm says wait behind its current turn, from a read
 *  that began after the message was sent (`null` when there is none yet). That count is the lead's,
 *  not the message's place: its current turn may be this very message, so the line says what the
 *  count says about the lead and nothing about which ticket comes next. */
export function busyLeadLine(name: string, queued: number | null | undefined): string {
  if (queued && queued > 0) return `Waiting for ${name}, who is busy with ${queued} ${queued === 1 ? "ticket" : "tickets"} waiting`;
  return `Waiting for ${name}, who is busy`;
}

/** How many times Yoke asks again on its own for an unanswered message (`RETRIES` in
 *  src-tauri/src/chat/ask_again.rs). */
export const AUTO_RETRIES = 13;
/** The `retry` of a message that joined another's ticket and went again as its own (`FROM_LIST` in
 *  src-tauri/src/chat.rs): no retry, and not a person asking. */
export const FROM_LIST = 0;
/** After this many the thread says there is no answer: about five minutes after the message. */
const TELL_AFTER = 5;

/** What the thread says of a message Yoke has asked for again on its own often enough with no final
 *  answer; else null. `started`: its agent has written something on it. `stopped`: Yoke asks no more,
 *  after its last try or once it no longer looks for the answer (`over`). */
export function noAnswerYet(t: Turn, now: number): { tries: number; at: number; started: boolean; stopped: boolean; over: boolean } | null {
  const { retry, at } = t.askedAgain ?? {};
  if (!retry || !at || retry < TELL_AFTER) return null;
  const over = !lookedFor(t, now);
  return { tries: retry, at, started: t.replies.some((r) => !r.note && !r.from), stopped: over || retry >= AUTO_RETRIES, over };
}

/** `noAnswerYet` once Yoke has stopped asking and 10 minutes have passed since its last ask: no more
 *  tries come, so the person has to act. Else null. */
export function retriesRanOut(t: Turn, now: number): ReturnType<typeof noAnswerYet> {
  const none = waitState(t, now) === "slow" ? noAnswerYet(t, now) : null;
  return none?.stopped ? none : null;
}

export function waitState(t: Turn, now: number): "answered" | "cancelled" | "working" | "slow" {
  if (t.answered) return "answered";
  if (t.cancelled) return "cancelled";
  // An answer may come, but nobody waits on one.
  if (t.toPeople) return "answered";
  return now - waitingSince(t) >= SLOW_MS ? "slow" : "working";
}

/** When the turn's current wait began: when it was sent, last asked again, or handed back with findings. */
export function waitingSince(t: Turn): number {
  return Math.max(t.at, t.askedAgain?.at ?? 0, t.foundAt ?? 0);
}

/** Whether Yoke still looks for `t`'s answer: for a day after it was sent or a person last asked. */
export const lookedFor = (t: Turn, now: number) => now - (t.askedByHand ?? t.at) < 24 * 3600 * 1000;

/** Whether a person's message still waits for an agent's answer. Steers, a front desk's handoff, Yoke's
 *  notices and what never went to an agent don't. */
export const awaitsAgent = (t: Turn): boolean => !t.posted && !t.steered && !t.interrupted && !t.handedOff && !t.toPeople && t.author.role !== "notice" && !t.answered && !t.cancelled && !t.deleted && !t.notSent;

/** How long the oldest message a person sent `project`'s Concierge has waited for its answer, or
 *  null when none waits. Messages to one of its agents by name, steers and Yoke's notices aren't
 *  in its queue. */
export function oldestWaiting(all: readonly Turn[], project: string, now: number): number | null {
  const open = all.filter((t) => t.to === project && !t.cook && !t.bot && awaitsAgent(t) && lookedFor(t, now));
  return open.length ? now - Math.min(...open.map((t) => t.at)) : null;
}

/** "45 s", "1 min 12 s", "1 h 3 min". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

// ---- @-mentions ----

export interface Mentionable {
  handle: string;
  project: string;
  /** Who answers, as the thread labels them. */
  label: string;
  /** The handle is the name the person gave an agent, not its own; it may hold spaces. */
  given?: true;
  /** Two agents have this given name, so it means neither. */
  shared?: true;
}

/** Where a message goes. */
export type Target =
  | { kind: "kitchen"; project: string; label: string }
  /** A cook by its kitchen name. Single-recipient routing removes the leading @name from `body`. */
  | { kind: "cook"; project: string; cook: string; label: string; body: string }
  /** A Plow-chat bot; `body` is the text without the leading @alias. */
  | { kind: "bot"; alias: string; body: string }
  /** `@grok…` with no such bot configured. */
  | { kind: "setup"; alias: string };

/** A Concierge or an agent: who of a swarm a message reaches. */
export type SwarmTarget = Extract<Target, { kind: "kitchen" | "cook" }>;
/** A leading Plow alias, set up or not. */
export type BotTarget = Extract<Target, { kind: "bot" | "setup" }>;
/** Where a host message goes: one Plow bot alone, or only Concierges and agents, never both. */
export type Routes = [BotTarget] | SwarmTarget[];

/** Whether `r` goes to a Plow bot (or an alias not set up), and so to no one in a swarm. */
export function isBotRoute(r: Routes): r is [BotTarget] {
  return r.length === 1 && (r[0].kind === "bot" || r[0].kind === "setup");
}

/** `t` alone as a route. Both arms build `[t]`: the test narrows `t`, so each arm is typed as its own side of `Routes`. */
export function routeOf(t: Target): Routes {
  return t.kind === "bot" || t.kind === "setup" ? [t] : [t];
}

/** The project's Concierge, as the thread labels it. */
export function chiefLabel(p: Project): string {
  return conciergeName(p);
}

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Every project's Concierge, by its name (e.g. "AP", else "Concierge") and its
 * project's slug. `here` comes first, so a name two projects share means here's.
 */
export function mentionables(projects: Project[], here?: Project): Mentionable[] {
  const out: Mentionable[] = [];
  const seen = new Set<string>();
  const ordered = here ? [here, ...projects.filter((p) => p.id !== here.id)] : projects;
  for (const p of ordered) {
    for (const handle of [conciergeName(p), slug(p.name)]) {
      if (!handle || /\s/.test(handle) || seen.has(handle.toLowerCase())) continue;
      seen.add(handle.toLowerCase());
      out.push({ handle, project: p.id, label: chiefLabel(p) });
    }
  }
  return out;
}

export const NO_BOTS: BotSettings = { aliases: {}, plow_home: null };

// A handle is letters (with their marks), digits and underscores in any script, joined by "." or
// "-". It ends in one of those, so "@AP." and "@AP," mean AP.
// Zero-width joiners (U+200C, U+200D) belong inside some Persian and Indic names.
const HANDLE = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.\u200C\u200D-]*[\p{L}\p{M}\p{N}_])?`;
const WORD = new RegExp(HANDLE, "uy");
const MENTION_START = /(?<!\S)@/gu;
const AFTER_LEADING = String.raw`([.,:;!?]*(?=\s|$)|[，。：；！？、]+)`;
const LEADING_MENTION = new RegExp(String.raw`^\s*@(${HANDLE})${AFTER_LEADING}`, "u");
const LEADING_END = new RegExp(AFTER_LEADING, "uy");

// Scripts whose letters a handle keeps together. A letter in none of them belongs to "other".
const SCRIPTS = ["Latin", "Cyrillic", "Greek", "Armenian", "Georgian", "Hebrew", "Arabic", "Thaana", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala", "Thai", "Lao", "Tibetan", "Myanmar", "Khmer", "Ethiopic", "Hangul", "Hiragana", "Katakana", "Han"]
  .map((name) => new RegExp(String.raw`\p{scx=${name}}`, "u"));
const inScript = (script: RegExp | null, c: string) => (script ? script.test(c) : !SCRIPTS.some((r) => r.test(c)));
/** Letters that belong to no one script, such as the Hawaiian ʻokina: a handle leaves them out
 *  ("ʻOlina" is @Olina), and a mention reads past them. */
const SHARED_LETTER = /(?=[\p{Script=Common}\p{Script=Inherited}])\p{L}/u;
const shared = (c: string) => SHARED_LETTER.test(c) && !SCRIPTS.some((r) => r.test(c));

/** `word` up to where its letters change script, without a trailing "." or "-". Chinese and
 *  Japanese put no space after a name and Korean adds particles to it, so "@AP帮我看看" is AP,
 *  "@chefさん" chef and "@AP에게" AP. A "." or "-" may join runs in different scripts
 *  ("@田中-さくら", "@李-Lei"), as whole-name handles do. */
function oneScript(word: string): string {
  return handleIn(word)[0];
}

/** `oneScript(word)`, then, longest first, the handles it holds that end where a "." or "-" led
 *  into another script: "@AP-у" (a Russian case ending) can mean AP. */
function handleIn(word: string): string[] {
  let script: RegExp | null | undefined;
  let before: RegExp | null | undefined;
  let beforeEnd = 0;
  const cuts: number[] = [];
  let at = 0;
  let end = 0;
  for (const c of word) {
    if (/\p{L}/u.test(c) && !shared(c)) {
      if (script === undefined) {
        script = SCRIPTS.find((r) => r.test(c)) ?? null;
        if (before !== undefined && before !== script) cuts.push(beforeEnd);
      } else if (!inScript(script, c)) break;
    }
    at += c.length;
    if (c === "." || c === "-") {
      if (script !== undefined) [before, beforeEnd] = [script, end];
      script = undefined;
    } else end = at;
  }
  return [end, ...cuts.reverse()].map((cut) => word.slice(0, cut));
}

/** `word` cut where its letters change script, the pieces joined by "-", so it reads whole as a
 *  handle ("あい子" is あい-子). */
export function scriptRuns(word: string): string {
  const runs: string[] = [];
  for (let rest = word; rest; ) {
    const run = oneScript(rest) || rest;
    runs.push(run);
    rest = rest.slice(run.length).replace(/^[.-]+/, "");
  }
  return runs.join("-");
}

const FOLDED: Record<string, string> = { ł: "l", ø: "o", đ: "d", ς: "σ" };

/** What two handles are compared by: case and Latin accents aside, so "@Zoë" and "@zoe" are the
 *  same handle, as are "@Łukasz" and "@Lukasz". Greek's final sigma is a sigma, so "@ΟΔΥΣ"
 *  still completes Οδυσσευς. */
export function mentionKey(handle: string): string {
  return withoutShared(handle).normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC").toLowerCase().replace(/[łøđς]/g, (c) => FOLDED[c]);
}

/** `text` without letters that belong to no one script. */
export function withoutShared(text: string): string {
  return Array.from(text).filter((c) => !shared(c)).join("");
}

/** `mentionKey` of a name that may hold spaces, however many are written between its words. */
export function nameKey(name: string): string {
  return mentionKey(name.trim().replace(/\s+/g, " "));
}

/** The handle that starts at `at` in `text`, as written, before any change of script is cut. */
function wordAt(text: string, at: number): string {
  WORD.lastIndex = at;
  return WORD.exec(text)?.[0] ?? "";
}

/** The names among `known` that no one-word handle can spell ("Fern Helper"), as `nameKey`s, longest first. */
function phrasesOf(known: readonly Mentionable[]): string[] {
  return known
    .filter(({ handle }) => wordAt(handle, 0) !== handle || oneScript(handle) !== handle)
    .map(({ handle }) => nameKey(handle))
    .sort((a, b) => b.length - a.length);
}

/** Whether a name can end at `end` in `text`: what follows doesn't go on with its last word, by a
 *  handle's rules. A closing "_" of Markdown does not. */
function endsName(text: string, end: number): boolean {
  const last = /[\p{L}\p{N}_]\p{M}*$/u.exec(text.slice(0, end))?.[0];
  if (!last) return !/^[\p{L}\p{M}\p{N}]/u.test(text.slice(end, end + 2));
  const word = wordAt(text, end - last.length);
  return handleIn(word).includes(last) || word.replace(/_+$/, "") === last;
}

/** The longest of `phrases` written at `at` in `text`, on one line, as written there. */
function phraseAt(text: string, at: number, phrases: readonly string[]): string | undefined {
  for (const key of phrases) {
    const run = new RegExp(String.raw`\S+(?:[ \t\u00a0]+\S+){${key.split(" ").length - 1}}`, "uy");
    run.lastIndex = at;
    const written = run.exec(text)?.[0];
    if (!written || !nameKey(written).startsWith(key)) continue;
    for (let end = written.length; end > 0 && /\S/.test(written[end - 1]); end--) {
      if (nameKey(written.slice(0, end)) === key && endsName(text, at + end)) return written.slice(0, end);
    }
  }
  return undefined;
}

/** Each @handle written in `text`, where it starts (at its "@") and as written. One of `phrases`
 *  comes before the one-word handle it starts with. */
function mentionsIn(text: string, knows?: (key: string) => boolean, phrases: readonly string[] = []): { at: number; handle: string }[] {
  const out: { at: number; handle: string }[] = [];
  for (const { index: at } of text.matchAll(MENTION_START)) {
    const last = out[out.length - 1];
    if (last && at < last.at + 1 + last.handle.length) continue;
    const phrase = phrases.length ? phraseAt(text, at + 1, phrases) : undefined;
    const handles = phrase ? [phrase] : handleIn(wordAt(text, at + 1));
    const handle = (knows && handles.find((h) => knows(mentionKey(h)))) || handles[0];
    if (handle) out.push({ at, handle });
  }
  return out;
}

export function leadingMention(text: string): RegExpMatchArray | null {
  return LEADING_MENTION.exec(text);
}

/** The @name `text` opens with, where `known` can hold names with spaces: its `nameKey`, where the
 *  name ends, and where the words after it and its punctuation start. */
export function leadingName(text: string, known: readonly Mentionable[]): { key: string; end: number; after: number } | null {
  const at = /^\s*@/.exec(text)?.[0].length;
  if (at === undefined) return null;
  const phrase = phraseAt(text, at, phrasesOf(known));
  if (phrase) {
    const end = at + phrase.length;
    LEADING_END.lastIndex = end;
    const tail = LEADING_END.exec(text);
    return tail && { key: nameKey(phrase), end, after: end + tail[0].length };
  }
  const word = leadingMention(text);
  return word && { key: mentionKey(word[1]), end: word[0].length - word[2].length, after: word[0].length };
}

/** The one of `cooks` whose @name, its own or the one it was given, `text` opens with, and where that
 *  name and its punctuation end. `among`: the names of other agents a message here can reach, one of
 *  which can start with a name of theirs. */
export function leadingCook<C extends { name: string; label?: string }>(text: string, cooks: readonly C[], among: readonly Mentionable[] = []): { cook: C; end: number; after: number } | null {
  const known = cookMentionables("", cooks.map(({ name, label }) => ({ name, label: label ?? name })));
  const lead = leadingName(text, [...known, ...among]);
  const hit = lead && known.find((k) => !k.shared && nameKey(k.handle) === lead.key);
  const cook = hit && cooks.find((c) => c.name === hit.cook);
  return lead && cook ? { cook, end: lead.end, after: lead.after } : null;
}

/**
 * A leading mention of a chief of staff wins; then a leading @bot; otherwise
 * the first @-mention of a chief of staff anywhere, else the thread's own.
 */
export function route(text: string, here: Project, projects: Project[], bots: BotSettings = NO_BOTS, cooks: Cook[] = []): Target {
  const known = mentionables(projects, here);
  const agents = cookMentionables(here.id, cooks);
  const lead = leadingName(text, [...known, ...agents])?.key;
  if (!lead || !known.some((k) => mentionKey(k.handle) === lead)) {
    // A message that starts with a cook's name goes to that cook; one that only mentions it, to the Concierge.
    const led = leadingCook(text, cooks);
    if (led) return { kind: "cook", project: here.id, cook: led.cook.name, label: led.cook.label, body: text.slice(led.end).trim() };
    const bot = agents.some((k) => nameKey(k.handle) === lead) ? null : routeBot(text, bots);
    if (bot) return bot;
  }
  const keys = new Set(known.map((k) => mentionKey(k.handle)));
  for (const handle of authoredMentions(text, (k) => keys.has(k), agents)) {
    const hit = known.find((k) => mentionKey(k.handle) === handle);
    if (hit) return { kind: "kitchen", project: hit.project, label: hit.label };
  }
  return { kind: "kitchen", project: here.id, label: chiefLabel(here) };
}

type RecipientMention = Mentionable & { cook?: string };
type CooksFor = (project: Project) => readonly Cook[];

/** `cooks` of `project` as handles, less those in `seen`, which it adds to: each one's own name, then
 *  the names they were given. A given name two of them have is `shared`. */
function cookHandles(project: string, cooks: readonly Cook[], seen: Set<string>): (RecipientMention & { cook: string })[] {
  const out: (RecipientMention & { cook: string })[] = [];
  for (const { name, label } of cooks) {
    const key = mentionKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ handle: name, project, label, cook: name });
  }
  const given = new Map<string, RecipientMention & { cook: string }>();
  for (const { name, label } of cooks) {
    const key = nameKey(label);
    if (!key || seen.has(key)) continue;
    const other = given.get(key);
    if (other) other.shared = true;
    else given.set(key, { handle: label, project, label, cook: name, given: true });
  }
  for (const [key, mention] of given) {
    seen.add(key);
    out.push(mention);
  }
  return out;
}

/** One recipient per handle. Concierge handles keep their precedence and local cooks win ties with other kitchens. */
export function recipientMentions(here: Project, projects: Project[], cooksFor: CooksFor = () => []): RecipientMention[] {
  const known: RecipientMention[] = mentionables(projects, here);
  const seen = new Set(known.map(({ handle }) => mentionKey(handle)));
  for (const project of [here, ...projects.filter((p) => p.id !== here.id)]) known.push(...cookHandles(project.id, cooksFor(project), seen));
  return known;
}

/** Mask code and Markdown quote lines in place, preserving offsets and word boundaries. */
export function mentionSource(text: string): string {
  const mask = (span: string) => span.replace(/[^\r\n]/g, "\0");
  let fence: string | undefined;
  const prose = text.split("\n").map((line) => {
    if (fence) {
      if (closesCodeFence(line, fence)) fence = undefined;
      return mask(line);
    }
    fence = codeFenceMarker(line);
    return fence || /^[ \t]*>(?:[ \t]|$)/.test(line) ? mask(line) : line;
  }).join("\n");
  return prose.split(/(\r?\n[ \t]*\r?\n)/).map((paragraph) =>
    paragraph.replace(/(?<![\\\x60])(\x60+)(?!\x60)[^\0]*?(?<!\x60)\1(?!\x60)/g, mask),
  ).join("");
}

/** The recipient handles written outside code and quoted lines, as `mentionKey`s. Where a
 *  mention could mean more than one handle, `knows` picks the longest it knows. A name with spaces
 *  among `known` is read whole, never as its first word. */
export function authoredMentions(text: string, knows?: (key: string) => boolean, known: readonly Mentionable[] = []): string[] {
  // Most messages of a long thread mention no one, and masking their code and quotes is the slow part.
  if (!text.includes("@")) return [];
  return mentionsIn(mentionSource(text), knows, phrasesOf(known)).map((m) => nameKey(m.handle));
}

/** The distinct swarm recipients of a host message, in mention order. Leading Plow aliases use their own chat.
 *  `allAgents`: the group handles that still reach every agent here (see groupMentionLogic.ts);
 *  one a person answers to is theirs. With no @-mention, a message that speaks to one of `here`'s
 *  agents by plain name (`addressedCook`), a researcher aside, or answers `answering`
 *  (`answeredCook`), goes to that agent. */
export function routes(text: string, here: Project, projects: Project[], bots: BotSettings = NO_BOTS, cooksFor?: CooksFor, allAgents: readonly string[] = ALL_AGENTS, answering?: string): Routes {
  const recipients = recipientMentions(here, projects, cooksFor);
  const known = new Map(recipients.map((m) => [nameKey(m.handle), m]));
  const lead = leadingName(text, recipients)?.key ?? "";
  const first = known.get(lead);
  if (!first || (first.cook && first.project !== here.id)) {
    // A remote cook newly available by name doesn't shadow a configured leading Plow alias.
    const bot = routeBot(text, bots);
    if (bot && (!first || bot.kind === "bot")) return [bot];
  }
  const targets: SwarmTarget[] = [];
  const seen = new Set<string>();
  // @all and @all-agents, unless an agent or a person answers to that name, reach this project's Concierge and each of its agents.
  const everyAgent: RecipientMention[] = [{ handle: "", project: here.id, label: chiefLabel(here) }, ...(cooksFor?.(here) ?? []).map((c) => ({ handle: c.name, project: here.id, label: c.label, cook: c.name }))];
  for (const handle of authoredMentions(text, (k) => known.has(k) || allAgents.includes(k), recipients)) {
    const recipient = known.get(handle);
    if (recipient?.shared) continue;
    const reached = recipient ? [recipient] : allAgents.includes(handle) ? everyAgent : [];
    for (const { project, cook, label } of reached) {
      const key = JSON.stringify([project, cook]);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(cook ? { kind: "cook", project, cook, label, body: text } : { kind: "kitchen", project, label });
    }
  }
  if (targets.length) return targets;
  const local = cooksFor?.(here) ?? [];
  const named = addressedCook(text, local.filter((c) => !c.researcher)) ?? local.find((c) => mentionKey(c.name) === mentionKey(answering ?? ""));
  return named
    ? [{ kind: "cook", project: here.id, cook: named.name, label: named.label, body: text }]
    : [{ kind: "kitchen", project: here.id, label: chiefLabel(here) }];
}

const GREETING_WORD = String.raw`(?:hey|hi|hello|ok|okay|so|thanks|thank you)`;
// Words that turn a leading name into a request without a comma: "otter can you…", "otter please…".
const ASKING = String.raw`(?:(?:can|could|would|will) you|please|pls)`;

/** Bold, italic and strikethrough marks beside words: "**otter:** look" speaks to otter. A list's star has a space after it. */
const EMPHASIS = /(?<=\S)\*+|\*+(?=\S)|~~/gu;
const UNDERSCORES = /(?<![\p{L}\p{N}_])_+(?=\S)|(?<=\S)_+(?![\p{L}\p{N}_])/gu;

/**
 * The project's own agent that `text` speaks to by plain name, with no "@": one it opens with
 * ("otter, can you…", "Hey otter: …", "otter can you…") or closes on after a comma ("…, otter?").
 * A name in passing ("ask otter about it", "otter's PR") addresses no one, and neither does a given
 * name another agent has too. Code and quoted lines don't count, as with @-mentions.
 */
export function addressedCook(text: string, cooks: readonly Cook[]): Cook | undefined {
  const prose = mentionSource(text).replace(/\0+/g, " ").replace(EMPHASIS, "");
  // An underscore can be a mark or the name's own.
  return spokenTo(prose, cooks) ?? spokenTo(prose.replace(UNDERSCORES, ""), cooks);
}

function spokenTo(prose: string, cooks: readonly Cook[]): Cook | undefined {
  for (const cook of cooks) {
    for (const said of new Set([cook.name, cook.label])) {
      if (!said || /\s/.test(said)) continue;
      if (said !== cook.name && cooks.some((c) => c !== cook && [c.name, c.label].some((n) => nameKey(n) === nameKey(said)))) continue;
      const name = said.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const opens = new RegExp(String.raw`^\s*(?:${GREETING_WORD}[,!]?\s+)?${name}(?:\s*[,:!—–]|\s+-\s|\s+${ASKING}\b)`, "iu");
      const closes = new RegExp(String.raw`,\s*${name}\s*[?.!]*\s*$`, "iu");
      if (opens.test(prose) || closes.test(prose)) return cook;
    }
  }
  return undefined;
}

/** How long an agent's question keeps catching the next message: past it, the person has likely moved on. */
export const ANSWER_WINDOW_MS = 10 * 60_000;

/**
 * The cook in `here` whose message `viewer`'s next message answers: the one a chosen Reply quotes,
 * else the one whose final reply, ending in a question asked in the last `ANSWER_WINDOW_MS`, is the
 * newest thing in the thread and answers a message `viewer` sent it. None for a Reply to what the
 * Concierge said: it goes to the Concierge, whoever asked something since. A message written
 * `inThread` that quotes a person's own words, as it does until something there is answered, stays
 * with the agent those were sent to, if it was one.
 */
export function answeredCook(thread: Turn[], here: string, viewer: Author, reply: { id: string; source: string } | null | undefined, now: number, inThread = false): string | undefined {
  if (reply && (inThread || !reply.source.startsWith("message|"))) {
    const quoted = thread.find((t) => t.id === reply.id);
    // Words sent to several at once are no one agent's to go on with.
    if (quoted?.group_id && reply.source.startsWith("message|") && thread.some((t) => t !== quoted && t.group_id === quoted.group_id)) return undefined;
    return quoted?.to === here ? quoted.cook : undefined;
  }
  let last: Turn | undefined;
  let lastSeen = -Infinity;
  for (const t of thread) {
    const seen = t.replies.reduce((at, r) => Math.max(at, r.at), t.at);
    if (seen >= lastSeen) [last, lastSeen] = [t, seen];
  }
  if (!last?.cook || last.to !== here || !isMine(last, viewer)) return undefined;
  const final = [...last.replies].reverse().find((r) => r.isFinal && !r.note);
  if (!final || now - final.at > ANSWER_WINDOW_MS) return undefined;
  return /\?[\s*_)"'”’]*$/.test(stripMarkers(final.text)) ? last.cook : undefined;
}

/** Code points that draw as blank but are letters or symbols: Hangul fillers and the braille blank. */
const BLANK_LOOKING = /[\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** Whether `body` says anything: a letter, digit, symbol or emoji, in any script. */
export function saysSomething(body: string): boolean {
  return /[\p{L}\p{N}\p{S}]/u.test(body.replace(BLANK_LOOKING, ""));
}

/** A cook in a project's kitchen: its kitchen name (its @handle) and the name Yoke shows. */
export interface Cook {
  name: string;
  label: string;
  /** It looks into things for the lead, and gets the person's message only when @-mentioned. */
  researcher?: boolean;
}

/** `cooks` as @-mention handles in `project`, for autocomplete and highlighting. */
export function cookMentionables(project: string, cooks: readonly Cook[]): (Mentionable & { cook: string })[] {
  return cookHandles(project, cooks, new Set());
}

/** The "@partial" word the caret is in, if any. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([\p{L}\p{M}\p{N}_.\u200C\u200D-]*)$/u.exec(mentionSource(text).slice(0, caret));
  return m ? { start: caret - m[2].length - 1, query: m[2] } : null;
}

/** The handles `query` starts, each agent by its own name alone. */
export function completions(query: string, known: Mentionable[]): Mentionable[] {
  const q = mentionKey(query);
  return known.filter((k) => !k.given && mentionKey(k.handle).startsWith(q));
}

/** Text split into plain runs and known @-mentions, for display. */
export function splitMentions(text: string, known: Mentionable[]): { text: string; mention: boolean }[] {
  const out: { text: string; mention: boolean }[] = [];
  let last = 0;
  const keys = new Set(known.filter((k) => !k.shared).map((k) => nameKey(k.handle)));
  for (const { at, handle } of mentionsIn(mentionSource(text), (k) => keys.has(k), phrasesOf(known))) {
    if (!keys.has(nameKey(handle))) continue;
    if (at > last) out.push({ text: text.slice(last, at), mention: false });
    out.push({ text: `@${handle}`, mention: true });
    last = at + handle.length + 1;
  }
  if (last < text.length) out.push({ text: text.slice(last), mention: false });
  return out;
}

/** Text split into plain runs and the known bead ids it names, for chips. */
export function splitBeadIds(text: string, known: Set<string>): { text: string; bead: boolean }[] {
  const runs: { text: string; bead: boolean }[] = [];
  let at = 0;
  for (const reference of beadReferences(text, known)) {
    if (reference.at > at) runs.push({ text: text.slice(at, reference.at), bead: false });
    runs.push({ text: reference.id, bead: true });
    at = reference.at + reference.text.length;
  }
  if (at < text.length) runs.push({ text: text.slice(at), bead: false });
  return runs.length ? runs : [{ text, bead: false }];
}

/** Each event's key, made once: every pass over a thread asks for all of them. */
const eventKeys = new WeakMap<ChatEvent, string>();
export function eventKey(e: ChatEvent): string {
  let key = eventKeys.get(e);
  if (key === undefined) eventKeys.set(e, (key = keyOf(e)));
  return key;
}

function keyOf(e: ChatEvent): string {
  if (e.type === "agent_chat") return `agent_chat|${e.id}`;
  if (e.type === "reply") return `reply|${e.id}|${e.file}`;
  if (e.type === "bot") return `bot|${e.id}|${e.role}|${e.at}`;
  if (e.type === "posted") return `posted|${e.id}`;
  if (e.type === "cancelled") return `cancelled|${e.id}`;
  if (e.type === "reaction") return `reaction|${e.id}`;
  if (e.type === "asked_again") return `asked_again|${e.id}|${e.at}`;
  if (e.type === "delivery") return `delivery|${e.id}|${e.attempt}|${e.state}|${e.at}`;
  if (e.type === "model") return `model|${e.id}|${e.file}`;
  return `sent|${e.id}`;
}

/** A reply containing this is the agent saying the message it answers was room
 *  conversation or stray sound, not meant for it. It never shows. */
export const ROOM_MARKER = "<!-- yoke:room-conversation -->";
export const isRoomConversation = (text: string) => hasMarker(text, ROOM_MARKER);

/** An agent's message containing this asks the person something it can't go on without.
 *  Until they write in the thread again, it waits on them. It never shows. */
export const QUIET_MARKER = "<!-- yoke:quiet -->";
export const URGENT_MARKER = "<!-- yoke:urgent -->";
export const isUrgent = (text: string) => leadingMarkers(text).markers.includes(URGENT_MARKER);
export const isQuiet = (text: string) => { const markers = leadingMarkers(text).markers; return markers.includes(QUIET_MARKER) && !markers.includes(URGENT_MARKER) && !markers.includes(NEEDS_ANSWER_MARKER); };
export const NEEDS_ANSWER_MARKER = "<!-- yoke:needs-answer -->";
export const needsAnswer = (text: string) => hasMarker(text, NEEDS_ANSWER_MARKER);
/** Whether `e` waits on the person's answer. Yoke's note that an agent's own request wasn't
 *  delivered or picked up never does: the agents settle it, also for a note saved marked before that
 *  changed. `text` is what is drawn in place of `e`'s own words. */
export const asksPerson = (e: ChatEvent, text = "text" in e ? e.text : "") => "text" in e && eventAsks(e, text) && !(e.type === "agent_chat" && toAgentOnRequest(e));
/** Yoke's note on a request, addressed to the agent that sent it. One on a person's message names
 *  them "you", or marks them a person. */
const toAgentOnRequest = (e: ChatEvent & { type: "agent_chat" }) =>
  isYokeNote(e.id) && !e.to.person && e.to.name !== "you";
// Protocol examples are not instructions; hex backticks keep uiKitchenWords' literal scan intact.
/** The text's lines outside code, trimmed: a marker counts only on a line of its own there. */
export const markerLines = (text: string) => text.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$)|\x60[^\x60\n]*\x60/g, "code")
  .split(/\r?\n/).map(line => line.trim());

/** Whether an agent's message asks a question outside code and quotes, for an ask its agent
 *  didn't mark. presence.rs decides the same for Away (test-fixtures/unasked-posts.json). */
export const asksUnmarked = (text: string) =>
  markerLines(text).some((line) => !line.startsWith(">") && /[？؟]|\?(?:$|[^\p{L}\p{N}])/u.test(line.replace(/"[^"]*"|“[^“”]*”/g, "")));
// Most messages hold no marker, and a long thread asks this of each one several times a draw.
const hasMarker = (text: string, marker: string) => text.includes(marker) && markerLines(text).includes(marker);

/** The markers a text begins with, which are for Yoke, not for reading, and the rest. */
function leadingMarkers(text: string): { markers: string[]; rest: string } {
  const markers: string[] = [];
  let rest = text;
  for (;;) {
    const s = rest.trimStart();
    const m = [ROOM_MARKER, NEEDS_ANSWER_MARKER, QUIET_MARKER, URGENT_MARKER].find((x) => s.startsWith(x));
    if (!m) return { markers, rest };
    markers.push(m);
    rest = s.slice(m.length).trimStart();
  }
}

/** What `needsAnswer` and `isRoomConversation` say of `e`'s words, or of `text` drawn in their place. */
export const eventAsks = (e: ChatEvent, text: string) => readOnce(e, text, "asks", needsAnswer);
const eventIsRoom = (e: ChatEvent, text: string) => readOnce(e, text, "room", isRoomConversation);

const MARKERS = /<!--\s*yoke:[\s\S]*?-->/g;
const EDIT = /^_Reviewer edit: ([^\n]*)_\n\n([\s\S]*)$/;
/** The edit of a posted message comes as its own post, naming the one it checked last. */
const POSTED_EDIT = /^([\s\S]*)\n\nReply check for msg-(\S+)\.$/;
/** A follow-up names the reply file it checked last: a message can have several replies waiting. */
const REVIEWS = /\n\n<!-- yoke:reviews (\S+) -->$/;
/** An edit made before the reply was shown arrives in one text with the original after it. */
const EDITED = /^([\s\S]*?)\n\n_Reviewer edit: ([^\n]*)_\n\n\*\*Original reply\*\*\n\n([\s\S]*?)(\n\n_Your checklist couldn't be updated\._)?$/;

/** Whether `text` is only the notice earlier versions posted when no reviewer checked a message in
 *  time. It says nothing about the message, which is in the thread. */
const EXPIRED = /^Unreviewed: its reviewer is unavailable\.(?:\n\nReply check for msg-\S+\.)?$/;
const onlyExpired = (e: object, text: string) => readOnce(e, text, "onlyExpired", (s) => EXPIRED.test(stripMarkers(s).trimEnd()));

/** The posted message `text` corrects, and the words before the line that names it. */
const postedEdit = (e: object, text: string) => readOnce(e, text, "postedEdit", (s) => {
  const m = POSTED_EDIT.exec(s);
  return m && { words: m[1], of: m[2] };
});

/** The reply file `text` corrects, and the words before the mark that names it. */
const reviewed = (e: object, text: string) => readOnce(e, text, "reviewed", (s) => {
  const m = REVIEWS.exec(s);
  return m && { words: s.slice(0, m.index), file: m[1] };
});

/** `text` as an edit made before the reply was shown: its own words, and the original after them. */
const editedFirst = (e: object, text: string) => readOnce(e, text, "editedFirst", (s) => {
  const { markers, rest } = leadingMarkers(s);
  const m = EDITED.exec(rest);
  return m && { text: markers.map((k) => `${k}\n`).join("") + m[1] + (m[4] ?? ""), review: { note: m[2], original: m[3] } };
});

/** Puts the words of `e`, a follow-up edit, in place of `reply`, which was shown before review. Its
 *  markers (quiet, urgent, needs an answer) are the reviewer's verdict, so they come along. */
function applyEdit(reply: ReplyPart | undefined, e: ChatEvent | ReplyPart, followUp: string): boolean {
  const edit = readOnce(e, followUp, "edit", (s) => {
    const { markers, rest } = leadingMarkers(s);
    const m = EDIT.exec(rest);
    return m && { note: m[1], text: markers.map((k) => `${k}\n`).join("") + m[2] };
  });
  if (!reply || reply.review || !edit || readPart(reply, "reviewNotice", reviewNotice) !== "Shown before review.") return false;
  reply.review = { note: edit.note, original: readPart(reply, "stripped", stripMarkers) };
  reply.text = edit.text;
  return true;
}

/** Each reviewer edit shown in place of the reply of `turn` it names. An edit that names none
 *  (recorded before follow-ups named their reply) stays a line of its own. */
function withEdits(turn: string, replies: ReplyPart[]): ReplyPart[] {
  const kept: ReplyPart[] = [];
  for (const r of replies) {
    const e = behind.get(r) ?? r;
    if (onlyExpired(e, r.text)) continue;
    const edited = editedFirst(e, r.text);
    if (edited) {
      const as: ReplyPart = { ...r, text: edited.text, review: { ...edited.review } };
      if (behind.has(r)) behind.set(as, behind.get(r)!);
      kept.push(as);
      continue;
    }
    const named = reviewed(e, r.text);
    const target = named ? replies.find((k) => k.key === `reply|${turn}|${named.file}`) : undefined;
    if (!named || !target || !applyEdit(target, e, named.words)) kept.push(r);
  }
  return kept;
}
/** Reply review notices are metadata, including in saved quotes. */
const REVIEW_NOTICE = /^_(Unreviewed: (?:its reviewer is unavailable|reply review is paused)\.|Shown before review\.)_(?:\r?\n|$)\s*/;
export const reviewNotice = (text: string): string | undefined => REVIEW_NOTICE.exec(text.replace(MARKERS, "").trimStart())?.[1];
/** Internal markers can follow a review notice or sit between paragraphs. */
export const stripMarkers = (text: string) => text.replace(MARKERS, "").trimStart()
  .replace(REVIEW_NOTICE, "").replace(/\n{3,}/g, "\n\n").trimStart();

/** Whether an agent's reply only says its message was room conversation. It has no words, so it never
 *  shows and isn't counted. */
export const onlyRoomMarker = (text: string): boolean => isRoomConversation(text) && !stripMarkers(text);

const STATUS_LINE = /(?:^|\n)[ \t]*(?:\*\*)?STATUS:(?:\*\*)?[ \t]*(DONE_WITH_CONCERNS|DONE|BLOCKED|NEEDS_CONTEXT)(?:\*\*)?\s*$/;
const STATUS_WORDS: Record<string, string> = { DONE: "Done.", DONE_WITH_CONCERNS: "Done, with concerns.", BLOCKED: "Blocked.", NEEDS_CONTEXT: "Needs more information." };
/** `text` without the "STATUS: DONE" line an agent's report to its lead ends with. A report that is
 *  nothing else says it in words. */
export function withoutStatusLine(text: string): string {
  const end = STATUS_LINE.exec(text);
  return end ? text.slice(0, end.index).trimEnd() || STATUS_WORDS[end[1]] : text;
}

/** Agents' messages marked as needing an answer that came after anything `viewer` last wrote in
 *  the thread: a final answer, a message posted unasked, or a bot's reply. Thread order decides,
 *  not timestamps, which come from more than one clock. */
export function waitingOnYou(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): number {
  return waitingAsks(events, viewer, reachable).length;
}

/** The message a line of Yoke's own is about. An agent's lines on a message come from a file. */
const yokeLineOn = (e: ChatEvent): string | undefined => (e.type === "agent_chat" && !e.file ? e.reply_to : undefined);

/** Whether its agent is known to be on message `id`: the latest word on it (read as
 *  [`pickupDoubted`] reads it) is a progress reply, the agent's own line about it, or Yoke's line
 *  that the agent picked it up. */
export function pickupConfirmed(events: ChatEvent[], id: string): boolean {
  const last = events.filter((e) => (e.type === "reply" && e.id === id) || (e.type === "agent_chat" && e.reply_to === id)).at(-1);
  // The front line's word that it passes the message on comes before the agent has it.
  const said = last?.type === "reply" ? !last.text.startsWith(RECEIPT) && !isFrontReply(last) : last?.type === "agent_chat" && (!!last.file || last.id.startsWith("picked-up-"));
  return said && !movedPast(turns(events), id);
}

/** Whether Yoke couldn't confirm that `t`, still open, reached its agent, and nothing has shown since
 *  that it did: no word on it (a handoff's receipt is one too), and no sending it again. */
export function deliveryUnconfirmed(events: ChatEvent[], t: Turn): boolean {
  return t.unconfirmed !== undefined && !t.answered && !t.cancelled && !t.askedAgain && !t.replies.length
    && !events.some((e) => e.type === "agent_chat" && e.reply_to === t.id && (!!e.file || e.id.startsWith("picked-up-")));
}

/** What a hover over `t`'s waiting line says while it may not have reached `name`; else null. */
export function deliveryDetail(events: ChatEvent[], t: Turn, name: string): string | null {
  return deliveryUnconfirmed(events, t) ? `Yoke couldn't confirm that ${name} got this message. It may have arrived: check before sending it again.` : null;
}

/** Whether its agent may or may not have message `id`: Yoke couldn't confirm that it arrived, or the
 *  latest word on it is Yoke's that it cut the ticket short, so its agent may have started on it. It is
 *  neither known to be on it nor still to pick it up. */
export function pickupUnsure(events: ChatEvent[], id: string): boolean {
  const sent = turns(events).find((t) => t.id === id);
  if (sent && deliveryUnconfirmed(events, sent)) return true;
  const last = events.filter((e) => (e.type === "reply" && e.id === id) || (e.type === "agent_chat" && e.reply_to === id)).at(-1);
  return last?.type === "agent_chat" && !last.file && last.id.startsWith(CUT_SHORT) && !movedPast(turns(events), id);
}

/** Whether the agent has since answered a later message to it, so what it said on message `id` is stale. */
function movedPast(all: Turn[], id: string): boolean {
  const i = all.findIndex((t) => t.id === id && !t.posted);
  if (i < 0) return false;
  const t = all[i];
  return all.slice(i + 1).some((later) => later.answered && !later.bot && !later.posted && !later.steered && !later.interrupted && later.to === t.to && (later.cook ?? "") === (t.cook ?? ""));
}

/** Whether the last word on message `id` is Yoke's, that its agent isn't known to be on it. */
export function pickupDoubted(events: ChatEvent[], id: string): boolean {
  const last = events.filter((e) => (e.type === "reply" && e.id === id) || (e.type === "agent_chat" && e.reply_to === id)).at(-1);
  return last?.type === "agent_chat" && !last.file && asksPerson(last);
}

/**
 * The marked questions the viewer hasn't answered, newest first. The viewer's last message answers
 * the Concierge's and bots' questions before it, unless they deleted it. An agent's question in agent chat stays open until
 * the viewer writes to that agent; `reachable` names the agents the viewer can write to (the
 * project's current ones). A question from any other agent, one since retired or from another
 * project, is answered by the viewer's next message to no agent instead. So is Yoke's note that a
 * message wasn't picked up, which also closes once that message is answered, cancelled or picked
 * up, or the viewer writes to its agent again, and on what [`clearedNotes`] reads. Such notes on one
 * message to several agents count once ([`oncePerMessage`]). An agent's question also closes once that agent's
 * later final word marks it settled with `<!-- yoke:resolved msg-<id> -->`. A reviewer's edit waits
 * as the reply it corrects, where the chat draws it, and asks as the edit reads: one question, given
 * back as a copy with the corrected words, that a mark naming either one settles. It is open when
 * the viewer hasn't written since the reply or since the edit. Lines Yoke sends under the host's name
 * ([`yokeSentAsHost`]) are not the host writing, so they answer nothing. Yoke's note that the agents'
 * thread is paused waits, for every viewer, until the host's own word, which is what lets them go on.
 */
export function waitingAsks(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ChatEvent[] {
  return waitingAsksAt(events, viewer, reachable).map((w) => w.ask);
}

const deletedIds = (events: readonly ChatEvent[]) => new Set(events.flatMap((e) => (e.type === "cancelled" && e.deleted ? [e.id] : [])));

// An answer deleted on the project's server is named by its message and file, as `project_chat.rs`
// does. A reviewer's edit of it goes too.
const deletedAnswer = (e: ChatEvent, deleted: ReadonlySet<string>) =>
  e.type === "reply" && deleted.size > 0 && (deleted.has(`${e.id}/${e.file}`) || deleted.has(`${e.id}/${reviewed(e, e.text)?.file}`));

/** The deleted messages the chat no longer shows. One to several agents goes only once every send of
 *  it is deleted: one whose delete stopped partway still shows, with its other sends open. */
function hiddenIds(events: readonly ChatEvent[]): Set<string> {
  const deleted = deletedIds(events);
  if (!deleted.size) return deleted;
  const kept = new Set(events.flatMap((e) => (e.type === "sent" && e.group_id && !deleted.has(e.id) ? [e.group_id] : [])));
  for (const e of events) if (e.type === "sent" && e.group_id && kept.has(e.group_id)) deleted.delete(e.id);
  return deleted;
}

/** Whether an event of `events` is gone from the chat: a deleted message, what was answered to it, a
 *  deleted answer, or a reviewer's edit of a deleted answer or post. */
export function goneFrom(events: readonly ChatEvent[]): (e: ChatEvent) => boolean {
  const hidden = hiddenIds(events);
  return (e) => hidden.size > 0 && (("id" in e && hidden.has(e.id)) || deletedAnswer(e, hidden) || (e.type === "posted" && hidden.has(postedEdit(e, e.text)?.of ?? "")));
}

/** `waitingAsks`, each with the index in `events` of the event the chat draws it as. */
export function waitingAsksAt(...args: Parameters<typeof findWaitingAsks>): { ask: ChatEvent; at: number }[] {
  const [events, ...asked] = args;
  return kept(events, askedKey("waitingAsksAt", asked), () => {
    const { talk, at } = talkIn(events);
    // Worked out once for the chat, which asks of the thread, and the Inbox, which asks of its talk.
    return talk === events ? findWaitingAsks(...args) : waitingAsksAt(talk, ...asked).map((w) => ({ ...w, at: at[w.at] }));
  }).slice();
}

/** What a kept answer was asked with: every argument after the thread, a set by its sorted contents,
 *  so an argument added later (who is asking, the marks they made) is part of the key on its own. */
const askedKey = (what: string, asked: unknown[]) =>
  JSON.stringify([what, ...asked], (_, v: unknown) => (v instanceof Set ? [...(v as Set<string>)].sort() : v));

function findWaitingAsks(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): { ask: ChatEvent; at: number }[] {
  const asks: { ask: ChatEvent; at: number }[] = [];
  const answeredAgents = new Set<string>();
  const movedOn = new Set<string>();
  const resolved = new Set<string>();
  const recipients = recipientsOf(events);
  const drawn = drawnReplies(events);
  const places = drawnPlaces(events);
  // Only the event a reply is drawn at can wait; the ids of the edits and copies drawn with it can
  // settle it too.
  const foldedIds = new Map<string, Set<string>>();
  places.forEach((d, i) => {
    if (d.place !== i) foldedIds.set(d.key, (foldedIds.get(d.key) ?? new Set()).add(events[i].id));
  });
  const gone = goneFrom(events);
  const cleared = clearedNotes(events, places);
  const openEdits = new Set<string>();
  let wrote = false;
  let wroteToNoAgent = false;
  let hostWrote = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    // Yoke's setup message and the Concierge's handoff to Plow go as the host's, but answer nothing.
    if (yokeSentAsHost(e)) continue;
    // Only the host's word lets paused agents go on, whoever is looking ([`agentsPaused`]).
    if (hostSpoke(e)) hostWrote = true;
    // The host's own post into the agents' thread is the host writing, to the agent it went to.
    if (e.type === "agent_chat" && e.from.person && sameAuthor(HOST, viewer)) {
      wrote = true;
      answeredAgents.add(e.to.name);
      continue;
    }
    if ((e.type === "sent" || e.type === "steered" || (e.type === "bot" && e.role === "me")) && sameAuthor(e.author ?? HOST, viewer)) {
      // One they deleted answers nothing any more.
      if (gone(e)) continue;
      wrote = true;
      if ((e.type === "sent" || e.type === "steered") && e.cook !== undefined) answeredAgents.add(e.cook);
      else wroteToNoAgent = true;
      continue;
    }
    const open = e.type === "agent_chat" ? !answeredAgents.has(e.from.name) && !(wroteToNoAgent && !reachable.has(e.from.name)) : isPauseNote(e) ? !hostWrote : !wrote && ((e.type === "reply" && e.is_final) || e.type === "posted" || (e.type === "bot" && e.role === "bot"));
    const about = yokeLineOn(e);
    const moot = () => about !== undefined && (cleared.has(i) || movedOn.has(about) || answeredAgents.has(recipients.get(about) ?? CONCIERGE));
    const asker = finalWordBy(recipients, e);
    const shown = drawn[i];
    const { key, place, edit } = places[i];
    if (place !== i && edit && open) openEdits.add(key);
    // Asks as the chat draws it, after any reviewer's edit; settled as settledAsks reads it.
    const asked = place === i && !gone(e) && asksPerson(e, shown?.text);
    const ids = [shown?.id ?? e.id, ...(foldedIds.get(key) ?? [])];
    if ((open || openEdits.has(key)) && asked && !moot() && !(asker !== undefined && ids.some((id) => resolved.has(`${asker}\0${id}`)))) {
      asks.push({ ask: shown && "text" in e && shown.text !== e.text ? { ...e, text: shown.text } : e, at: i });
    }
    if (asker !== undefined && "text" in e) {
      for (const id of resolves(e, e.text)) resolved.add(`${asker}\0${id}`);
    }
    if (e.type === "reply" || e.type === "cancelled") movedOn.add(e.id);
    else if (e.type === "agent_chat" && e.reply_to) movedOn.add(e.reply_to);
  }
  return oncePerMessage(events, asks);
}

const NOT_PICKED_UP = "not-picked-up-";
const NOT_DELIVERED = "not-delivered-";
const CUT_SHORT = "cut-short-";
/** Yoke writes these only about a message that reached its agent's swarm or inbox. */
const AFTER_DELIVERY = ["picked-up-", NOT_PICKED_UP, CUT_SHORT];

/** Whether `id` is a note of Yoke's own that a message didn't reach its agent, or wasn't picked up or
 *  finished. The sender it is stored with is the app, which reads as a project or agent named Yoke. */
export const isYokeNote = (id: string) => [NOT_DELIVERED, NOT_PICKED_UP, CUT_SHORT].some((kind) => id.startsWith(kind));

const BUSY = /^Not picked up: (.+?) is busy and hasn't started on (.+)\. Check \1's (live screen|session)\.$/s;
/** Yoke's note that an agent is busy and hasn't started on a message, in its parts; else null. Nothing
 *  is asked of the person: they can wait, or look. */
export function notStarted(id: string, text: string): { agent: string; message: string; look: string } | null {
  const m = id.startsWith(NOT_PICKED_UP) ? BUSY.exec(stripMarkers(text).trim()) : null;
  return m && { agent: m[1], message: m[2], look: `${m[1]}'s ${m[3]}` };
}

/** Whether a note's text stands for several agents' notes (`oncePerMessage`), so no one agent is its own. */
export const forSeveral = (text: string) => /^\d+ agents need checking: /.test(stripMarkers(text).trim());

/** The agent a note of Yoke's names, in the two shapes pickup.rs writes. */
const NAMED = [/[.”] Check ([^“”]+?)'s (?:live screen|session)\.$/, /^(?:Not picked up: )?([^“”]+?) (?:is paused on a usage limit|has left the swarm|was disconnected)/];

/** Who the message a note of Yoke's is about waits for: as its sender saw them, and the agent's own
 *  name, which a message to the lead has none of. One that moved to another agent names that one. */
export function noteRecipient(events: readonly ChatEvent[], e: ChatEvent): { label: string; cook?: string } | null {
  const about = yokeLineOn(e);
  if (about === undefined || !isYokeNote(e.id)) return null;
  const sent = events.find((x) => x.id === about && agentSent(x) !== undefined);
  const named = "text" in e && !forSeveral(e.text ?? "") ? NAMED.map((r) => r.exec(stripMarkers(e.text ?? "").trim())?.[1]).find(Boolean) : undefined;
  const to = sent?.type === "sent" ? sent.label : sent?.type === "agent_chat" ? sent.to.name : undefined;
  if (named && to !== undefined && named !== to) return { label: named, cook: named };
  if (sent?.type === "sent") return { label: sent.label, ...(sent.cook ? { cook: sent.cook } : {}) };
  return sent?.type === "agent_chat" ? { label: sent.to.name, cook: sent.to.name } : null;
}

/** What came of the message that a note of Yoke's said wasn't picked up, in `events` after the note:
 *  its agent answered it (`key`, as `showInChat` takes it), started on it, or finished something else.
 *  Null for anything else that ends the note, which the person did themselves, and once they write to
 *  that agent, or to none by name. */
export function noteOutcome(events: ChatEvent[], note: ChatEvent, viewer: Author): { kind: "answered"; key: string } | { kind: "started" | "finished_other" } | null {
  const about = yokeLineOn(note);
  const at = events.indexOf(note);
  if (about === undefined || at < 0 || !note.id.startsWith(NOT_PICKED_UP)) return null;
  const later = events.slice(at + 1);
  // As findWaitingAsks closes it: by whom the message was sent to, also once it has moved.
  const cook = recipientsOf(events).get(about);
  if (later.some((e) => (e.type === "cancelled" && e.id === about) || ((e.type === "sent" || e.type === "steered") && (e.cook === undefined || e.cook === cook) && sameAuthor(e.author ?? HOST, viewer)))) return null;
  const own = later.filter((e) => e.type === "reply" && e.id === about && !e.text.startsWith(RECEIPT) && !isFrontReply(e));
  if (own.some((e) => e.type === "reply" && e.is_final)) {
    const place = turns(events).find((t) => t.id === about)?.replies.map((r) => r.isFinal).lastIndexOf(true) ?? -1;
    return place < 0 ? null : { kind: "answered", key: `${about}#${place}` };
  }
  if (own.length || later.some((e) => e.id === `picked-up-${about}`)) return { kind: "started" };
  return clearedNotes(events, drawnPlaces(events)).has(at) ? { kind: "finished_other" } : null;
}

/** The agent a message went to, told apart from one of the same name in another project. */
const agentSent = (e: ChatEvent): string | undefined =>
  e.type === "sent" ? `${e.to}\0${e.cook ?? e.label}` : e.type === "agent_chat" && !e.reply_to ? `${e.to.project}\0${e.to.name}` : undefined;

/** Where in `events` Yoke's notes stand that later events show are over: "not picked up", once its
 *  agent gives a final reply to any message; "not delivered", once its agent says anything, or a
 *  message sent to it after the note is known to have been delivered. A cut-short ticket isn't one:
 *  its agent doesn't go back to it. */
function clearedNotes(events: ChatEvent[], places: { place: number }[]): Set<number> {
  const cleared = new Set<number>();
  const isNote = (e: ChatEvent) => yokeLineOn(e) !== undefined && (e.id.startsWith(NOT_PICKED_UP) || e.id.startsWith(NOT_DELIVERED));
  if (!events.some(isNote)) return cleared;
  const recipient = new Map<string, string>();
  for (const e of events) {
    const to = agentSent(e);
    if (to !== undefined && !recipient.has(e.id)) recipient.set(e.id, to);
  }
  const spoke = new Set<string>();
  const finished = new Set<string>();
  const delivered = new Set<string>();
  const reached = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const about = yokeLineOn(e);
    if (about !== undefined) {
      const agent = recipient.get(about);
      if (agent !== undefined && isNote(e) && (e.id.startsWith(NOT_PICKED_UP) ? finished.has(agent) : spoke.has(agent) || reached.has(agent))) cleared.add(i);
      if (AFTER_DELIVERY.some((p) => e.id.startsWith(p))) delivered.add(about);
      continue;
    }
    if (delivered.has(e.id) && agentSent(e) !== undefined) reached.add(recipient.get(e.id)!);
    // A reply with `from` is a front desk helper's, a receipt is Yoke's, and an edit or a second
    // copy of a reply is nothing new from its agent.
    if (e.type === "reply" && e.from === undefined && !e.text.startsWith(RECEIPT) && places[i].place === i) {
      const agent = recipient.get(e.id);
      if (agent === undefined) continue;
      spoke.add(agent);
      if (e.is_final) finished.add(agent);
    } else if (e.type === "agent_chat" && e.file && !e.activity && !e.from.person) {
      const agent = `${e.from.project}\0${e.from.name}`;
      spoke.add(agent);
      if (e.is_final) finished.add(agent);
    }
  }
  return cleared;
}

/** `asks` (newest first) with Yoke's notes on one message's deliveries to several agents as one: the
 *  newest, as a copy that first names every agent, since each still needs the person and the Inbox
 *  shows a note's start. */
function oncePerMessage(events: ChatEvent[], asks: { ask: ChatEvent; at: number }[]): { ask: ChatEvent; at: number }[] {
  const sends = new Map<string, { message: string; agent: string }>();
  for (const e of events) {
    if (sends.has(e.id)) continue;
    if (e.type === "sent" && e.group_id) sends.set(e.id, { message: e.group_id, agent: e.label });
    else if (e.type === "agent_chat" && e.thread) sends.set(e.id, { message: e.thread, agent: e.to.name });
  }
  const others = new Map<string, string[]>();
  const kept = asks.filter(({ ask }) => {
    const send = sends.get(yokeLineOn(ask) ?? "");
    if (!send) return true;
    const named = others.get(send.message);
    if (named) named.push(send.agent);
    else others.set(send.message, []);
    return !named;
  });
  return kept.map((w) => {
    const send = sends.get(yokeLineOn(w.ask) ?? "");
    const named = others.get(send?.message ?? "");
    if (!send || !named?.length || !("text" in w.ask)) return w;
    const agents = [...named.reverse(), send.agent];
    return { ...w, ask: { ...w.ask, text: `${NEEDS_ANSWER_MARKER}\n${agents.length} agents need checking: ${agents.join(", ")}. ${stripMarkers(w.ask.text)}` } };
  });
}

/** Which agent each message went to: a sent message's cook (CONCIERGE when none), an agent chat
 *  line's recipient. */
function recipientsOf(events: ChatEvent[]): Map<string, string> {
  const recipients = new Map<string, string>();
  for (const e of events) {
    if (e.type === "sent" && !recipients.has(e.id)) recipients.set(e.id, e.cook ?? CONCIERGE);
    else if (e.type === "agent_chat" && !recipients.has(e.id)) recipients.set(e.id, e.to.name);
  }
  return recipients;
}

const settledCache = new WeakMap<ChatEvent[], ReadonlyMap<string, string>>();

/**
 * The questions their own agent later marked settled (`<!-- yoke:resolved msg-<id> -->`), by
 * their `eventKey`, each with the chat key of the message that did (`id#n` for a turn's reply), so
 * the question can say so where it stands. A reviewer's edit settles as the reply it corrects,
 * since that is where its words are drawn, even when that reply stands above the question. Unlike
 * waitingAsks it doesn't depend on who reads or whether they wrote since: a settled question stays
 * settled.
 */
export function settledAsks(events: ChatEvent[]): ReadonlyMap<string, string> {
  events = talkIn(events).talk;
  const cached = settledCache.get(events);
  if (cached) return cached;
  const recipients = recipientsOf(events);
  const drawn = drawnReplies(events);
  const by = new Map<string, Drawn>();
  const settled = new Map<string, string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const asker = finalWordBy(recipients, e);
    if (asker === undefined || !("text" in e)) continue;
    const at = drawn[i] ?? { key: eventKey(e), id: e.id, show: e.id, text: e.text };
    const resolver = by.get(`${asker}\0${at.id}`);
    // Keyed by the reply as drawn: the replies of one turn share its id, and a later question there
    // isn't settled by a marker that named an earlier one. A later reply to the same message can't
    // point at itself as what settled it.
    if (resolver !== undefined && resolver.id !== at.id && eventAsks(e, at.text)) settled.set(at.key, resolver.show);
    // A reviewer's edit rewords a reply but carries no resolve mark: the agent's own words decide.
    // Walking back, the last one set is the first to settle it.
    for (const id of resolves(e, e.text)) by.set(`${asker}\0${id}`, at);
  }
  settledCache.set(events, settled);
  return settled;
}

/** A reply as the chat draws it: its key in its turn (`eventKey`, numbered `#n` like a second bot
 *  line of the same moment), its message id, the key that shows it (a posted message's id, else
 *  `id#n`) and its text after any reviewer's edit. */
type Drawn = { key: string; id: string; show: string; text: string };

const drawnCache = new WeakMap<ChatEvent[], (Drawn | undefined)[]>();

/** For each event, the reply `turns` draws it as, if any. A reviewer's edit folded into the reply
 *  it corrects stands for that reply. */
function drawnReplies(events: ChatEvent[]): (Drawn | undefined)[] {
  const cached = drawnCache.get(events);
  if (cached) return cached;
  const byKey = new Map<string, Drawn>();
  for (const t of turns(events)) {
    t.replies.forEach((r, n) => {
      if (!byKey.has(r.key)) byKey.set(r.key, { key: r.key, id: t.id, show: t.posted ? t.id : `${t.id}#${n}`, text: r.text });
    });
  }
  const seen = new Map<string, number>();
  const gone = goneFrom(events);
  const drawn = events.map((e) => {
    const key = eventKey(e);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    // A second copy of the same reply file is drawn once, as the first.
    const own = (n ? byKey.get(`${key}#${n}`) : undefined) ?? byKey.get(key);
    if (own || !("text" in e) || gone(e)) return own;
    const posted = e.type === "posted" ? postedEdit(e, e.text) : null;
    const reviews = e.type === "reply" ? reviewed(e, e.text) : null;
    return posted ? byKey.get(`posted|${posted.of}`) : reviews ? byKey.get(`reply|${e.id}|${reviews.file}`) : undefined;
  });
  drawnCache.set(events, drawn);
  return drawn;
}

/** For each event, the key of the reply the chat draws it as, else its own `eventKey`; `place`, the
 *  index of the event drawn there (the reply's own first copy, else the first event with the key);
 *  and `edit`, that it is a reviewer's edit drawn in place of another reply. */
export function drawnPlaces(events: ChatEvent[]): { key: string; place: number; edit: boolean }[] {
  return kept(events, "drawnPlaces", () => findDrawnPlaces(events));
}

function findDrawnPlaces(events: ChatEvent[]): { key: string; place: number; edit: boolean }[] {
  const drawn = drawnReplies(events);
  const own = events.map(eventKey);
  const keys = own.map((k, i) => drawn[i]?.key ?? k);
  // An event whose own key came before is the same file delivered again: a copy, which is neither
  // another edit nor where its reply is drawn while the first of its file stands.
  const firstOf = new Map<string, number>();
  own.forEach((k, i) => {
    if (!firstOf.has(k)) firstOf.set(k, i);
  });
  // So is the notice that no reviewer came, which names a message and changes nothing in it.
  const copies = events.map((e, i) => firstOf.get(own[i]) !== i || ("text" in e && onlyExpired(e, e.text)));
  const edits = own.map((k, i) => keys[i] !== k && !copies[i]);
  const place = new Map<string, number>();
  keys.forEach((k, i) => {
    if (!edits[i] && !copies[i] && !place.has(k)) place.set(k, i);
  });
  keys.forEach((k, i) => {
    if (!place.has(k)) place.set(k, i);
  });
  return keys.map((k, i) => ({ key: k, place: place.get(k)!, edit: edits[i] && place.get(k) !== i }));
}

/** Who said `e`, when it is an agent's or bot's final word to people: a final answer (to a message
 *  still in the thread, so its agent is known), a post or a bot's reply, or an agent's line in agent
 *  chat (to the same recipient). `recipients` maps each message id to the agent it went to. Yoke's
 *  own notes, progress notes and room conversation are no one's. */
function finalWordBy(recipients: ReadonlyMap<string, string>, e: ChatEvent): string | undefined {
  if (!("text" in e) || eventIsRoom(e, e.text)) return undefined;
  if (e.type === "reply") {
    const agent = recipients.get(e.id);
    return e.is_final && agent !== undefined ? `agent|${agent}` : undefined;
  }
  if (e.type === "posted") return isPauseNote(e) ? undefined : `agent|${CONCIERGE}`;
  if (e.type === "bot") return e.role === "bot" ? `bot|${e.alias}` : undefined;
  if (e.type === "agent_chat") {
    const yokes = yokeLineOn(e) !== undefined || (!e.file && e.from.name === YOKE);
    return yokes || e.is_final === false || e.activity ? undefined : `chat|${e.from.name}|${e.to.name}`;
  }
  return undefined;
}

/** Whether `e` is Yoke's own note that it holds the agents' thread until the host writes. It is stored
 *  as a post, like the Concierge's, under a file name only Yoke gives (`agent_outbox_with_transport`
 *  in src-tauri/src/chat/agent.rs). */
const isPauseNote = (e: ChatEvent): boolean => e.type === "posted" && /^agent-thread-paused-[0-9a-f]{16}\.md$/.test(e.file);

/** Whether `e` is the host's own word, which lets paused agents go on: `person_spoke` in
 *  src-tauri/src/chat/agent.rs, which decides it. Yoke's setup messages, its handoffs to Plow for the
 *  Concierge and guests' messages don't. */
function hostSpoke(e: ChatEvent): boolean {
  if (e.type === "agent_chat") return !!e.from.person && !e.reply_to;
  if (yokeSentAsHost(e) || (e.type !== "sent" && e.type !== "steered" && !(e.type === "bot" && e.role === "me"))) return false;
  return (e.author ?? HOST).role === "host";
}

/** Whether `e` is a line Yoke sent under the host's name that the host didn't write: an unwatched
 *  setup message (src/components/keepImproving.ts) or the Concierge's handoff to a Plow chat
 *  (`plow-outbox-` in PLOW_HANDOFF in src-tauri/src/audit.rs). */
export function yokeSentAsHost(e: ChatEvent): boolean {
  return (e.type === "sent" && !!e.unwatched && !toPeople(e)) || (e.type === "bot" && e.role === "me" && e.id.startsWith("plow-outbox-"));
}

/** Whether Yoke holds the project's agents' thread: its note is in the chat, and the host hasn't
 *  written since. */
export function agentsPaused(events: ChatEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    if (isPauseNote(events[i])) return true;
    if (hostSpoke(events[i])) return false;
  }
  return false;
}

/** An agent's mark that its question `msg-<id>` no longer waits on anyone. */
const RESOLVED = /^<!-- yoke:resolved msg-(\S+) -->$/;

/** The questions `e`'s words mark settled, by message id, in the order they name them. */
export const resolves = (e: ChatEvent, text: string): string[] => readOnce(e, text, "resolves", (s) =>
  s.includes("<!-- yoke:resolved ") ? markerLines(s).flatMap((line) => RESOLVED.exec(line)?.[1] ?? []) : []);

/** The name Yoke's own notes in agent chat go by. */
const YOKE = "Yoke";

/** Stands for the project's Concierge in asksByAsker and waitingAsks. */
export const CONCIERGE = "";

/** A question an agent asked the person: the Concierge's post, or an answer to a message. */
export type AgentAsk = Extract<ChatEvent, { type: "posted" | "reply" }>;

/**
 * The questions waitingAsks lists, by which of the project's agents asked them, each list oldest
 * first: what an agent's mark is red for. The asker is the cook a message went to, for its answer;
 * CONCIERGE for the Concierge's answers and unasked posts, but not for Yoke's own note that the
 * agents' thread is paused (`agentsPaused`). A bot's reply isn't an agent's in the panel, and an
 * answer whose message isn't in the thread can't be placed, so neither names anyone.
 */
export function asksByAsker(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): ReadonlyMap<string, readonly AgentAsk[]> {
  // Asked once per agent pill on every redraw. A thread is never changed in place (each poll
  // sets a new array), so its last answer stands while the viewer and roster are the same.
  const asked = JSON.stringify([viewer.id, viewer.name, viewer.role, [...reachable].sort()]);
  const last = askedOf.get(events);
  if (last?.asked === asked && last.length === events.length) return last.by;
  const by = scanAskers(events, viewer, reachable);
  askedOf.set(events, { asked, length: events.length, by });
  return by;
}

const askedOf = new WeakMap<ChatEvent[], { asked: string; length: number; by: ReadonlyMap<string, readonly AgentAsk[]> }>();

function scanAskers(events: ChatEvent[], viewer: Author, reachable: ReadonlySet<string>): Map<string, AgentAsk[]> {
  const to = new Map(talkIn(events).talk.flatMap((e) => (e.type === "sent" ? [[e.id, e.cook ?? CONCIERGE] as const] : [])));
  const by = new Map<string, AgentAsk[]>();
  const add = (who: string, e: AgentAsk) => by.set(who, [e, ...(by.get(who) ?? [])]);
  // waitingAsks lists newest first; adding each to the front leaves each list oldest first.
  for (const e of waitingAsks(events, viewer, reachable)) {
    if (e.type === "posted") {
      if (!isPauseNote(e)) add(CONCIERGE, e);
    }
    else if (e.type === "reply") {
      // Its message is gone from the thread: who was asked isn't known, so no one is named.
      const asked = to.get(e.id);
      if (asked !== undefined) add(asked, e);
    }
  }
  return by;
}

/** The final answers in a thread marked as room conversation and given to the viewer's own
 *  messages (another's mic isn't theirs), each once. */
export function roomConversationKeys(events: ChatEvent[], viewer: Author): Set<string> {
  events = talkIn(events).talk;
  const mine = new Set(events.filter((e) => e.type === "sent" && sameAuthor(e.author ?? HOST, viewer)).map((e) => e.id));
  return new Set(events.filter((e) => e.type === "reply" && e.is_final && mine.has(e.id) && eventIsRoom(e, e.text)).map(eventKey));
}

/**
 * The thread after a poll: the backend's snapshot, plus lines shown here that
 * it doesn't have (recorded while it ran, or never saved). `grew`: the result
 * differs in length from what was shown.
 */
export function mergePolled(polled: ChatEvent[], shown: ChatEvent[]): { thread: ChatEvent[]; grew: boolean } {
  // A poll that brought only new lines hands back the events already shown: those are the same ones.
  let same = 0;
  while (same < shown.length && polled[same] === shown[same]) same++;
  // Counted, not a set: two bot lines can share a key (same exchange, same ms).
  const have = new Map<string, number>();
  for (const e of polled.slice(same)) have.set(eventKey(e), (have.get(eventKey(e)) ?? 0) + 1);
  const extra = shown.slice(same).filter((e) => {
    const n = have.get(eventKey(e)) ?? 0;
    if (n > 0) have.set(eventKey(e), n - 1);
    return n === 0;
  });
  // The same array when nothing is added: what was worked out of it (`kept`) then serves the inbox too.
  const thread = extra.length ? [...polled, ...extra] : polled;
  return { thread, grew: thread.length !== shown.length };
}

/** A thread's backend copy, and the cursor the backend sent with it: the next poll asks only for
 *  what was recorded after it. */
export interface Held {
  cursor: number;
  events: ChatEvent[];
}

/** A poll's answer: what followed the cursor sent, or the whole thread when `full`. */
export interface Polled {
  events: ChatEvent[];
  /** How the messages the front line took stand; the host's alone. */
  handoffs?: HandoffLine[];
  errors: [string, string][];
  cursor?: number | null;
  full?: boolean;
}

/** `events`, with each one that is in `shown` word for word given as the object there. */
export function asShown(events: ChatEvent[], shown: ChatEvent[]): ChatEvent[] {
  if (!shown.length) return events;
  const had = new Map<string, ChatEvent[]>();
  for (const e of shown) {
    const same = had.get(eventKey(e));
    if (same) same.push(e);
    else had.set(eventKey(e), [e]);
  }
  return events.map((e) => {
    const same = had.get(eventKey(e));
    const i = same ? same.findIndex((s) => sameEvent(s, e)) : -1;
    // Each is given once: two lines can share a key and their words.
    return i < 0 ? e : same!.splice(i, 1)[0];
  });
}

function sameEvent(a: ChatEvent, b: ChatEvent): boolean {
  const [x, y] = [a, b] as unknown as Record<string, unknown>[];
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => x[k] === y[k] || (typeof x[k] === "object" && JSON.stringify(x[k]) === JSON.stringify(y[k])));
}

/**
 * The backend's copy of a thread after a poll that sent `sent`'s cursor, and what to hold next.
 * A whole answer is the copy, made of the events in `shown` where they are the same: a joined room
 * and the web app answer every poll whole, and what was read of an event is kept with it
 * (`readOnce`). A partial one extends `sent`, if that is still what's held; if a
 * newer answer moved the cursor on meanwhile, it is dropped, as its lines come with the next
 * poll. `copy` is null when there is nothing new to show.
 */
export function takePolled(held: Held | undefined, sent: Held | undefined, p: Polled, shown: ChatEvent[] = []): { copy: ChatEvent[] | null; held: Held | undefined } {
  if (p.full !== false) {
    const copy = asShown(p.events, shown);
    return { copy, held: typeof p.cursor === "number" ? { cursor: p.cursor, events: copy } : undefined };
  }
  if (!sent || held !== sent || typeof p.cursor !== "number") return { copy: null, held };
  if (!p.events.length) return { copy: null, held: p.cursor === sent.cursor ? sent : { cursor: p.cursor, events: sent.events } };
  const copy = [...sent.events, ...p.events];
  return { copy, held: { cursor: p.cursor, events: copy } };
}

/**
 * Whether text may name a bead not yet known: a token shaped like a bead id
 * (as `beadIdsIn` reads them) that isn't known and starts with a prefix the
 * project's beads use; with no beads known yet, any such token with a digit.
 */
export function mayNameBeads(text: string, known: Iterable<string>): boolean {
  const ids = new Set(known);
  const prefixes = [...new Set([...ids].map((id) => id.slice(0, id.lastIndexOf("-"))).filter(Boolean))];
  const resolved = new Set(beadReferences(text, ids).map((reference) => reference.text));
  for (const { text: t } of referenceTokens(text)) {
    if (resolved.has(t)) continue;
    // Display aliases are evidence only after lookup; prose can share their shape.
    if (/^(?:task|epic|bug|feature|chore)-/.test(t) && !prefixes.includes(t.slice(0, t.indexOf("-")))) continue;
    if (prefixes.length ? prefixes.some((p) => t.startsWith(`${p}-`)) : /^[A-Za-z]/.test(t) && /\d/.test(t.slice(t.indexOf("-")))) return true;
  }
  return false;
}

/** Sent the moment a drag opens the ask popover, so the answer starts at once. */
export const OPENING_QUESTION = "Tell me about this.";

// A message this short, or a bare approval or thanks, asks for no new work.
const MIN_ASK_WORDS = 4;
const OK_LEAD = ["yes", "yep", "yeah", "ok", "okay", "sure", "do", "go", "ship", "merge", "approve", "approved", "lgtm", "sounds", "perfect", "great", "thanks", "thank"];
const OK_WORDS = new Set([...OK_LEAD, "please", "it", "ahead", "for", "you", "good", "that", "this", "with", "looks", "so", "much"]);

/** An approval or thanks and nothing else: it opens with an approval and every word is one. */
function bareOk(text: string): boolean {
  const words = text.toLowerCase().split(/[\s,!.]+/).filter(Boolean);
  return OK_LEAD.includes(words[0]) && words.every((w) => OK_WORDS.has(w));
}

/**
 * Whether an answered message to a Concierge looks like an ask that was never filed: no bead
 * cites it (`filed`) and none of its replies names a bead, known or new. Questions (drag to ask's
 * opening one included), short messages and bare approvals don't count, nor do room conversation
 * and replies still coming.
 */
export function notFiled(t: Turn, known: Iterable<string>, filed: readonly string[] = []): boolean {
  if (!t.answered || t.bot || t.toPeople || filed.length) return false;
  const text = t.text.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < MIN_ASK_WORDS || text.endsWith("?") || text === OPENING_QUESTION || bareOk(text)) return false;
  const ids = [...known];
  return !t.replies.some((r) => isRoomConversation(r.text) || beadIdsIn(r.text, ids).length > 0 || mayNameBeads(r.text, ids));
}

/** A chat message that names a bead. */
export interface BeadMention {
  /** The turn's id for the message sent, `turn#n` for its nth reply. */
  key: string;
  at: number;
  /** The whole message, with protocol markers removed. */
  text: string;
}

/** The message as it reads, on one line: blocks and list items joined by a space, Markdown markers and
 *  link addresses gone. */
function asRead(text: string): string {
  const blockRuns = (b: Block): Inline[][] =>
    b.kind === "table" ? [...b.header, ...b.rows.flat()] : b.kind === "image" ? [] : b.kind === "p" || b.kind === "heading" ? [b.inline] : b.kind === "code" ? [[{ kind: "code", text: pageSummary(b) ?? b.text } as Inline]] : b.kind === "quote" ? b.blocks.flatMap(blockRuns) : b.items;
  return parseMarkdown(text).flatMap(blockRuns).map(inlineText).join(" ");
}

/** The text `xs` reads as. */
export function inlineText(xs: Inline[]): string {
  return xs.map((x) => (x.kind === "text" || x.kind === "code" ? x.text : inlineText(x.children))).join("");
}

/** Whether `text`'s words name `id` as a whole bead id. One only in a link's address doesn't count. */
export function namesBead(text: string, id: string): boolean {
  // Only a message holding the id's suffix is parsed (parsing Markdown is the slow part); the suffix also
  // matches the kind aliases agents write (task-7k2 for yoke-7k2), which splitBeadIds resolves.
  return text.includes(id.slice(id.lastIndexOf("-") + 1)) && splitBeadIds(asRead(text), new Set([id])).some((r) => r.bead);
}

/** Every message and reply in `turns` whose words name `id` as a whole bead id, newest first. Status lines don't count. */
export function beadMentions(turns: Turn[], id: string): BeadMention[] {
  const out: BeadMention[] = [];
  for (const t of turns) {
    if (!t.posted && namesBead(t.text, id)) out.push({ key: t.id, at: t.at, text: t.text });
    t.replies.forEach((r, n) => {
      if (r.note) return;
      const text = stripMarkers(r.text);
      if (namesBead(text, id)) out.push({ key: `${t.id}#${n}`, at: r.at, text });
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Whether `viewer` may delete the message drawn for `group` (one turn, or one per agent it went
 *  to): their own, sent as the project's owner, still waiting on every agent, and no agent has
 *  replied to any send of it yet (`Threads::delete` in src-tauri/src/chat.rs). */
export function canDelete(group: readonly Turn[], viewer: Author, now: number): boolean {
  // Sends an earlier delete already took are done: the rest may still be deleted.
  return group.some((t) => !t.deleted) && group.every((t) =>
    viewer.role === "host" && isMine(t, viewer) && !t.bot && !t.steered && !t.interrupted
    && (t.deleted || (!t.answered && !t.cancelled)) && now - t.at < 24 * 60 * 60 * 1000
    && !t.replies.some((r) => !r.note));
}
