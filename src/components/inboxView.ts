import { call, inboxShown, render, select, setMode, setView, state } from "../app";
import { conciergeName } from "../agentLogic";
import { beadPriority, beadTitle, chat, savedThread, writableAgents } from "../chat";
import { button, focusKeyed, h } from "../dom";
import { agentsCursor, inboxCount, inboxOf, inboxUnread, isAhead, lastKey, seenAll, startCursors, unreadIn, withoutOwnName, type Inbox, type InboxItem, type UnreadKind } from "../inboxLogic";
import { readCursors, saveCursors } from "../inboxRead";
import { isRemoteAgent, projectLabel } from "../logic";
import { stripMarkers, turns as turnsOf, type ChatEvent } from "../thread";
import { firstLine, isPictureLine, NEEDS_ANSWER, REF_LINE } from "../attention";
import { hostOnlyMark } from "../imessageLogic";
import { ownHandles, selfHandles, showAnswerInChat, showInChat } from "./chatView";
import { browserStore, markOpened, mentionMarks, openedIn, withMentionMarks } from "../mentionMarksLogic";
import { agentChatLogOpen } from "./agentChatLogPanel";
import { isGuestIn, ownProjects, viewerIn } from "../role";
import { blockedSupport, markSupportRead, openSupportConversation, unreadSupportMessages } from "../supportDm";
import { clearForSupport } from "./supportDmPanel";
import type { SupportInboxItem } from "../supportDmLogic";
import { landOn, openBead } from "../board";
import { readTaskNews, seenTaskNews, type TaskNews } from "../taskNews";
import { dmLists, dmName, openDm, refreshDms } from "../dm";
import { unreadDms, type DmInboxItem } from "../dmLogic";
import { showNotice } from "../app";
import { markTicketsRead, moreTickets, unreadTickets, type TicketUpdate } from "../supportTickets";
import { handledTaskIds, handsCount, handsSection, handsTaskIds, markTaskHandled, phoneHands, setDone } from "./hands";
import { answerAgentAsk } from "./agentAsks";
import { phoneChat, phoneDm, phoneTask } from "../phoneInboxActions";
import { fitsRow, type PhoneInboxEntry } from "../phoneInboxLogic";
import { realPrompts, shownName } from "../agentPrompts";
import { setAskHandled } from "../mergeAskStore";
import { mergeAsks, mergeSection, orphanCount, orphanMergeAsks, readMergeAsks, rememberMergeAsks, rereadMergeAsks, type MergeAsk, type Waiting } from "./mergeApprovals";
import { blockedFor } from "../blockedFor";
import { startAsking } from "../shippedAskLogic";
import { SHIPPED_TITLE, endShippedAnswers, shippedAsks, shippedRow } from "./shippedAsks";
import { handsAsk } from "./handsAsk";
import { needsYouTasks } from "./needsYouTasks";
import { urgentProjects, urgentSection } from "./urgentTasks";
import { stillAsked, taskAsksVersion } from "../taskAsks";
import { lightBesidesInbox, lightOf } from "../statusLights";
import { guestShutOut } from "../role";
import { eventKey, type Author } from "../thread";
import { openInboxTask, opensInboxTask } from "./chatTaskPanel";
import { openInboxCard } from "./inboxCard";
import { leaveInboxFor, onLeavingInbox } from "./inboxArrival";
import { beadKind, inboxKindIcon } from "./inboxKind";
import { heldWords, messagePictures } from "./heldWords";
import { decodeCardChat, type CardChat } from "../cardChatLogic";
import { agentAskRow, waitingAgentAsks } from "./agentAsks";
import { addedHires, answerHeld, dismissAdded, heldRequests, type HeldRequest } from "../room";
import { approveLabel, approveTip, denyLabel, denyTip, heldTo, heldSince, hireNote, hireStep, needsHost } from "../heldLogic";
import { matchesAll, searchSummary, searchWords } from "../inboxSearchLogic";
import { priorityIcon } from "./chiclet";
import { toast } from "./toast";
import { priorityLabel } from "../boardLogic";
import { beadReferences } from "../beadReferenceLogic";
import { NO_FILTER, PRIORITY_CHOICES, byPriority, chatPriority, inView, isFiltered, keeps, readFilter, toggle, type InboxFilter, type Priority, type PriorityChoice } from "../inboxPriority";
import { NEEDS_YOU_TITLE, endNeedsSearch, needsDisclosure, revealNeedsDisclosure } from "./needsDisclosure";

const FILTER_KEY = "yoke.inbox.filter";

/** The filter picked, read from storage once and then kept here, so it works even when storage doesn't. */
let picked: InboxFilter | null = null;

function savedFilter(): InboxFilter {
  if (picked) return picked;
  try {
    picked = readFilter(localStorage.getItem(FILTER_KEY));
  } catch {
    picked = NO_FILTER;
  }
  return picked;
}

/** The filter for this visit when the Inbox was opened on one project: that project's items,
 *  whatever was picked before. Leaving the Inbox ends it, and the pick stays as it was. */
let visit: InboxFilter | null = null;

/** Open the Inbox on one project's items. */
export function openInboxFor(project: string) {
  visit = { ...NO_FILTER, project };
  setMode({ kind: "inbox" });
}

/** Change part of the filter: for this visit alone during one, else kept as the person's pick. */
function pick(part: Partial<InboxFilter>) {
  if (!visit) return saveFilter({ ...savedFilter(), ...part });
  visit = { ...visit, ...part };
  render();
}

function saveFilter(f: InboxFilter) {
  picked = f;
  try {
    localStorage.setItem(FILTER_KEY, JSON.stringify(f));
  } catch {
    // Kept for this window only; the Inbox still filters.
  }
  render();
}

/** Show every item again: the filter bar's Clear. */
export const clearInboxFilter = () => pick(NO_FILTER);

/** The projects whose messages the Inbox lists: the host's own, and those they joined and can still open. */
const listedProjects = () => [...ownProjects(), ...state.projects.filter((p) => isGuestIn(p.id) && !guestShutOut(p.id))];

/** The filter as it applies to the projects the picker lists. */
function filterNow(): InboxFilter {
  return inView(visit ?? savedFilter(), listedProjects().map((p) => p.id));
}

/** A task's priority, as its project's Board read it: undefined until it is read. */
const taskPriority = (project: string, id: string): Priority => beadPriority(project, id);

/** A chat item's priority: the most urgent task it names, or a "P1:" at its start. */
function itemPriority(project: string, text: string): Priority {
  const named = beadReferences(text, chat.beadIds.get(project) ?? new Set<string>()).map((r) => r.id);
  return chatPriority(text, named, (id) => beadPriority(project, id));
}

/** Keep what `f` keeps, in priority order, P0 first, each with its priority, worked out once. */
function ordered<T>(items: readonly T[], f: InboxFilter, project: (i: T) => string, priority: (i: T) => Priority, at: (i: T) => number = () => 0): { item: T; p: Priority }[] {
  const rated = items.map((item) => ({ item, p: priority(item) })).filter((x) => keeps(f, project(x.item), x.p));
  return byPriority(rated, (x) => x.p, (x) => at(x.item));
}

/** The Inbox's empty line when the filter hides everything in it. */
export const FILTERED = "Nothing here matches the filter.";

const choiceName = (c: PriorityChoice) => (c === "none" ? "None" : `P${c}`);

/** Filter the Inbox by priority (none picked shows all) and by project. */
function filterBar(f: InboxFilter): HTMLElement {
  const chips = PRIORITY_CHOICES.map((c) => {
    const on = f.priorities.includes(c);
    const b = button(choiceName(c), () => pick({ priorities: toggle(visit ?? savedFilter(), c).priorities }), on ? "inbox-filter-chip on" : "inbox-filter-chip");
    b.setAttribute("aria-pressed", String(on));
    b.title = c === "none" ? "Items with no priority" : `${priorityLabel(c)} items`;
    return b;
  });
  const select = h("select", { class: "inbox-filter-project", "aria-label": "Project" },
    h("option", { value: "" }, "All projects"),
    ...listedProjects().map((p) => h("option", { value: p.id }, projectLabel(p, state.projects)))) as HTMLSelectElement;
  select.value = f.project ?? "";
  select.addEventListener("change", () => pick({ project: select.value || null }));
  // A filter kept from before says so, with a way back to everything.
  const note = isFiltered(f) ? [h("span", { class: "inbox-filter-note" }, "Filtered: some items may be hidden."), 
    ...(f.project === null ? [] : [button("Show all projects", () => pick({ project: null }), "link")]),
    ...(f.priorities.length ? [button("Clear", clearInboxFilter, "link")] : [])] : [];
  return h("div", { class: "inbox-filter", role: "group", "aria-label": "Filter the Inbox" },
    h("span", { class: "muted" }, "Priority"), ...chips, select, ...note);
}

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

/** The inbox as it stands: the loaded threads of each project it lists, against the viewer's read cursors there. */
export function currentInbox(now = Date.now()): Inbox {
  const threads = savedThreads();
  const listing = listedProjects().filter((p) => !isRemoteAgent(p));
  // What the chat's rail marks blue: the viewer's handles there and the mentions they opened.
  const handles = listing.map(ownHandles);
  const selves = listing.map(selfHandles);
  const opened = listing.map((p) => openedIn(browserStore(), p.id));
  const phoneOpened = new Map(listing.map((p) => [p.id, openedIn(phoneReadStore(), p.id)]));
  const projects = listing.map((p, i) => ({ id: p.id, name: p.name, concierge: conciergeName(p), reachable: writableAgents(p), stillAsked: (asks: ChatEvent[]) => stillAsked(p.id, asks), joined: isGuestIn(p.id) ? { viewer: viewerIn(p.id), handles: handles[i] } : undefined }));
  // Where they stopped reading, kept apart for who they are in a project they joined.
  const readAs = (some: typeof projects, viewer: Author) => {
    const was = readCursors(viewer);
    const start = startCursors(some, threads, was);
    return start ? saveCursors(viewer, start) : was;
  };
  const read = { ...readAs(projects.filter((p) => !p.joined), chat.viewer) };
  for (const p of projects) {
    if (!p.joined) continue;
    const at = readAs([p], p.joined.viewer)[p.id];
    if (at) read[p.id] = at;
    else delete read[p.id];
  }
  const who = names(now);
  // A thread grows by new arrays, so its length and last key say whether it changed.
  const from = JSON.stringify([
    chat.viewer,
    who,
    read,
    projects.map((p, i) => {
      const events = threads.get(p.id) ?? [];
      return [p.id, p.name, p.joined?.viewer.id, p.concierge, [...p.reachable].sort(), events.length, lastKey(events), handles[i], selves[i], [...opened[i]], [...phoneOpened.get(p.id)!], taskAsksVersion(p.id)];
    }),
    // A mention stops being marked once it is older than the marks reach.
    Math.floor(now / 3_600_000),
  ]);
  if (memo?.from === from) return memo.inbox;
  const listed = inboxOf(projects, threads, chat.viewer, who, read);
  const marked = withMentionMarks(listed, listing.map((p, i) => {
    const turns = turnsOf((threads.get(p.id) ?? []) as ChatEvent[]);
    const answers = new Set(listed.answer.filter((a) => a.project === p.id).map((a) => a.key));
    return { project: p.id, projectName: p.name, turns, unread: mentionMarks(turns, viewerIn(p.id), handles[i], opened[i], answers, now, selves[i]) };
  }));
  // A mention inside a card is read there. The lead's answers there stay listed: the main chat hides
  // them, and the person's card message already took the question off Needs you, so this row
  // is the only way back to that card.
  const unreadPhoneItem = (i: InboxItem) => !phoneOpened.get(i.project)?.has(phoneReadKey(i));
  const inbox = { ...marked, mentions: marked.mentions.filter((i) => !cardOf(i) && unreadPhoneItem(i)), replies: marked.replies.filter(unreadPhoneItem) };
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
  for (const p of listedProjects()) {
    const saved = savedThread(p.id);
    if (saved) out.set(p.id, saved);
  }
  return out;
}

/** Mark each of `threads` seen to its end, never moving a cursor back. */
function markSeen(threads: Iterable<[string, readonly ChatEvent[]]>, viewer: Author) {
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

/** What the sidebar's Inbox row counts: every item the Inbox lists with no filter, each once. The
 *  Inbox's own line (`sumLine`) says how its sections add up to this. */
export function inboxBadge(): number {
  return state.role === "guest" ? 0 : inboxCount(currentInbox()) + newsToList().length + directMessages().length + supportMessages().length + tickets().length + handsCount() + tasksNeedingYou().length + requestsForHost().length + ownAgentAsks().length + orphanCount() + projectsNeedingYou().length;
}

/** The Mac's Inbox sources, excluding Mac-only conversations, with phone-sized details. Selection
 * and actions live on the phone; producing this list never navigates the Mac window. */
export function phoneInboxEntries(): PhoneInboxEntry[] {
  if (state.role !== "host") return [];
  const now = Date.now();
  const inbox = currentInbox(now);
  const waiting = waitingTasks();
  readMergeAsks(waiting, now);
  const merges = mergeAsks(waiting);
  rememberMergeAsks(merges, waiting, now);
  const merging = new Set(merges.map((a) => `${a.project} ${a.id}`));
  const entries: PhoneInboxEntry[] = merges.map((a) => phoneTaskChecklist(phoneTask(a.project, a.id, a.title, "Merge approvals", () => {
    if (a.news) seenTaskNews([a.news]);
    rereadMergeAsks(a.project);
  }, a.news?.at), a.project, a.id));
  for (const a of orphanMergeAsks(now)) entries.push({
    id: `orphan:${a.project}:${a.id}`, project: a.project, section: "Merge approvals", title: a.title, from: "Approval",
    ...(a.handled === undefined ? {} : { settled: true as const }),
    body: "This project is no longer available on the Mac. Check its source before approving anything.",
    actions: [{ id: "handled", label: a.handled === undefined ? "Mark handled" : "Undo", ...(a.handled === undefined ? {} : { quick: true as const }), run: async () => { setAskHandled(a, a.handled === undefined, Date.now()); render(); } }],
  });
  for (const x of requests()) {
    // A new agent, quoted context or a reason it waits needs the whole item.
    const quick = x.admitted && !x.held.hire && !x.held.offer && !x.held.context && !x.held.capped && fitsRow(x.held.text) ? { quick: true as const } : {};
    entries.push({
      id: `request:${x.project.id}:${x.held.member}:${x.held.id}`, project: x.project.name,
      section: "Requests to your agents", title: `${x.who} → ${heldTo(x.held)}`,
      from: `${x.who} → ${heldTo(x.held)}`, ask: rowWords(x.held.text), ...(x.held.held_at === undefined ? {} : { at: x.held.held_at }),
      body: [x.held.text, hireNote(x.held), x.held.context, x.held.capped,
        x.held.hire || x.held.offer ? "Manage agents on the Mac." : !x.admitted ? "Admit them first, in Share on the Mac." : ""].filter(Boolean).join("\n\n"),
      actions: x.held.hire || x.held.offer ? [] : [
        ...(x.admitted ? [{ id: "approve", label: "Approve", ...quick, run: async () => { const error = await answerHeld(x, true); if (error) throw new Error(error); } }] : []),
        { id: "deny", label: "Deny", ...quick, run: async () => { const error = await answerHeld(x, false); if (error) throw new Error(error); } },
      ],
    });
  }
  for (const { project, ask } of ownAgentAsks()) entries.push({
    id: `own-agent-request:${project.id}:${ask.id}`, project: project.name,
    section: "Requests to your agents", title: `${ask.name.trim() || "Someone who joined"} → @${ask.agent}`,
    from: `${ask.name.trim() || "Someone who joined"} → @${ask.agent}`, ask: rowWords(ask.text), at: ask.at,
    body: ask.text, version: JSON.stringify(ask),
    actions: ([true, false] as const).map((yes) => ({
      id: yes ? "approve" : "deny", label: yes ? "Approve" : "Deny", ...(fitsRow(ask.text) ? { quick: true as const } : {}), run: async () => {
        const why = await answerAgentAsk(project, ask, yes);
        if (why) throw new Error(why);
      },
    })),
  });
  entries.push(...inbox.answer.flatMap((i) => phoneChat(i, "Needs you", cardOf(i)) ?? []));
  for (const item of phoneHands()) {
    const task = item.source.startsWith("task/") ? item.source.split("/").at(-1) : null;
    if (!item.done && task && merging.has(`${item.project} ${task}`)) continue;
    entries.push({ id: `hands:${item.id}`, project: state.projects.find((p) => p.id === item.project)?.name ?? item.project,
      section: "Only you can do", title: item.need.title, from: "Only you can do", ...(item.todo ? { line: firstLine(item.todo, 160) } : {}), ...(item.done ? { settled: true as const } : {}), body: [!item.done && item.todo ? `What to do: ${item.todo}` : "", ...item.need.steps].filter(Boolean).join("\n\n"),
      actions: [{ id: "handled", label: item.done ? "Undo" : "Mark handled", ...(item.done ? { quick: true as const } : {}), run: async () => {
        if (!await setDone(item)) throw new Error("That change wasn't saved. Check the checklist on the Mac.");
      } }],
    });
  }
  for (const p of state.projects) for (const ask of realPrompts(p.id)) entries.push({
    id: `prompt:${p.id}:${ask.id}`, project: p.name, section: "Only you can do", title: `${shownName(p, ask.agent)}: ${ask.question}`,
    from: `${shownName(p, ask.agent)} asks`, ask: ask.question,
    body: [ask.subject, ask.excerpt, !ask.options?.length ? "This prompt must be answered in the agent's terminal on the Mac." : ""].filter(Boolean).join("\n\n"),
    actions: (ask.options ?? []).map((label, i) => ({ id: `option:${i + 1}`, label, run: async () => {
      const result = await call<string>("agent_answer", { id: p.id, cook: ask.agent, ask: ask.id, option: i + 1 });
      if (result !== "pressed") throw new Error("Nothing was pressed: this question changed or left the agent's screen.");
    } })),
  });
  for (const t of tasksNeedingYou()) if (!merging.has(`${t.project} ${t.id}`)) entries.push(phoneTask(t.project, t.id, beadTitle(t.project, t.id) ?? t.id, "Tasks that need you"));
  for (const n of newsToList()) if (!merging.has(`${n.project} ${n.id}`)) entries.push(phoneSeen(phoneTask(n.project, n.id, n.title, "Tasks that need you", () => seenTaskNews([n]), n.at), () => {
    if (readTaskNews().some((now) => now.project === n.project && now.id === n.id && now.at === n.at)) seenTaskNews([n]);
  }, n));
  for (const p of projectRows()) entries.push({
    id: `project:${p.project}`, project: p.name, section: "Projects that need you", title: p.why, body: p.why, actions: [],
  });
  for (const { project } of urgentProjects()) entries.push({
    id: `urgent:${project}`, project: state.projects.find((p) => p.id === project)?.name ?? project, section: "Projects that need you",
    title: "Urgent tasks to go over", body: "Open the Inbox on your Mac to say which of this project's tasks are still Urgent.", actions: [],
  });
  entries.push(...directMessages().map((d) => phoneDm(d)));
  if (supportMessages().length) entries.push({
    id: "notice:support", project: "Yoke team", section: "Yoke team messages", title: "Read on your Mac",
    body: "Open Yoke on your Mac to read and reply to these messages.", actions: [],
  });
  if (tickets().length) entries.push({
    id: "notice:tickets", project: "Yoke team", section: "Support tickets", title: "Read on your Mac",
    body: "Open Yoke on your Mac to read what is new on your support tickets.", actions: [],
  });
  entries.push(...inbox.mentions.flatMap((i) => phoneChatRead(i, "Mentions") ?? []), ...inbox.replies.flatMap((i) => phoneChatRead(i, "New in your threads") ?? []));
  if (!nameKnown()) entries.push({ id: "notice:name", project: "", section: "Inbox", title: "Mentions are still being checked",
    body: "Mentions of you show once Yoke knows your name.", actions: [] });
  return entries;
}

/** Someone's request on a phone row: word for word when it can be answered there, so nothing
 *  `firstLine` leaves out is approved unseen. */
const rowWords = (text: string) => (fitsRow(text) ? text.trim() : firstLine(text, 160));

/** A merge row also stands for its checklist, including the saved completion action. */
function phoneTaskChecklist(entry: PhoneInboxEntry, project: string, task: string): PhoneInboxEntry {
  const item = phoneHands().find((i) => i.source === `task/${project}/${task}`);
  return {
    ...entry,
    body: [entry.body, ...(item?.need.steps ?? [])].join("\n\n"),
    actions: [...entry.actions, ...(item && !item.done ? [{ id: "handled", label: "Mark handled", run: async () => {
      if (!await setDone(item)) throw new Error("That change wasn't saved. Check the checklist on the Mac.");
    } }] : [])],
    refresh: () => { const next = entry.refresh?.(); return next ? phoneTaskChecklist(next, project, task) : null; },
  };
}

/** Mark only the copy the phone drew, retaining its detail after its unread row leaves. */
function phoneSeen(entry: PhoneInboxEntry, seen: () => void, identity?: unknown): PhoneInboxEntry {
  return { ...entry, version: JSON.stringify([entry.version, identity]),
    actions: [...entry.actions, ...(entry.canMarkRead !== false && entry.actions.some((a) => a.text) && !entry.actions.some((a) => a.id === "approve") ? [{ id: "seen", label: "Mark read", run: async () => { seen(); render(); } }] : [])],
    refresh: () => { const next = entry.refresh?.(); return next ? phoneSeen(next, seen, identity) : null; },
  };
}

function phoneChatRead(item: InboxItem, section: string, discussion: CardChat | null = null): PhoneInboxEntry | null {
  const viewer = chat.viewer;
  const entry = phoneChat(item, section, discussion);
  if (!entry) return null;
  return phoneSeen(entry, () => {
    if (JSON.stringify(chat.viewer) !== JSON.stringify(viewer)) return;
    if (item.mention) markOpened(browserStore(), item.project, item.mention);
    markOpened(phoneReadStore(), item.project, phoneReadKey(item));
  }, [item.at, item.mention]);
}

function phoneReadKey(item: InboxItem): string {
  const events = savedThread(item.project) ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if ("id" in e && e.id === item.key && "text" in e && e.text === item.text && e.at === item.at) return JSON.stringify([eventKey(e), item.at]);
  }
  return JSON.stringify([item.key, item.at]);
}

// Phone read receipts have their own marks, independent of rail mention keys.
function phoneReadStore() {
  const store = browserStore();
  return { getItem: (_key: string) => store.getItem("yoke.phoneInbox.read"), setItem: (_key: string, value: string) => store.setItem("yoke.phoneInbox.read", value) };
}

/** Go to a section from its count: open it when it is closed, and bring its heading into view. */
function goToSection(s: HTMLElement) {
  if (s.classList.contains("collapsed")) s.querySelector<HTMLButtonElement>(".needs-toggle")?.click();
  s.scrollIntoView({ block: "start" });
  s.querySelector<HTMLElement>("button, a, summary")?.focus({ preventScroll: true });
}

/** What the badge's number is made of: each section that counts something, by the count in its own
 *  heading, pressed to go there. Sections below the screen are named here too. Null when nothing
 *  waits. */
function sumLine(sections: readonly HTMLElement[]): HTMLElement | null {
  const all = inboxBadge();
  if (!all) return null;
  const parts = sections.flatMap((s) => {
    const n = Number(s.querySelector(".inbox-count")?.textContent ?? 0);
    return n ? [{ s, n, title: s.getAttribute("aria-label") ?? "" }] : [];
  });
  const shown = parts.reduce((sum, p) => sum + p.n, 0);
  return h("p", { class: "inbox-sum" },
    h("span", {}, shown === all ? `${all} waiting:` : `${shown} of ${all} waiting shown${parts.length ? ":" : "."}`),
    ...parts.map(({ s, n, title }) => {
      const b = button([title, " ", h("span", { class: "inbox-sum-n" }, String(n))], () => goToSection(s), "inbox-sum-part");
      b.title = `Go to ${title}`;
      return b;
    }));
}

/** The blocked news the Inbox lists: not a task an unhandled Hands item already stands for. */
const newsToList = () => taskNews().filter((n) => !handsTaskIds(n.project).has(n.id));

/** Every task that may ask for a merge, blocked news first: those Only you can do also stands for are
 *  among them, since a merge approval is listed under Merge approvals alone. One marked handled there
 *  has been dealt with, so it isn't. */
export function waitingTasks(): Waiting[] {
  const news = taskNews().map((n) => ({ project: n.project, id: n.id, news: n }));
  const all: Waiting[] = [...news, ...ownProjects().filter((p) => !isRemoteAgent(p)).flatMap((p) => needsYouTasks(p.id).map((id) => ({ project: p.id, id })))];
  const handled = new Map([...new Set(all.map((w) => w.project))].map((p) => [p, handledTaskIds(p)]));
  return all.filter((w) => !handled.get(w.project)?.has(w.id));
}

/** Open a merge approval's card. Approving it there settles its news, and its task is read again. */
function reviewMerge(a: MergeAsk) {
  openInboxCard({
    kind: "task",
    news: { project: a.project, id: a.id, title: a.title },
    discuss: () => (a.news ? openTask(a.news) : openTaskCard(a.project, a.id)),
    approved: () => {
      if (a.news) seenTaskNews([a.news]);
      rereadMergeAsks(a.project);
    },
  });
}

/** Each of the host's projects' open tasks labelled needs-you, as `needsYouTasks` counts them.
 *  A task an unhandled Hands item stands for is listed there, with its steps, and not again here;
 *  one listed as blocked news is listed once, as that. */
function tasksNeedingYou(): { project: string; id: string }[] {
  const news = new Set(taskNews().map((n) => `${n.project} ${n.id}`));
  return ownProjects().flatMap((p) => {
    const inHands = handsTaskIds(p.id);
    return needsYouTasks(p.id).filter((id) => !inHands.has(id) && !news.has(`${p.id} ${id}`)).map((id) => ({ project: p.id, id }));
  });
}

/** The tasks waiting on the host: blocked ones they answer for, then those labelled needs-you.
 *  Each opens beside the Inbox and stays listed: looking at a task isn't acting on it.
 *  Left out when there are none. */
function needsYouSection(allTasks: { project: string; id: string }[], allNews: TaskNews[], now: number, f: InboxFilter): HTMLElement | null {
  // One order for both kinds, P0 first; at one priority, blocked news (newest first) leads.
  const both = ordered<{ news: TaskNews } | { task: { project: string; id: string } }>(
    [...allNews.map((news) => ({ news })), ...allTasks.map((task) => ({ task }))], f,
    (x) => ("news" in x ? x.news.project : x.task.project),
    (x) => ("news" in x ? taskPriority(x.news.project, x.news.id) : taskPriority(x.task.project, x.task.id)),
    (x) => ("news" in x ? x.news.at : 0));
  if (!both.length) return null;
  const title = "Tasks that need you";
  // Two projects of one name are told apart by where each one's swarm runs.
  const projectName = (id: string) => {
    const p = state.projects.find((x) => x.id === id);
    return p ? projectLabel(p, state.projects) : "";
  };
  const blocked = (n: TaskNews, p: Priority) => {
    const project = projectName(n.project);
    const row = button([
      inboxKindIcon(beadKind(n.project, n.id)),
      priorityIcon(p),
      h("span", { class: "inbox-project" }, project),
      h("span", { class: "inbox-who" }, "Blocked"),
      h("span", { class: "inbox-text" }, `${firstLine(n.title, 120)}. ${n.why === "accountable" ? "You're Accountable for it." : "You're on its Informed list."}`),
      h("span", { class: "inbox-ago muted" }, blockedFor(n.project, n.id, now) ?? ago(n.at, now)),
    ], () => openInboxTask(n.project, n.id, row), "inbox-item");
    row.setAttribute("title", "Open what it needs from you");
    opensInboxTask(row, n.project, n.id);
    return h("li", {}, focusKeyed(row, `inbox:news:${n.project}:${n.id}`));
  };
  const labelled = (t: { project: string; id: string }, p: Priority) => {
    const project = projectName(t.project);
    const howLong = blockedFor(t.project, t.id, now);
    const row = button([
      inboxKindIcon(beadKind(t.project, t.id)),
      priorityIcon(p),
      h("span", { class: "inbox-project" }, project),
      h("span", { class: "inbox-who" }, "Needs you"),
      h("span", { class: "inbox-text" }, firstLine(beadTitle(t.project, t.id) ?? t.id, 160)),
      howLong ? h("span", { class: "inbox-ago muted" }, howLong) : null,
    ], () => openInboxTask(t.project, t.id, row), "inbox-item");
    row.setAttribute("title", "Open what it needs from you");
    opensInboxTask(row, t.project, t.id);
    return h("li", {}, focusKeyed(row, `inbox:task:${t.project}:${t.id}`));
  };
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, h("span", { class: "inbox-count" }, String(both.length))),
    h("ul", { class: "inbox-items" }, ...both.map(({ item, p }) => ("news" in item ? blocked(item.news, p) : labelled(item.task, p)))),
  );
}

/** How many of the Inbox row's items haven't been seen: 0 once the person has looked at them all.
 *  A request to the agents counts until it is answered: looking at it doesn't let it through.
 *  Hands items and tasks that need you stay out: seeing them doesn't settle them and Mark all
 *  read leaves them, so they would keep the pill red for good. */
export function inboxUnreadCount(): number {
  return state.role === "guest" ? 0 : inboxUnread(currentInbox()) + taskNews().length + directMessages().length + supportMessages().length + tickets().length + requestsForHost().length + ownAgentAsks().length;
}

/** The projects with something that needs the person and no row of its own here, and what it is. A
 *  joined project's tasks and questions have none, so its whole light counts. */
function projectRows(): { project: string; name: string; why: string }[] {
  return state.projects.filter((p) => !isRemoteAgent(p)).flatMap((p) => {
    const light = isGuestIn(p.id) ? lightOf(p) : lightBesidesInbox(p);
    return light?.color === "red" ? [{ project: p.id, name: p.name, why: light.why }] : [];
  });
}

/** What the Inbox counts by project: each of those rows, and each project's list of Urgent tasks to
 *  answer, which is a card of its own. */
const projectsNeedingYou = (): { project: string }[] => [...projectRows(), ...urgentProjects()];

function projectsSection(f: InboxFilter): HTMLElement | null {
  // They have no priority, so only the project filter hides one.
  const items = ordered(projectRows(), { ...f, priorities: [] }, (i) => i.project, () => null);
  if (!items.length) return null;
  const title = "Projects that need you";
  return h("section", { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, h("span", { class: "inbox-count" }, String(items.length))),
    h("ul", { class: "inbox-items" }, ...items.map(({ item: i, p }) => {
      const row = button([
        inboxKindIcon("chat"),
        priorityIcon(p),
        h("span", { class: "inbox-project" }, i.name),
        h("span", { class: "inbox-text" }, i.why),
      ], () => {
        leaveInboxFor(i.project);
        select(i.project);
        setMode({ kind: "view" });
      }, "inbox-item");
      row.setAttribute("title", `Open ${i.name}`);
      return h("li", {}, row);
    })));
}

/** Messages from people the host invited, waiting for Approve in the host's projects on this Mac. */
function requests(): HeldRequest[] {
  return heldRequests(ownProjects().filter((p) => !isRemoteAgent(p)));
}

/** Those that wait for the host to press something: not a new agent already queued, waiting for room or starting. */
const requestsForHost = () => requests().filter((x) => needsHost(x.held));
/** How many of them are `project`'s. */
export const requestsWaiting = (project: string): number => requestsForHost().filter((x) => x.project.id === project).length;
/** Messages from projects this person joined to their own agents, waiting for their Approve. */
const ownAgentAsks = () => state.projects.filter((p) => isGuestIn(p.id)).flatMap((project) => waitingAgentAsks(project).map((ask) => ({ project, ask })));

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

/** Dismiss for an agent that started without the host's Approve, and why it failed. No Retire here:
 *  that goes by name, and an agent by this name can be a later one. */
function addedActions({ project, added }: ReturnType<typeof addedHires>[number]): HTMLElement[] {
  const key = `${project.id} ${added.member} ${added.id}`;
  const settle = async (act: () => Promise<string | null>) => {
    const why = await act();
    if (why) requestErrors.set(key, why);
    else requestErrors.delete(key);
    render();
  };
  const dismiss = button("Dismiss", () => void settle(() => dismissAdded(project, added)), "link");
  dismiss.title = added.left ? "Take this off your Inbox" : `Take this off your Inbox; ${added.name} goes on working`;
  const why = requestErrors.get(key);
  return [h("span", { class: "inbox-request-actions" }, dismiss), ...(why ? [h("p", { class: "room-note", role: "alert" }, why)] : [])];
}

function requestsSection(all: HeldRequest[], f: InboxFilter): HTMLElement | null {
  // A request has no priority to filter by and waits on the host's Approve, so only the project
  // filter applies: a priority filter never hides one.
  const items = ordered(all, { ...f, priorities: [] }, (x) => x.project.id, () => null).map((x) => x.item);
  const added = addedHires(ownProjects().filter((p) => !isRemoteAgent(p))).filter((x) => keeps({ ...f, priorities: [] }, x.project.id, null));
  // These wait on this person's Approve, so no filter hides them, whichever project it names.
  const own = ownAgentAsks();
  if (!items.length && !own.length && !added.length) return null;
  const count = items.filter((x) => needsHost(x.held)).length + own.length;
  const title = "Requests to your agents";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, count ? h("span", { class: "inbox-count" }, String(count)) : null),
    h("ul", { class: "inbox-items" }, ...own.map(({ project, ask }) => {
      const { who, actions, why } = agentAskRow(project, ask);
      return h(
        "li",
        { class: "inbox-request" },
        inboxKindIcon("chat"),
        priorityIcon(null),
        h("span", { class: "inbox-project" }, project.name),
        h("span", { class: "inbox-who" }, who),
        h("span", { class: "inbox-request-text" }, ...heldWords(ask.text, project.id, `inbox ${ask.id}`)),
        h("span", { class: "inbox-request-actions" }, ...actions),
        why ? h("p", { class: "room-note", role: "alert" }, why) : null,
      );
    }), ...items.map((x) => {
      const key = `${x.project.id} ${x.held.member} ${x.held.id}`;
      // The who column is cut short, so a new agent's name goes with the request's words.
      const to = x.held.hire ? "a new agent" : x.held.offer ? "their own agent" : heldTo(x.held);
      const busy = answering.has(key);
      const waits = needsHost(x.held);
      const approve = button(approveLabel(x.held), () => answerRequest(x, true), "btn primary");
      approve.title = `${approveTip(x.held)}, in ${x.project.name}`;
      approve.disabled = busy || !x.admitted;
      const deny = button(denyLabel(x.held), () => answerRequest(x, false), "btn");
      deny.title = denyTip(x.held, x.who);
      deny.disabled = busy;
      const why = requestErrors.get(key);
      const step = hireNote(x.held);
      const since = heldSince(x.held);
      return h(
        "li",
        { class: "inbox-request" },
        inboxKindIcon("chat"),
        priorityIcon(null),
        h("span", { class: "inbox-project" }, x.project.name),
        h("span", { class: "inbox-who" }, `${x.who} → ${to}`),
        h("span", { class: "inbox-request-text" }, ...(x.held.hire ? [`${x.held.text}. It would run on your Mac and your agent login.`] : x.held.offer ? [`${x.held.text}. It runs on their Mac, on their login.`] : heldWords(x.held.text, x.project.id, `inbox ${key}`)), x.held.context ? h("pre", { class: "room-context" }, x.held.context) : null),
        h("span", { class: "inbox-request-actions" }, since && waits ? h("span", { class: "inbox-held-since muted", "data-held-at": String(x.held.held_at) }, since) : null, x.admitted ? null : h("span", { class: "muted" }, "Admit them first, in Share. "), waits ? approve : null, hireStep(x.held) === "starting" ? null : deny),
        step ? h("p", { class: "inbox-hire-note", role: "status" }, step) : null,
        why ? h("p", { class: "room-note", role: "alert" }, why) : x.held.capped ? h("p", { class: "room-note inbox-held-capped" }, x.held.capped) : null,
      );
    }), ...added.map((x) => h(
      "li",
      { class: "inbox-request" },
      inboxKindIcon("chat"),
      priorityIcon(null),
      h("span", { class: "inbox-project" }, x.project.name),
      h("span", { class: "inbox-who" }, `${x.who} → a new agent`),
      h("span", { class: "inbox-request-text inbox-hire-added", role: "status" }, x.added.unasked ? `Added ${x.added.name} ${ago(x.added.at, Date.now())}, without asking you. ${x.added.left ? "It has left since." : "It runs on your Mac and your agent login. You can retire it in the agents panel."}` : `Added ${x.added.name}.`),
      ...(x.added.unasked ? addedActions(x) : []),
    ))),
  );
}

/** Conversations with messages this person hasn't read, in every project on this Mac. */
function directMessages(): DmInboxItem[] {
  return unreadDms(dmLists, state.projects, dmName);
}

function openConversation(i: DmInboxItem) {
  leaveInboxFor(i.project);
  setMode({ kind: "view" });
  select(i.project);
  openDm(i.project, i.with);
}

/** Messages from the Yoke team, or to it for a member of the group, this person hasn't read. They
 *  belong to no project, so a filter for one project leaves them out. */
const supportMessages = (f: InboxFilter = NO_FILTER): SupportInboxItem[] => (f.project === null ? unreadSupportMessages() : []);

function openSupport(conversation: number) {
  setMode({ kind: "view" });
  // It belongs to no project, but shows beside one when there is one.
  if (!state.selected && state.projects[0]) select(state.projects[0].id);
  clearForSupport();
  openSupportConversation(conversation);
  render();
}

function supportSection(items: SupportInboxItem[], now: number): HTMLElement | null {
  if (!items.length) return null;
  const title = "Yoke team messages";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, h("span", { class: "inbox-count" }, String(items.length))),
    h("ul", { class: "inbox-items" }, ...items.map((i) => {
      const row = button([
        inboxKindIcon("chat"),
        h("span", { class: "inbox-who" }, i.who),
        h("span", { class: "inbox-text" }, `${firstLine(i.text, 160)}${i.unread > 1 ? ` (${i.unread} new)` : ""}`),
        h("span", { class: "inbox-ago muted" }, ago(i.at, now)),
      ], () => openSupport(i.conversation), "inbox-item support-inbox-item");
      row.setAttribute("title", `Open your conversation with ${i.who}`);
      return h("li", {}, row);
    })),
  );
}

/** The people this member of the Yoke team blocked: each opens their conversation, where Unblock is.
 *  Nothing here waits on anyone, so it has no count. */
function blockedSection(f: InboxFilter): HTMLElement | null {
  const people = f.project === null ? blockedSupport() : [];
  if (!people.length) return null;
  const title = "People you blocked";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title),
    h("ul", { class: "inbox-items" }, ...people.map((b) => {
      const row = button([
        inboxKindIcon("chat"),
        h("span", { class: "inbox-who" }, b.who),
        h("span", { class: "inbox-text" }, b.text === null ? "No messages kept" : firstLine(b.text, 160)),
      ], () => openSupport(b.conversation), "inbox-item blocked-inbox-item");
      row.setAttribute("title", `Open your conversation with ${b.who}, to read it or unblock them`);
      return h("li", {}, row);
    })),
  );
}

/** Support tickets with something this person hasn't opened. Like the messages above, in no project. */
const tickets = (f: InboxFilter = NO_FILTER): TicketUpdate[] => (f.project === null ? unreadTickets() : []);

const TICKET_NEWS = { new: "New", message: "Reply", reply: "Answer" };

/** Opens a page of yoke.is in the browser; whether it opened. */
const openPage = (url: string, what: string) => call("open_url", { url }).then(() => true, () => {
  showNotice(`Couldn't open ${what} in your browser. Try again.`);
  return false;
});

/** Its page opens in the browser, and it leaves the Inbox once it has. */
async function openTicketPage(t: TicketUpdate) {
  if (!(await openPage(t.url, `ticket #${t.number}`))) return;
  markTicketsRead([t]);
  render();
}

function ticketSection(items: TicketUpdate[], now: number, more: string | null): HTMLElement | null {
  if (!items.length && !more) return null;
  const title = "Support tickets";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, items.length ? h("span", { class: "inbox-count" }, String(items.length)) : null),
    h("ul", { class: "inbox-items" }, ...items.map((t) => {
      const row = button([
        inboxKindIcon("chat"),
        h("span", { class: "inbox-who" }, `#${t.number} · ${TICKET_NEWS[t.kind]}`),
        h("span", { class: "inbox-text" }, firstLine(`${t.subject}: ${t.body}`, 160)),
        h("span", { class: "inbox-ago muted" }, ago(Date.parse(t.created_at) || 0, now)),
      ], () => void openTicketPage(t), "inbox-item ticket-inbox-item");
      row.setAttribute("title", `Open ticket #${t.number} on yoke.is`);
      return h("li", {}, row);
    })),
    more ? h("p", { class: "muted ticket-more" }, items.length ? "Only the newest tickets are listed here. " : "Older tickets aren't listed here. ", button("See them all on yoke.is", () => void openPage(more, "your tickets"), "link")) : null,
  );
}

function dmSection(all: DmInboxItem[], now: number, f: InboxFilter): HTMLElement | null {
  const items = ordered(all, f, (i) => i.project, () => null, (i) => i.at);
  if (!items.length) return null;
  const title = "Direct messages";
  return h(
    "section",
    { class: "inbox-section", "aria-label": title },
    h("h2", {}, title, h("span", { class: "inbox-count" }, String(items.length))),
    h("ul", { class: "inbox-items" }, ...items.map(({ item: i, p }) => {
      const row = button([
        inboxKindIcon("chat"),
        priorityIcon(p),
        h("span", { class: "inbox-project" }, i.projectName),
        h("span", { class: "inbox-who" }, i.who),
        h("span", { class: "inbox-text" }, `${firstLine(i.text, 160)}${i.unread > 1 ? ` (${i.unread} new)` : ""}`),
        h("span", { class: "inbox-ago muted" }, ago(i.at, now)),
      ], () => openConversation(i), "inbox-item");
      row.setAttribute("title", `Open your conversation with ${i.who}`);
      return h("li", {}, row);
    })),
  );
}

/** The host's asks that are out, each asking whether it worked. Nothing waits on the answer, so the
 *  section has no count and the sidebar's number leaves it out. */
function shippedSection(f: InboxFilter, now: number): HTMLElement | null {
  const items = ordered(shippedAsks(now), f, (x) => x.ask.project, (x) => taskPriority(x.ask.project, x.ask.last.id), (x) => x.ask.at);
  if (!items.length) return null;
  return h("section", { class: "inbox-section", "aria-label": SHIPPED_TITLE },
    h("h2", {}, SHIPPED_TITLE),
    h("ul", { class: "inbox-items" }, ...items.map(({ item, p }) => {
      const { project, message } = item.ask;
      const where = state.projects.find((x) => x.id === project);
      return shippedRow(item, [inboxKindIcon("chat"), priorityIcon(p), h("span", { class: "inbox-project" }, where ? projectLabel(where, state.projects) : "")], () => {
        leaveInboxFor(project);
        setMode({ kind: "view" });
        select(project);
        // The chat leaves out what was said inside an Inbox card, so there is nothing there to mark.
        const card = cardOf({ project, key: message });
        showInChat(project, message, card ? () => toast(`You wrote that inside an Inbox card, not in the chat. The card is about: ${firstLine(card.about, 120)}`, { plain: true }) : undefined);
      });
    })));
}

/** The project on screen in Chat has been seen up to its newest message. */
export function noteInboxSeen() {
  // A search ends when the Inbox is left, so coming back never hides an item that needs you.
  const inInbox = inboxShown();
  startAsking(Date.now());
  if (!inInbox && query) {
    query = "";
    if (field) field.value = "";
  }
  if (!inInbox) {
    visit = null;
    endShippedAnswers();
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

/** Task news in the host's own projects on this Mac, blocked or done. */
function newsHere(): TaskNews[] {
  const here = new Set(ownProjects().filter((p) => !isRemoteAgent(p)).map((p) => p.id));
  return readTaskNews().filter((n) => here.has(n.project));
}

/** The task news that waits on the host: a blocked task. A done one needs nothing from them, so
 *  the Inbox neither lists nor counts it. */
function taskNews(): TaskNews[] {
  return newsHere().filter((n) => n.to === "blocked");
}

/** Open the task's card on its project's Board; it has been seen. */
function openTask(n: TaskNews) {
  seenTaskNews([n]);
  openTaskCard(n.project, n.id);
}

/** What a task needs from the person, on its card over the project's Inbox, where cards show, or
 *  over the Inbox already open as it is. Approving it there settles its news. */
export function openTaskAsk(project: string, id: string) {
  if (!inboxShown()) openInboxFor(project);
  openInboxCard({
    kind: "task",
    news: { project, id, title: beadTitle(project, id) ?? id },
    discuss: () => openTaskCard(project, id),
    approved: () => {
      seenTaskNews([{ project, id }]);
      rereadMergeAsks(project);
    },
  });
}

function openTaskCard(project: string, id: string) {
  leaveInboxFor(project);
  setMode({ kind: "view" });
  const onBoard = state.selected === project && state.view === "board";
  select(project);
  // A Board on screen opens the card now; a new one opens it once it lists its tasks.
  if (onBoard) openBead(id);
  else landOn(id, false);
  setView("board");
}

function open(item: InboxItem, answer: boolean) {
  // Opening a mention here clears its blue marks, as opening it from the rail does.
  if (item.mention) markOpened(browserStore(), item.project, item.mention);
  leaveInboxFor(item.project);
  setMode({ kind: "view" });
  select(item.project);
  if (answer) showAnswerInChat(item);
  else showInChat(item.project, item.key);
}

/** The Inbox card an item's message was said in, when it was and wasn't taken to the main chat. */
export function cardOf(item: Pick<InboxItem, "project" | "key">, events = savedThread(item.project)): CardChat | null {
  const e = events?.find((x) => x.type === "sent" && x.id === item.key);
  const c = e?.type === "sent" ? decodeCardChat(e.context) : null;
  return c && !c.moved ? c : null;
}

function ago(at: number, now: number): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const hrs = Math.floor(m / 60);
  return hrs < 24 ? `${hrs} h ago` : `${Math.floor(hrs / 24)} d ago`;
}

/** An Inbox row's line: the message's first line without a greeting of the viewer, or, when that
 *  line is only the greeting ("@Dan" and the question below it), the next line. */
export function inboxLine(text: string, names: readonly string[], max = 160): string {
  const lines = stripMarkers(text).replace(REF_LINE, "").split("\n").filter((l) => !isPictureLine(l)).map((l) => firstLine(l, max)).filter(Boolean);
  const greeting = (l: string) => names.some((n) => {
    const name = n.trim().replace(/^@/, "").toLowerCase();
    return !!name && l.replace(/^\[[ARCI]\]\s*/, "").replace(/^@/, "").replace(/[\s,:—–!-]+$/, "").toLowerCase() === name;
  });
  const at = lines.findIndex((l) => !greeting(l));
  if (at < 0) return firstLine(text, max);
  const line = withoutOwnName(lines[at], names.map((n) => n.trim().replace(/^@/, "")));
  // A greeting line's [A], [R], [C] or [I] says why the viewer is addressed: it stays.
  const letter = lines.slice(0, at).map((l) => /^\[[ARCI]\]/.exec(l)?.[0]).find(Boolean);
  return letter && !line.startsWith("[") ? `${letter} ${line}` : line;
}

/** The viewer's own handles in `project`, as its chat's rail marks them. */
function handlesIn(project: string): string[] {
  const p = state.projects.find((x) => x.id === project);
  return p ? ownHandles(p) : [];
}

function section(title: string, all: InboxItem[], now: number, f: InboxFilter, answer = false): HTMLElement | null {
  const items = ordered(all, f, (i) => i.project, (i) => itemPriority(i.project, i.text), (i) => i.at);
  if (!items.length) return null;
  const heading = h("h2", {}, title, h("span", { class: "inbox-count" }, String(items.length)));
  const list = h("ul", { class: "inbox-items" }, ...items.map(({ item: i, p }) => {
      const row = button([
        inboxKindIcon("chat"),
        priorityIcon(p),
        h("span", { class: "inbox-project" }, i.projectName),
        h("span", { class: "inbox-who" }, i.who),
        h("span", { class: "inbox-text" }, inboxLine(i.text, [...names(now), ...handlesIn(i.project)]) || (answer ? NEEDS_ANSWER : "")),
        i.mention ? h("span", { class: "visually-hidden" }, " Mentions you, not opened yet.") : null,
        h("span", { class: "inbox-ago muted" }, ago(i.at, now)),
      ], () => {
        // Said inside an Inbox card: it is answered there, as the main chat doesn't show it.
        const card = cardOf(i);
        if (card) openInboxCard({ kind: "ask", item: i, card, discuss: () => {} });
        else if (answer) openInboxCard({ kind: "ask", item: i, discuss: () => open(i, true) });
        else open(i, false);
      }, i.mention ? "inbox-item mentioned" : "inbox-item");
      focusKeyed(row, `inbox:${title}:${i.project}:${i.key}`);
      row.setAttribute("title", answer ? "Open what it needs from you" : `Open in ${i.projectName}'s chat`);
      return h("li", hostOnlyMark(chat.threads.get(i.project), i.key), row, messagePictures(i.text, i.project, `inbox ${i.project} ${i.key}`));
    }));
  const attrs = { class: "inbox-section", "aria-label": title };
  return title === NEEDS_YOU_TITLE ? needsDisclosure("inbox", title, attrs, heading, list) : h("section", attrs, heading, list);
}

/** What the Inbox's search field holds; empty shows every item. */
let query = "";
/** One field kept across redraws, so polling never takes the caret or a half-typed word from it. */
let field: HTMLInputElement | null = null;

// Leaving the Inbox ends its search and a visit's filter; going back brings both back.
onLeavingInbox(() => {
  const was = { query, visit };
  return () => {
    ({ query, visit } = was);
    if (field) field.value = query;
  };
});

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
  if (!words.length) { endNeedsSearch(); return null; }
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
    if (here) revealNeedsDisclosure(s);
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
  const f = filterNow();
  const inbox = currentInbox(now);
  const news = taskNews();
  const dms = directMessages();
  // All of them count and are marked read; a filter for one project only leaves them unlisted.
  const support = supportMessages();
  const asked = tickets();
  const held = requests();
  const unread = inboxUnread(inbox) + news.length + dms.length + support.length + asked.length;
  // It reads every item, so under a filter it says it reaches the hidden ones too.
  const markRead = button(isFiltered(f) ? "Mark all read, hidden ones too" : "Mark all read", () => {
    for (const [id, events] of savedThreads()) markSeen([[id, events]], viewerIn(id));
    for (const i of inbox.mentions) if (i.mention) markOpened(browserStore(), i.project, i.mention);
    // Done news isn't listed, but it is this Mac's news too: it goes with the rest.
    seenTaskNews(newsHere());
    for (const d of dms) void call("dm_read", { id: d.project, with: d.with, at: d.at }).then(() => refreshDms(), () => {});
    for (const m of support) markSupportRead(m.conversation);
    markTicketsRead(asked);
    render();
  }, "link");
  markRead.disabled = !unread;
  // Mark all read would clear items the search hides, which the person can't see.
  const searching = searchWords(query).length > 0;
  if (searching) {
    markRead.disabled = true;
    markRead.title = "Show all to mark everything read";
  }
  const waiting = waitingTasks();
  readMergeAsks(waiting, now);
  const asks = mergeAsks(waiting);
  rememberMergeAsks(asks, waiting, now);
  const merging = new Set(asks.map((a) => `${a.project} ${a.id}`));
  const orphans = orphanMergeAsks(now);
  const isMerge = (t: { project: string; id: string }) => merging.has(`${t.project} ${t.id}`);
  const needing = tasksNeedingYou();
  // One list: a section shows only while something is in it.
  const sections = [
    // A gone project's approval has no priority to filter by, and no project but "all" to show under.
    mergeSection(ordered(asks, f, (a) => a.project, (a) => taskPriority(a.project, a.id), (a) => a.news?.at ?? 0), f.project === null ? orphans : [], now, reviewMerge, (a) => markTaskHandled(a.project, a.id)),
    // Someone is waiting on each of these, so they come before the tasks and questions, however many.
    requestsSection(held, f),
    section(NEEDS_YOU_TITLE, inbox.answer, now, f, true),
    handsSection((project, task) => keeps(f, project, task ? taskPriority(project, task) : null), (project, task) => (task ? taskPriority(project, task) : null), (project) => keeps({ ...f, priorities: [] }, project, null), (project, id) => merging.has(`${project} ${id}`), { ask: (project, task, say, steps) => handsAsk(project, task, say, steps, () => openTaskAsk(project, task)), open: openTaskAsk }),
    needsYouSection(needing.filter((t) => !isMerge(t)), newsToList().filter((n) => !isMerge(n)), now, f),
    projectsSection(f),
    urgentSection((project) => keeps(f, project, 0)),
    dmSection(dms, now, f),
    supportSection(supportMessages(f), now),
    ticketSection(tickets(f), now, f.project === null ? moreTickets() : null),
    section("Mentions", inbox.mentions, now, f),
    section("New in your threads", inbox.replies, now, f),
    shippedSection(f, now),
  ].filter((s): s is HTMLElement => s !== null);
  // A search says what it found, "Nothing in the Inbox matches" included, in place of the empty line.
  const blocked = blockedSection(f);
  const note = applySearch([...sections, blocked]);
  // Until the host's name is read, mentions can't be found, so an empty list can't say nothing waits.
  // A filter that hides everything says so, rather than that nothing waits.
  // The filter hid something only when the Inbox holds something at all.
  const anything = inbox.answer.length + inbox.mentions.length + inbox.replies.length + news.length + needing.length + requestsForHost().length + dms.length + support.length + asked.length + handsCount() + orphans.length + projectsNeedingYou().length > 0;
  const empty = searching ? null : isFiltered(f) && anything ? h("p", { class: "muted inbox-empty" }, FILTERED) : !nameKnown() ? null : h("p", { class: "muted inbox-empty" }, "Nothing needs you right now.");
  return h(
    "main",
    { class: "form-view inbox" },
    h("div", { class: "inbox-head" }, searchField(), markRead),
    filterBar(f),
    searching ? null : sumLine(sections),
    note,
    ...(sections.length ? sections : [empty]),
    blocked,
    // Mentions are found by the host's name, which can't be read yet.
    nameKnown() ? null : h("p", { class: "muted inbox-note" }, "Mentions of you show once Yoke knows your name."),
  );
}
