import "./catchUp.css";
import { ArrowLeft } from "lucide";
import { render, setView, state } from "../app";
import { NEEDS_ANSWER } from "../attention";
import { landOn } from "../board";
import { conciergeName } from "../agentLogic";
import { updatesIn, unsentBy, waitingOnOthers, type Update } from "../catchUpLogic";
import { channelOf } from "../channelsLogic";
import { beadTitle, chat, writableAgents } from "../chat";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h, mount, type Child } from "../dom";
import { notSent } from "../guest";
import { hostOnlyMark } from "../imessageLogic";
import { inboxOf, type InboxItem } from "../inboxLogic";
import { isRemoteAgent, type Project } from "../logic";
import { decodeReply } from "../replyLogic";
import { askingToJoin, waitingToJoin } from "../room";
import { guestShutOut, isGuestIn, joinedIn, viewerIn } from "../role";
import { stillAsked } from "../taskAsks";
import { authorName, type ChatEvent, type Turn } from "../thread";
import { waitingAgentAsks } from "./agentAsks";
import { channelName, channelsOf, readableTurns, showChannel } from "./channelsPanel";
import { answererOf, answerKey, chatTurns, lastReplyAt, listedUnread, myThreads, ownHandles, showInChat } from "./chatView";
import { handsProblem, handsWaiting, taskHandledAt } from "./hands";
import { icon } from "./icons";
import { openInboxCard } from "./inboxCard";
import { readMergeAsks } from "./mergeApprovals";
import { cardOf, inboxLine, openInboxFor, requestsWaiting, waitingTasks } from "./inboxView";

/** How many rows of a list show at first, and how many more each press adds. What waits on the
 *  person always shows whole. */
const PAGE = 10;

/** The page as the person left it: how far down, the row they opened and where it sat, and how much
 *  of each list they had shown. */
interface Place { project: string; main: HTMLElement; top: number; opened: { key: string; at: number } | null; more: Map<string, number> }
let place: Place | null = null;
/** The project whose Catch up opened what is on screen now, for the way back. */
let left: string | null = null;

/** Whether the viewer can catch up on `p`: someone waiting to be let in, or shut out, can't. */
export const catchUpShown = (p: Project): boolean => !isRemoteAgent(p) && !guestShutOut(p.id) && (!isGuestIn(p.id) || !!joinedIn(p.id)?.admitted);

/** Open the page from its top. */
export function openCatchUp() {
  place = null;
  if (state.mode.kind !== "view") state.mode = { kind: "view" };
  setView("catchup");
}

/** Asked on every draw: the way back goes once the person is anywhere but the Chat or Board it led to. */
export function leaveCatchUp() {
  if (state.selected !== left || state.mode.kind !== "view" || (state.view !== "chat" && state.view !== "board")) left = null;
}

/** The way back to Catch up, on the bar of the Chat or Board one of its rows opened. */
export function backToCatchUp(p: Project): HTMLElement | null {
  if (left !== p.id) return null;
  const back = focusKeyed(button([icon(ArrowLeft, 14), "Catch up"], () => setView("catchup"), "catch-up-back"), "catch-up-back");
  back.title = "Back to Catch up";
  return withContext(back, controlContext("Go back to the same place in Catch up", p));
}

interface Row { key: string; at?: number; where: string; who?: string; text: string; tag?: string; unread?: boolean; message?: string; open: () => void }

function rowOf(p: Project, r: Row): HTMLElement {
  const row: HTMLElement = focusKeyed(button([
    h("span", { class: "threads-where" }, h("span", { class: "threads-channel" }, r.where), r.at ? h("span", { class: "threads-when" }, lastReplyAt(r.at)) : null),
    h("span", { class: "threads-about" }, r.who ? h("b", {}, `${r.who}: `) : null, r.text),
    r.tag || r.unread ? h("span", { class: "threads-foot" }, r.unread ? h("span", { class: "threads-new" }, "New") : null, r.tag ?? null) : null,
  ], () => {
    if (place) place.opened = { key: r.key, at: row.getBoundingClientRect().top - place.main.getBoundingClientRect().top };
    left = p.id;
    r.open();
  }, `catch-up-item${r.unread ? " unread" : ""}`), `catch-up:${r.key}`);
  return h("li", r.message ? hostOnlyMark(chat.threads.get(p.id), r.message) : {}, row);
}

/** One list under its heading, or nothing when it is empty. `page`: show it a part at a time. */
function section(p: Project, at: Place, title: string, rows: Row[], page: boolean, ...after: Child[]): HTMLElement | null {
  // The row the person opened stays shown on the way back, however much came in above it.
  const opened = rows.findIndex((r) => r.key === at.opened?.key) + 1;
  if (page && opened > (at.more.get(title) ?? PAGE)) at.more.set(title, opened);
  const count = page ? at.more.get(title) ?? PAGE : rows.length;
  if (!rows.length && !after.some(Boolean)) return null;
  const rest = rows.length - count;
  return h("section", { "aria-label": title },
    h("h2", {}, title, rows.length ? h("span", { class: `inbox-count${page ? "" : " catch-up-yours"}` }, String(rows.length)) : null),
    h("ul", {}, ...rows.slice(0, count).map((r) => rowOf(p, r))),
    rest > 0 ? focusKeyed(button(`Show ${Math.min(PAGE, rest)} more`, () => {
      at.more.set(title, count + PAGE);
      render();
    }, "link catch-up-more"), `catch-up-more:${title}`) : null,
    ...after);
}

/** What waits on the person, what they wait for, and what was decided and said, each row leading to
 *  the message itself. Looking here, or going to one, answers nothing and marks nothing done. */
export function catchUpView(p: Project): HTMLElement {
  if (place?.project !== p.id) {
    const main = h("main", { class: "catch-up", "aria-label": "Catch up", "data-scroll-managed": "true" });
    const made: Place = { project: p.id, main, top: 0, opened: null, more: new Map() };
    // Off the page it has no scroll position, so it is kept as the person scrolls.
    main.addEventListener("scroll", () => { if (main.isConnected) made.top = main.scrollTop; }, { passive: true });
    place = made;
  }
  const at = place;
  const events = chat.threads.get(p.id) as ChatEvent[] | undefined;
  if (!at.main.isConnected) queueMicrotask(() => comeBack(at));
  mount(at.main, events ? lists(p, at, events) : [h("p", { class: "note", role: "status" }, chat.sendError.has(p.id) ? "Yoke couldn't read this project's messages." : "Loading…")]);
  return at.main;
}

function lists(p: Project, at: Place, events: ChatEvent[]): Child[] {
  const viewer = viewerIn(p.id);
  const guest = isGuestIn(p.id);
  const view = channelsOf(p.id);
  const turns = chatTurns(p);
  const threads = myThreads(p);
  const byId = new Map(turns.map((t) => [t.id, t]));
  const threadOf = new Map(threads.flatMap((t) => t.turns.map((x) => [x.id, t] as const)));
  const me = ownHandles(p);
  const line = (text: string) => inboxLine(text, me);
  const channel = (id: string) => `#${channelName(p.id, channelOf({ id }, view))}`;
  const unread = (id: string) => { const t = threadOf.get(id); return !!t && listedUnread(p, t); };

  const project = { id: p.id, name: p.name, concierge: conciergeName(p), reachable: writableAgents(p), stillAsked: (asks: ChatEvent[]) => stillAsked(p.id, asks) };
  const asks = readableTurns(p.id, inboxOf([project], new Map([[p.id, events]]), viewer, [], {}).answer.map((i) => ({ ...i, id: i.key })));
  const asked = new Set(asks.map((i) => answerKey(i, byId.get(i.key))));
  const go = (key: string) => () => showInChat(p.id, key);
  const ask = (i: InboxItem): Row => ({
    key: `ask:${i.key}|${i.at}`, at: i.at, where: i.agent ? "Agents" : channel(i.key), who: i.who, text: line(i.text) || NEEDS_ANSWER, unread: unread(i.key), message: i.key,
    // Asked inside an Inbox card, which the chat leaves out: that card opens over this page.
    open: () => {
      const card = cardOf(i, events);
      if (card) openInboxCard({ kind: "ask", item: i, card, discuss: () => {} });
      else go(answerKey(i, byId.get(i.key)))();
    },
  });
  // Blocked news comes first and has its own title, for when the task list can't be read.
  const waiting = guest ? [] : waitingTasks().filter((t) => t.project === p.id);
  // What each asks now, so one marked handled comes back once it asks something else.
  readMergeAsks(waiting);
  const tasks = new Map(waiting.filter((t) => taskHandledAt(p.id, t.id) === undefined).reverse().map((t) => [t.id, t.news?.title]));
  const task = ([id, title]: [string, string | undefined]): Row => ({
    key: `task:${id}`, where: "Task", text: beadTitle(p.id, id) ?? title ?? id,
    open: () => {
      landOn(id, false);
      setView("board");
    },
  });
  // An invited person's messages to their own agents, or invited people's to the host's.
  const held = guest ? waitingAgentAsks(p).length : requestsWaiting(p.id);
  const joining = waitingToJoin(p).length + askingToJoin(p).length;
  const hands = handsWaiting(p, new Set(tasks.keys()));
  const toChat = () => {
    left = p.id;
    setView("chat");
  };
  const link = (n: number, one: string, more: string, open: () => void) => (n ? h("p", {}, button(`${n} ${n === 1 ? one : more}`, open, "link catch-up-link")) : null);
  const links = [
    link(held, "request waits for your Approve", "requests wait for your Approve", guest ? toChat : () => openInboxFor(p.id)),
    link(joining, "person waits to be let in", "people wait to be let in", toChat),
    link(hands, "thing only you can do", "things only you can do", () => openInboxFor(p.id)),
  ].filter((x) => x !== null);

  const waits = (t: Turn): Row => ({ key: `wait:${t.id}`, at: t.at, where: channel(t.id), text: line(t.text), tag: t.handedOff ? "No answer yet" : `Waiting for ${answererOf(p, t)}`, message: t.id, open: go(t.id) });
  const failed = (t: Turn): Row => ({ key: `unsent:${t.id}`, at: t.at, where: channel(t.id), text: line(t.text), tag: "Not sent", message: t.id, open: go(t.id) });
  // Not in the thread until the project's own app takes them in.
  const outbox = guest ? [...(joinedIn(p.id)?.outbox ?? [])] : [];
  const pending = (m: (typeof outbox)[number]): Row => ({
    key: `wait:${m.id}`, at: m.at, where: `#${channelName(p.id, m.channel ?? channelOf(m, view))}`, text: line(m.text), tag: notSent(m) ? "Not sent" : m.ack?.status === "held" ? "Waiting for an Approve" : "Sending…",
    open: () => {
      const above = decodeReply(m.context)?.id;
      if (above) return showInChat(p.id, above, undefined, true);
      setView("chat");
      showChannel(p.id, m.channel ?? channelOf(m, view));
    },
  });

  const update = (u: Update): Row => ({
    // A thread keeps its row as it goes on; a decision is that one message.
    key: u.decision ? `decided:${u.key}` : `new:${u.thread?.root.id ?? u.turn.id}`, at: u.at, where: channel(u.turn.id), who: u.agent ? answererOf(p, u.turn) : authorName(u.turn.author), text: line(u.decision ?? u.text),
    ...(u.decision ? { tag: "Decision" } : {}), unread: !!u.thread && listedUnread(p, u.thread), message: u.turn.id, open: go(u.key),
  });
  const yours = [...asks.map(ask), ...[...tasks].map(task), ...outbox.filter(notSent).map(pending), ...unsentBy(turns, viewer).map(failed)];
  // Without the tasks, read later or not at all, one of them may wait.
  const known = guest || chat.beadNeedsYou.has(p.id);
  const note = !known ? "Yoke hasn't read this project's tasks yet, so one of them may wait on you too." : yours.length || links.length ? null : guest ? "No question waits on you." : "No question or task waits on you.";
  const unchecked = guest ? "" : handsProblem();
  return [
    section(p, at, "Your turn", yours, false, ...links, unchecked ? h("p", { class: "note", role: "status" }, unchecked) : null, note ? h("p", { class: "note", role: "status" }, note) : null),
    section(p, at, "Waiting on others", [...outbox.filter((m) => !notSent(m)).map(pending), ...waitingOnOthers(turns, viewer).map(waits)], true),
    section(p, at, "Decisions and updates", updatesIn(turns, threads, viewer, asked).map(update), true),
  ];
}

/** Put the page back as it was left: the opened row where it sat, even when what is above it changed. */
function comeBack(at: Place) {
  const { main, opened } = at;
  if (place !== at || !main.isConnected) return;
  main.scrollTop = at.top;
  if (!opened) return;
  at.opened = null;
  const row = main.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(`catch-up:${opened.key}`)}"]`);
  if (!row) return;
  main.scrollTop += row.getBoundingClientRect().top - main.getBoundingClientRect().top - opened.at;
  row.focus({ preventScroll: true });
}
