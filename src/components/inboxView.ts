import { call, render, select, setMode, setView, state } from "../app";
import { agentReviewBadge, reviewBadge } from "./reviewBadge";
import { conciergeName } from "../agentLogic";
import { beadTitle, chat, savedThread, writableAgents } from "../chat";
import { button, h } from "../dom";
import { agentsCursor, inboxCount, inboxOf, inboxUnread, isAhead, lastKey, seenAll, startCursors, unreadIn, type Inbox, type InboxItem, type UnreadKind } from "../inboxLogic";
import { readCursors, saveCursors } from "../inboxRead";
import { isRemoteAgent } from "../logic";
import { turns as turnsOf, type ChatEvent } from "../thread";
import { firstLine } from "../attention";
import { ownHandles, showAnswerInChat, showInChat } from "./chatView";
import { browserStore, markOpened, mentionMarks, openedIn, withMentionMarks } from "../mentionMarksLogic";
import { agentChatLogOpen } from "./agentChatLogPanel";
import { isGuestIn, ownProjects, viewerIn } from "../role";
import { landOn, openBead } from "../board";
import { readTaskNews, seenTaskNews, type TaskNews } from "../taskNews";
import { dmLists, dmName, openDm, refreshDms } from "../dm";
import { unreadDms, type DmInboxItem } from "../dmLogic";
import { handsCount, handsSection, handsTaskIds } from "./hands";
import { needsYouTasks } from "./needsYouTasks";
import { openInboxCard } from "./inboxCard";
import { answerHeld, heldRequests, type HeldRequest } from "../room";
import { matchesAll, searchSummary, searchWords } from "../inboxSearchLogic";

/** The host's own name: who an @-mention names. Read again now and then, as the host may rename. */
let myName: string | null = null;
let nameAt = 0;
let asking = false;
const NAME_MS = 60_000;
function names(now: number): string[] {
  // First on the first draw, then at most once a minute, whether the last read worked or not.
  if (!asking && (nameAt === 0 || now - nameAt > NAME_MS)) {
    asking = true;
    void call<string>("host_name").then(
      (n) => {
        asking = false;
        nameAt = Date.now();
        const was = myName;
        myName = typeof n === "string" ? n.trim() : "";
        if (myName !== was) render();
      },
      // Not known yet: asked again after the same wait, not on every draw.
      () => {
        asking = false;
        nameAt = Date.now();
      },
    );
  }
  return myName ? [myName] : [];
}

/** The last inbox worked out, and what it was worked out from: the sidebar and the page share it. */
let memo: { from: string; inbox: Inbox } | null = null;

/** The inbox as it stands: each of the host's projects' loaded threads, against the viewer's read cursors. */
export function currentInbox(now = Date.now()): Inbox {
  const threads = savedThreads();
  const own = ownProjects().filter((p) => !isRemoteAgent(p));
  const projects = own.map((p) => ({ id: p.id, name: p.name, concierge: conciergeName(p), reachable: writableAgents(p) }));
  // What the chat's rail marks blue: the viewer's handles there and the mentions they opened.
  const handles = own.map(ownHandles);
  const opened = own.map((p) => openedIn(browserStore(), p.id));
  let read = readCursors(chat.viewer);
  const start = startCursors(projects, threads, read);
  if (start) read = saveCursors(chat.viewer, start);
  const who = names(now);
  // A thread grows by new arrays, so its length and last key say whether it changed.
  const from = JSON.stringify([
    chat.viewer,
    who,
    read,
    projects.map((p, i) => {
      const events = threads.get(p.id) ?? [];
      return [p.id, p.name, p.concierge, [...p.reachable].sort(), events.length, lastKey(events), handles[i], [...opened[i]]];
    }),
    // A mention stops being marked once it is older than the marks reach.
    Math.floor(now / 3_600_000),
  ]);
  if (memo?.from === from) return memo.inbox;
  const listed = inboxOf(projects, threads, chat.viewer, who, read);
  const inbox = withMentionMarks(listed, own.map((p, i) => {
    const turns = turnsOf([...(threads.get(p.id) ?? [])]);
    const answers = new Set(listed.answer.filter((a) => a.project === p.id).map((a) => a.key));
    return { project: p.id, projectName: p.name, turns, unread: mentionMarks(turns, viewerIn(p.id), handles[i], opened[i], answers, now) };
  }));
  memo = { from, inbox };
  return inbox;
}

/** How many messages in each project @-mention the viewer and aren't opened yet: its sidebar row's
 *  blue mark. The Inbox lists each of them, so the two agree. A project with none is left out. */
export function mentionCounts(): Map<string, number> {
  const keys = new Map<string, Set<string>>();
  if (state.role === "guest") return new Map();
  for (const i of currentInbox().mentions) if (i.mention) keys.set(i.project, (keys.get(i.project) ?? new Set()).add(i.mention));
  return new Map([...keys].map(([project, set]) => [project, set.size]));
}

/** Each project's thread as the backend saved it: no line that was only shown, nothing merged in. */
function savedThreads(): Map<string, readonly ChatEvent[]> {
  const out = new Map<string, readonly ChatEvent[]>();
  for (const p of ownProjects()) {
    const saved = savedThread(p.id);
    if (saved) out.set(p.id, saved);
  }
  return out;
}

/** Mark each of `threads` seen to its end, never moving a cursor back. */
function markSeen(threads: Iterable<[string, readonly ChatEvent[]]>, viewer = chat.viewer) {
  const now = readCursors(viewer);
  const to: Record<string, ReturnType<typeof seenAll>> = {};
  for (const [id, events] of threads) {
    const next = seenAll(events);
    if (isAhead(events, now[id], next)) to[id] = next;
  }
  if (Object.keys(to).length) saveCursors(viewer, to);
}

/** Whether the host's name is known, so mentions of them can be found. */
const nameKnown = () => !!myName;

/** What the sidebar's Inbox row counts. */
export function inboxBadge(): number {
  return state.role === "guest" ? 0 : inboxCount(currentInbox()) + taskNews().length + directMessages().length + handsCount() + tasksNeedingYou().length + requests().length;
}

/** Each of the host's projects' open tasks labelled needs-you: what the Board's red count counts.
 *  A task an unhandled Hands item stands for is listed there, with its steps, and not again here. */
function tasksNeedingYou(): { project: string; id: string }[] {
  return ownProjects().flatMap((p) => {
    const inHands = handsTaskIds(p.id);
    return needsYouTasks(p.id).filter((id) => !inHands.has(id)).map((id) => ({ project: p.id, id }));
  });
}

function needsYouSection(tasks: { project: string; id: string }[]): HTMLElement {
  const title = "Tasks that need you";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, tasks.length ? h("span", { class: "inbox-count" }, String(tasks.length)) : null),
    tasks.length
      ? h("ul", { class: "inbox-items" }, ...tasks.map((t) => {
          const project = state.projects.find((p) => p.id === t.project)?.name ?? "";
          const row = button([
            h("span", { class: "inbox-project" }, project),
            h("span", { class: "inbox-who" }, "Needs you"),
            h("span", { class: "inbox-text" }, firstLine(beadTitle(t.project, t.id) ?? t.id, 160)),
          ], () => openTaskCard(t.project, t.id), "inbox-item");
          row.setAttribute("title", `Open in ${project}'s Board`);
          return h("li", {}, row);
        }))
      : h("p", { class: "muted" }, "No task is waiting on you."),
  );
}

/** How many of the Inbox row's items haven't been seen: 0 once the person has looked at them all.
 *  A request to the agents counts until it is answered: looking at it doesn't let it through.
 *  Hands items and tasks that need you stay out: seeing them doesn't settle them and Mark all
 *  read leaves them, so they would keep the pill red for good. */
export function inboxUnreadCount(): number {
  return state.role === "guest" ? 0 : inboxUnread(currentInbox()) + taskNews().length + directMessages().length + requests().length;
}

/** Messages from people the host invited, waiting for Approve in the host's projects on this Mac. */
function requests(): HeldRequest[] {
  return heldRequests(ownProjects().filter((p) => !isRemoteAgent(p)));
}

/** Why an Approve or Deny didn't go, by project and message, until the next press. */
const requestErrors = new Map<string, string>();
/** Answers on their way, so a second press can't send one twice. */
const answering = new Set<string>();

function answerRequest(x: HeldRequest, approve: boolean) {
  const key = `${x.project.id} ${x.held.member} ${x.held.id}`;
  if (answering.has(key)) return;
  answering.add(key);
  requestErrors.delete(key);
  render();
  void answerHeld(x, approve).then((why) => {
    answering.delete(key);
    if (why) requestErrors.set(key, why);
    render();
  });
}

function requestsSection(items: HeldRequest[]): HTMLElement {
  const title = "Requests to your agents";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, items.length ? h("span", { class: "inbox-count" }, String(items.length)) : null),
    items.length
      ? h("ul", { class: "inbox-items" }, ...items.map((x) => {
          const key = `${x.project.id} ${x.held.member} ${x.held.id}`;
          const to = x.held.cook ? `@${x.held.cook}` : "the Concierge";
          const busy = answering.has(key);
          const approve = button("Approve", () => answerRequest(x, true), "btn primary");
          approve.title = `Send it to ${to} in ${x.project.name} now`;
          approve.disabled = busy || !x.admitted;
          const deny = button("Deny", () => answerRequest(x, false), "btn");
          deny.title = `Don't send it; ${x.who} is told you declined it`;
          deny.disabled = busy;
          const why = requestErrors.get(key);
          return h(
            "li",
            { class: "inbox-request" },
            h("span", { class: "inbox-project" }, x.project.name),
            h("span", { class: "inbox-who" }, `${x.who} → ${to}`),
            h("span", { class: "inbox-request-text" }, x.held.text, x.held.context ? h("pre", { class: "room-context" }, x.held.context) : null),
            h("span", { class: "inbox-request-actions" }, x.admitted ? null : h("span", { class: "muted" }, "Admit them first, in Share. "), approve, deny),
            why ? h("p", { class: "room-note", role: "alert" }, why) : null,
          );
        }))
      : h("p", { class: "muted" }, "Nobody you invited is waiting on your Approve."),
  );
}

/** Conversations with messages this person hasn't read, in every project on this Mac. */
function directMessages(): DmInboxItem[] {
  return unreadDms(dmLists, state.projects, dmName);
}

function openConversation(i: DmInboxItem) {
  setMode({ kind: "view" });
  select(i.project);
  openDm(i.project, i.with);
}

function dmSection(items: DmInboxItem[], now: number): HTMLElement {
  const title = "Direct messages";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, items.length ? h("span", { class: "inbox-count" }, String(items.length)) : null),
    items.length
      ? h("ul", { class: "inbox-items" }, ...items.map((i) => {
          const row = button([
            h("span", { class: "inbox-project" }, i.projectName),
            h("span", { class: "inbox-who" }, i.who),
            h("span", { class: "inbox-text" }, `${firstLine(i.text, 160)}${i.unread > 1 ? ` (${i.unread} new)` : ""}`),
            h("span", { class: "inbox-ago muted" }, ago(i.at, now)),
          ], () => openConversation(i), "inbox-item");
          row.setAttribute("title", `Open your conversation with ${i.who}`);
          return h("li", {}, row);
        }))
      : h("p", { class: "muted" }, "No unread direct messages."),
  );
}

/** The project on screen in Chat has been seen up to its newest message. */
export function noteInboxSeen() {
  // A search ends when the Inbox is left, so coming back never hides an item that needs you.
  if (state.mode.kind !== "inbox" && query) {
    query = "";
    if (field) field.value = "";
  }
  if (state.role === "guest" || state.mode.kind !== "view" || !state.selected) return;
  // Seen means looked at, as attention counts it: the window visible and in front.
  if (typeof document !== "undefined" && (document.visibilityState !== "visible" || !document.hasFocus())) return;
  const events = savedThread(state.selected);
  if (!events) return;
  const seen: [string, readonly ChatEvent[]][] = [];
  if (state.view === "chat") seen.push([state.selected, events]);
  // The agents' conversation is read in its log, which stays open beside any project view.
  if (agentChatLogOpen(state.selected)) seen.push([agentsCursor(state.selected), events]);
  if (seen.length) markSeen(seen, viewerIn(state.selected));
}

/** How many lines of `kind` in a project the host hasn't seen; 0 on a Mac that is only a guest. A thread first seen
 *  here starts at its end, as the inbox's do, so old history doesn't count. */
export function unreadCount(project: string, kind: UnreadKind): number {
  if (state.role === "guest") return 0;
  const events = savedThread(project);
  if (!events) return 0;
  const viewer = viewerIn(project);
  const key = kind === "agents" ? agentsCursor(project) : project;
  const cursor = readCursors(viewer)[key];
  if (!cursor) {
    saveCursors(viewer, { [key]: seenAll(events) });
    return 0;
  }
  // A saved copy is replaced, never changed, so it and the cursor say whether the count changed.
  const memo = counted.get(events) ?? new Map<string, number>();
  counted.set(events, memo);
  const at = `${kind}|${cursor.k}|${cursor.n}|${viewer.role}|${viewer.id ?? ""}`;
  let n = memo.get(at);
  if (n === undefined) memo.set(at, (n = unreadIn(events, cursor, viewer, kind)));
  return n;
}

const counted = new WeakMap<readonly ChatEvent[], Map<string, number>>();
const talked = new WeakMap<readonly ChatEvent[], boolean>();

/** Whether a project's agents have talked to each other (not only been hired or retired): its row
 *  under Agent conversations. */
export function hasAgentTalk(project: string): boolean {
  if (isGuestIn(project)) return false;
  const events = savedThread(project);
  if (!events) return false;
  let has = talked.get(events);
  if (has === undefined) talked.set(events, (has = events.some((e) => e.type === "agent_chat" && e.activity !== "hired" && e.activity !== "clocked_out")));
  return has;
}

/** Task news in the host's own projects on this Mac. */
function taskNews(): TaskNews[] {
  const here = new Set(ownProjects().filter((p) => !isRemoteAgent(p)).map((p) => p.id));
  return readTaskNews().filter((n) => here.has(n.project));
}

/** Open the task's card on its project's Board; it has been seen. */
function openTask(n: TaskNews) {
  seenTaskNews([n]);
  openTaskCard(n.project, n.id);
}

function openTaskCard(project: string, id: string) {
  setMode({ kind: "view" });
  const onBoard = state.selected === project && state.view === "board";
  select(project);
  // A Board on screen opens the card now; a new one opens it once it lists its tasks.
  if (onBoard) openBead(id);
  else landOn(id, false);
  setView("board");
}

/** A blocked task opens its card, which says what it needs; a done one opens on the Board. */
function openNews(n: TaskNews) {
  if (n.to !== "blocked") return openTask(n);
  // It stays listed until it is approved or opened on the Board: closing the card isn't acting on it.
  openInboxCard({ kind: "task", news: n, discuss: () => openTask(n), approved: () => seenTaskNews([n]) });
}

function tasksSection(news: TaskNews[], now: number): HTMLElement {
  const title = "Tasks";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, news.length ? h("span", { class: "inbox-count" }, String(news.length)) : null),
    news.length
      ? h("ul", { class: "inbox-items" }, ...news.map((n) => {
          const project = state.projects.find((p) => p.id === n.project)?.name ?? "";
          const row = button([
            h("span", { class: "inbox-project" }, project),
            h("span", { class: "inbox-who" }, n.to === "blocked" ? "Blocked" : "Done"),
            h("span", { class: "inbox-text" }, `${firstLine(n.title, 120)}. ${n.why === "accountable" ? "You're Accountable for it." : "You're on its Informed list."}`),
            h("span", { class: "inbox-ago muted" }, ago(n.at, now)),
          ], () => openNews(n), "inbox-item");
          row.setAttribute("title", n.to === "blocked" ? "Open what it needs from you" : `Open in ${project}'s Board`);
          return h("li", {}, row);
        }))
      : h("p", { class: "muted" }, "No task you're Accountable for or Informed on was blocked or done."),
  );
}

function open(item: InboxItem, answer: boolean) {
  // Opening a mention here clears its blue marks, as opening it from the rail does.
  if (item.mention) markOpened(browserStore(), item.project, item.mention);
  setMode({ kind: "view" });
  select(item.project);
  if (answer) showAnswerInChat(item);
  else showInChat(item.project, item.key);
}

function ago(at: number, now: number): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const hrs = Math.floor(m / 60);
  return hrs < 24 ? `${hrs} h ago` : `${Math.floor(hrs / 24)} d ago`;
}

function section(title: string, empty: string, items: InboxItem[], now: number, answer = false): HTMLElement {
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, items.length ? h("span", { class: "inbox-count" }, String(items.length)) : null),
    items.length
      ? h("ul", { class: "inbox-items" }, ...items.map((i) => {
          const row = button([
            h("span", { class: "inbox-project" }, i.projectName),
            h("span", { class: "inbox-who" }, i.who),
            h("span", { class: "inbox-text" }, firstLine(i.text, 160)),
            i.mention ? h("span", { class: "visually-hidden" }, " Mentions you, not opened yet.") : null,
            i.agent ? agentReviewBadge(i.text) : reviewBadge(i.text),
            h("span", { class: "inbox-ago muted" }, ago(i.at, now)),
          ], () => (answer ? openInboxCard({ kind: "ask", item: i, discuss: () => open(i, true) }) : open(i, false)), i.mention ? "inbox-item mentioned" : "inbox-item");
          row.setAttribute("title", answer ? "Open what it needs from you" : `Open in ${i.projectName}'s chat`);
          return h("li", {}, row);
        }))
      : h("p", { class: "muted" }, empty),
  );
}

/** What the Inbox's search field holds; empty shows every item. */
let query = "";
/** One field kept across redraws, so polling never takes the caret or a half-typed word from it. */
let field: HTMLInputElement | null = null;

/** Open the Inbox showing only what matches `q` (⌘K's "Search the Inbox"). */
export function searchInbox(q: string) {
  query = q;
  if (field) field.value = q;
  setMode({ kind: "inbox" });
}

function searchField(): HTMLInputElement {
  if (field) return field;
  const input = h("input", { type: "search", class: "inbox-search", "aria-label": "Search the Inbox", placeholder: "Search the Inbox", autocomplete: "off", spellcheck: "false" });
  input.value = query;
  input.addEventListener("input", () => { query = input.value; render(); });
  input.addEventListener("keydown", (e) => {
    // Escape clears a search first; an empty field lets it close the Inbox as usual.
    if (e.key !== "Escape" || !input.value) return;
    e.preventDefault();
    input.value = query = "";
    render();
  });
  return (field = input);
}

/** Hide the items in `sections` that don't hold every searched word, and any section left with none.
 *  An item is a row of a section's list, or a project's live prompts under Only you can do. */
function applySearch(sections: (HTMLElement | null)[]): HTMLElement | null {
  const words = searchWords(query);
  if (!words.length) return null;
  let shown = 0;
  let total = 0;
  for (const s of sections) {
    if (!s) continue;
    const items = [...s.querySelectorAll<HTMLElement>(":scope > ul > li, :scope > .hands-live")];
    let here = 0;
    for (const item of items) {
      const hit = matchesAll(item.textContent ?? "", words);
      item.hidden = !hit;
      if (hit) here++;
    }
    s.hidden = !here;
    shown += here;
    total += items.length;
  }
  const showAll = button("Show all", () => searchInbox(""), "link");
  showAll.title = "Clear the search and show every Inbox item";
  return h("p", { class: "inbox-search-note", role: "status" }, searchSummary(shown, total, query), " ", showAll);
}

/** Your inbox: what waits on your answer, mentions of you, and replies in your threads since you last
 *  looked, across every project. */
export function inboxView(): HTMLElement {
  const now = Date.now();
  const inbox = currentInbox(now);
  const news = taskNews();
  const dms = directMessages();
  const held = requests();
  const unread = inboxUnread(inbox) + news.length + dms.length;
  const markRead = button("Mark all read", () => {
    markSeen(savedThreads());
    for (const i of inbox.mentions) if (i.mention) markOpened(browserStore(), i.project, i.mention);
    seenTaskNews(news);
    for (const d of dms) void call("dm_read", { id: d.project, with: d.with, at: d.at }).then(() => refreshDms(), () => {});
    render();
  }, "link");
  markRead.disabled = !unread;
  // Mark all read would clear items the search hides, which the person can't see.
  if (searchWords(query).length) {
    markRead.disabled = true;
    markRead.title = "Show all to mark everything read";
  }
  const sections = [
    section("Needs your answer", "Nothing is waiting on you.", inbox.answer, now, true),
    handsSection(),
    needsYouSection(tasksNeedingYou()),
    requestsSection(held),
    dmSection(dms, now),
    section("Mentions", nameKnown() ? "No new mentions of you." : "Mentions show once Yoke knows your name.", inbox.mentions, now),
    section("New in your threads", "No new replies to your messages.", inbox.replies, now),
    tasksSection(news, now),
  ];
  const note = applySearch(sections);
  return h("main", { class: "form-view inbox" }, h("div", { class: "inbox-head" }, searchField(), markRead), note, ...sections);
}
