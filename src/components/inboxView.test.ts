// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { HOST, NEEDS_ANSWER_MARKER, eventKey, type ChatEvent } from "../thread";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local" } }], mode: { kind: "inbox" }, view: "chat", selected: "p" as string | null },
  call: vi.fn(async () => "DROdio"),
  render: vi.fn(),
  select: vi.fn(),
  setMode: vi.fn(),
  setView: vi.fn(),
}));
vi.mock("../app", () => app);
const board = vi.hoisted(() => ({ landOn: vi.fn(), openBead: vi.fn() }));
vi.mock("../board", () => board);
const chat = vi.hoisted(() => ({ threads: new Map<string, ChatEvent[]>(), viewer: { name: "", role: "host" }, beadIds: new Map<string, Set<string>>(), priorities: new Map<string, number | null>() }));
vi.mock("../chat", () => ({
  chat,
  savedThread: (id: string) => chat.threads.get(id),
  writableAgents: () => new Set<string>(),
  beadTitle: (_p: string, id: string) => (id === "t-1" ? "Approve the release" : undefined),
  beadPriority: (p: string, id: string) => chat.priorities.get(`${p}/${id}`),
}));
const hands = vi.hoisted(() => ({ count: 0, tasks: [] as string[] }));
vi.mock("./hands", () => ({ handsCount: () => hands.count, handsTaskIds: (p: string) => new Set(p === "p" ? hands.tasks : []), handsSection: () => {
  const s = document.createElement("section");
  s.setAttribute("aria-label", "Only you can do");
  return s;
} }));
const needs = vi.hoisted(() => ({ ids: [] as string[], q: [] as string[] }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => (p === "p" ? needs.ids : p === "q" ? needs.q : []) }));
const showInChat = vi.hoisted(() => vi.fn());
const handles = vi.hoisted(() => ({ own: [] as string[] }));
const showAnswerInChat = vi.hoisted(() => vi.fn());
vi.mock("./chatView", () => ({ showInChat, showAnswerInChat, ownHandles: () => handles.own }));
const card = vi.hoisted(() => ({ openInboxCard: vi.fn() }));
vi.mock("./inboxCard", () => card);
const logOpen = vi.hoisted(() => ({ for: null as string | null }));
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: (p: string) => logOpen.for === p }));
const room = vi.hoisted(() => ({
  held: [] as { project: { id: string; name: string }; held: { member: string; id: string; text: string; cook?: string }; who: string; admitted: boolean }[],
  answerHeld: vi.fn(async (_x: unknown, _approve: boolean): Promise<string | null> => null),
}));
vi.mock("../room", () => ({ heldRequests: () => room.held, answerHeld: room.answerHeld }));

const events: ChatEvent[] = [
  { type: "sent", id: "s1", at: 10, text: "Ship it", to: "p", label: "AD" },
  { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text: "Shipped." },
  { type: "posted", id: "q1", at: 30, file: "g", text: `${NEEDS_ANSWER_MARKER}\nDeploy now?` },
];

beforeEach(() => {
  room.held = [];
  room.answerHeld.mockReset();
  room.answerHeld.mockImplementation(async () => null);
  localStorage.clear();
  handles.own = [];
  hands.count = 0;
  hands.tasks = [];
  needs.ids = [];
  needs.q = [];
  app.state.projects = app.state.projects.slice(0, 1);
  chat.threads = new Map([["p", events]]);
  chat.beadIds = new Map();
  chat.priorities = new Map();
  app.state.mode = { kind: "inbox" };
  app.select.mockReset();
  app.setMode.mockReset();
  app.setView.mockReset();
  board.landOn.mockReset();
  board.openBead.mockReset();
  showInChat.mockReset();
  showAnswerInChat.mockReset();
  card.openInboxCard.mockReset();
});

const sections = (el: HTMLElement) => Object.fromEntries([...el.querySelectorAll("section")].map((s) => [s.getAttribute("aria-label"), [...s.querySelectorAll(".inbox-item")].map((b) => b.textContent)]));

it("starts each project read up to now, so only what comes after shows; a question waits regardless", async () => {
  const { inboxView } = await import("./inboxView");
  const el = inboxView();
  const found = sections(el);
  expect(found["Needs your answer"]).toHaveLength(1);
  expect(found["Needs your answer"][0]).toContain("Deploy now?");
  expect([found.Mentions, found["New in your threads"]]).toEqual([[], []]);
  // Until the host's name is read, mentions of them can't be found, and the section says so.
  expect(el.textContent).toContain("Mentions show once Yoke knows your name.");
  await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
  expect(inboxView().textContent).toContain("No new mentions of you.");
});

it("a question opens its card, whose Discuss opens it in the chat", async () => {
  const { inboxView } = await import("./inboxView");
  inboxView().querySelector<HTMLButtonElement>("section[aria-label='Needs your answer'] .inbox-item")!.click();
  expect(app.setMode).not.toHaveBeenCalled();
  const [source] = card.openInboxCard.mock.calls[0];
  expect(source).toMatchObject({ kind: "ask", item: { project: "p", key: "q1" } });
  source.discuss();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(showAnswerInChat).toHaveBeenCalledWith(expect.objectContaining({ key: "q1" }));
});

it("a reply after the cursor shows under your threads, opens in its chat, and Mark all read clears it", async () => {
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "sent|s1", n: 1 } } }));
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  let el = inboxView();
  expect(sections(el)["New in your threads"]).toHaveLength(1);
  expect([inboxBadge(), inboxUnreadCount()]).toEqual([2, 2]);
  el.querySelector<HTMLButtonElement>("section[aria-label='New in your threads'] .inbox-item")!.click();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(app.select).toHaveBeenCalledWith("p");
  expect(showInChat).toHaveBeenCalledWith("p", "s1");
  el = inboxView();
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(sections(inboxView())["New in your threads"]).toHaveLength(0);
  // The question still waits on an answer, but it has been seen: counted, no longer unread.
  expect([inboxBadge(), inboxUnreadCount()]).toEqual([1, 0]);
});

it("a new question alone turns the pill red and enables Mark all read, which marks it seen", async () => {
  // Read up to the reply, so the question after it is the only new item.
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: eventKey(events[1]), n: 1 } } }));
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const markRead = () => [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!;
  expect([inboxBadge(), inboxUnreadCount(), markRead().disabled]).toEqual([1, 1, false]);
  markRead().click();
  expect([inboxBadge(), inboxUnreadCount(), markRead().disabled]).toEqual([1, 0, true]);
});

it("looking at a project's chat marks it read up to its newest message; another view doesn't", async () => {
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "sent|s1", n: 1 } } }));
  const { noteInboxSeen } = await import("./inboxView");
  const { readCursors } = await import("../inboxRead");
  app.state.mode = { kind: "inbox" };
  noteInboxSeen();
  expect(readCursors(HOST).p).toEqual({ k: "sent|s1", n: 1 });
  app.state.mode = { kind: "view" };
  noteInboxSeen();
  expect(readCursors(HOST).p).toEqual({ k: "posted|q1", n: 2 });
});

it("Mark all read never moves a cursor back over an older copy of a thread", async () => {
  // q has an unread reply, so the button is live; p is drawn from an older copy than its cursor.
  app.state.projects = [...app.state.projects, { id: "q", name: "Site", chief: "AD", kitchen: { host: "local" } }];
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "posted|q1", n: 2 }, q: { k: "sent|s1", n: 0 } } }));
  chat.threads = new Map([["p", events.slice(0, 2)], ["q", events.slice(0, 2)]]);
  const { inboxView } = await import("./inboxView");
  const { readCursors } = await import("../inboxRead");
  const el = inboxView();
  const mark = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!;
  expect(mark.disabled).toBe(false);
  mark.click();
  expect(readCursors(HOST)).toEqual({ p: { k: "posted|q1", n: 2 }, q: { k: "reply|s1|f", n: 1 } });
  app.state.projects = app.state.projects.slice(0, 1);
});

it("the inbox reads the backend's saved copy, not lines only shown on screen", async () => {
  const shownOnly: ChatEvent = { type: "bot", id: "b1", at: 40, alias: "x", role: "bot", from: "x", text: "@DROdio shown, never saved" };
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "sent|s1", n: 0 } } }));
  const chatMod = await import("../chat");
  const spy = vi.spyOn(chatMod, "savedThread").mockImplementation(() => events);
  chat.threads = new Map([["p", [...events, shownOnly]]]);
  const { currentInbox } = await import("./inboxView");
  expect(currentInbox().mentions).toEqual([]);
  spy.mockRestore();
});


it("a project's chat and its agents' conversation each count what came since their own cursor", async () => {
  localStorage.clear();
  app.state.mode = { kind: "inbox" };
  const talk: ChatEvent[] = [
    ...events,
    { type: "agent_chat", id: "a1", at: 40, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: "Picked it up." },
  ];
  chat.threads = new Map([["p", talk]]);
  const { unreadCount, hasAgentTalk } = await import("./inboxView");
  // First sight starts at the end.
  expect([unreadCount("p", "chat"), unreadCount("p", "agents")]).toEqual([0, 0]);
  chat.threads = new Map([["p", [...talk,
    { type: "posted", id: "q2", at: 50, file: "h", text: "An update" },
    { type: "agent_chat", id: "a2", at: 51, from: { name: "AD", project: "p" }, to: { name: "fern", project: "p" }, text: "Thanks." },
    { type: "agent_chat", id: "a3", at: 52, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: "Next one?" },
  ]]]);
  expect([unreadCount("p", "chat"), unreadCount("p", "agents")]).toEqual([1, 2]);
  expect(hasAgentTalk("p")).toBe(true);
});

it("the agents' conversation is seen while its log is open, beside any view; the chat only in Chat", async () => {
  const { unreadCount, noteInboxSeen } = await import("./inboxView");
  const thread: ChatEvent[] = [
    ...events,
    { type: "agent_chat", id: "a1", at: 40, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: "Picked it up." },
  ];
  chat.threads = new Map([["p", thread]]);
  // Both read up to the first line: the reply, the question and the agent line are unread.
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "sent|s1", n: 0 }, "p#agents": { k: "sent|s1", n: 0 } } }));
  expect([unreadCount("p", "chat"), unreadCount("p", "agents")]).toEqual([2, 1]);
  app.state.mode = { kind: "view" };
  app.state.view = "board";
  logOpen.for = "p";
  noteInboxSeen();
  expect([unreadCount("p", "chat"), unreadCount("p", "agents")]).toEqual([2, 0]);
  logOpen.for = null;
  app.state.view = "chat";
  noteInboxSeen();
  expect(unreadCount("p", "chat")).toBe(0);
});


it("a project whose agents were only hired or retired has no agent conversation to show", async () => {
  const { hasAgentTalk } = await import("./inboxView");
  chat.threads = new Map([["p", [...events, { type: "agent_chat", id: "h1", at: 60, from: { name: "AD", project: "p" }, to: { name: "fern", project: "p" }, text: "Hired fern.", activity: "hired" }]]]);
  expect(hasAgentTalk("p")).toBe(false);
});

it("a task you're Accountable or Informed for that was blocked or done waits under Tasks, counted, until opened", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t1", title: "Sign the Mac build", to: "blocked" }, why: "accountable" }, { change: { id: "t2", title: "Ship docs", to: "done" }, why: "informed" }], Date.now());
  // Another Mac's project isn't this inbox's.
  addTaskNews("elsewhere", [{ change: { id: "t9", title: "Not here", to: "done" }, why: "accountable" }], Date.now());
  const { inboxView, inboxBadge } = await import("./inboxView");
  let el = inboxView();
  expect(sections(el).Tasks).toEqual([
    "P…YokeBlockedSign the Mac build. You're Accountable for it.just now",
    "P…YokeDoneShip docs. You're on its Informed list.just now",
  ]);
  expect(inboxBadge()).toBe(3);
  app.state.view = "chat";
  el.querySelector<HTMLButtonElement>("section[aria-label='Tasks'] .inbox-item")!.click();
  // A blocked task opens its card first; Discuss there opens it on its Board.
  expect(app.setMode).not.toHaveBeenCalled();
  const [source] = card.openInboxCard.mock.calls[0];
  expect(source).toMatchObject({ kind: "task", news: { id: "t1", to: "blocked" } });
  // Opening the card isn't acting on it: the task stays listed until approved or opened on the Board.
  expect(sections(inboxView()).Tasks).toHaveLength(2);
  source.discuss();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(app.select).toHaveBeenCalledWith("p");
  expect(board.landOn).toHaveBeenCalledWith("t1", false);
  expect(app.setView).toHaveBeenCalledWith("board");
  el = inboxView();
  expect(sections(el).Tasks).toHaveLength(1);
  expect(inboxBadge()).toBe(2);
  // On the project's Board already, the card opens at once.
  app.state.view = "board";
  el.querySelector<HTMLButtonElement>("section[aria-label='Tasks'] .inbox-item")!.click();
  expect(board.openBead).toHaveBeenCalledWith("t2");
  app.state.view = "chat";
  expect(sections(inboxView()).Tasks).toEqual([]);
  expect(inboxView().textContent).toContain("No task you're Accountable for or Informed on was blocked or done.");
});

it("Mark all read clears task news too", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t1", title: "Sign the Mac build", to: "blocked" }, why: "accountable" }], Date.now());
  const { inboxView, inboxBadge } = await import("./inboxView");
  const markRead = [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!;
  expect(markRead.disabled).toBe(false);
  markRead.click();
  expect(sections(inboxView()).Tasks).toEqual([]);
  expect(inboxBadge()).toBe(1);
});

it("an agent's message waiting on you carries its review pill, and one without a notice has none", async () => {
  chat.threads = new Map([["p", [
    ...events,
    { type: "posted", id: "q2", at: 40, file: "h", text: `_Shown before review._\n\n${NEEDS_ANSWER_MARKER}\nMerge it?` },
  ]]]);
  const { inboxView } = await import("./inboxView");
  const rows = [...inboxView().querySelectorAll("section[aria-label='Needs your answer'] .inbox-item")];
  expect(Object.fromEntries(rows.map((row) => [row.querySelector(".inbox-text")?.textContent, row.querySelector(".review-badge")?.textContent ?? null])))
    .toEqual({ "Deploy now?": null, "Merge it?": "Shown before review" });
});

it("an agent's question to you, which no reviewer reads, says Unreviewed as its chat line does", async () => {
  chat.threads = new Map([["p", [...events, { type: "agent_chat", id: "a9", at: 50, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nWhich port?` }]]]);
  const { inboxView } = await import("./inboxView");
  const rows = [...inboxView().querySelectorAll("section[aria-label='Needs your answer'] .inbox-item")];
  expect(Object.fromEntries(rows.map((row) => [row.querySelector(".inbox-text")?.textContent, row.querySelector(".review-badge")?.textContent ?? null])))
    .toEqual({ "Which port?": "Unreviewed", "Deploy now?": null });
});

it("lists a mention of you blue until it is opened there or from the rail, even one from before the cursor", async () => {
  const priya = { id: "m0", name: "Priya Nair", role: "guest" as const };
  const mentioned: ChatEvent[] = [{ type: "sent", id: "m1", at: Date.now() - 60_000, text: "@ana can you check the pricing copy?", to: "p", label: "AD", author: priya }, ...events];
  chat.threads = new Map([["p", mentioned]]);
  handles.own = ["ana"];
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "posted|q1", n: 3 } } }));
  const { inboxView, inboxBadge, mentionCounts } = await import("./inboxView");
  const mentionCount = (p: string) => mentionCounts().get(p) ?? 0;
  const blue = () => [...inboxView().querySelectorAll<HTMLButtonElement>("section[aria-label='Mentions'] .inbox-item.mentioned")];
  expect(blue().map((b) => [b.textContent, b.title])).toEqual([[expect.stringMatching(/Priya Nair@ana can you check.*\? Mentions you, not opened yet\./), "Open in Yoke's chat"]]);
  expect([mentionCount("p"), inboxBadge()]).toEqual([1, 2]);
  blue()[0].click();
  expect(showInChat).toHaveBeenCalledWith("p", "m1");
  expect([blue(), mentionCount("p"), inboxBadge()]).toEqual([[], 0, 1]);

  // Opened from the chat's rail instead, it clears here too; Mark all read opens what is left.
  localStorage.removeItem("yoke.mentionsOpened");
  const { markOpened, browserStore } = await import("../mentionMarksLogic");
  expect(blue()).toHaveLength(1);
  markOpened(browserStore(), "p", "m1");
  expect(blue()).toHaveLength(0);
  localStorage.removeItem("yoke.mentionsOpened");
  [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(blue()).toHaveLength(0);
});

it("keeps a question waiting on your answer under Needs your answer, not blue, beside a blue mention", async () => {
  const priya = { id: "m0", name: "Priya Nair", role: "guest" as const };
  const asked: ChatEvent[] = [{ type: "posted", id: "q2", at: Date.now() - 60_000, file: "h", text: `${NEEDS_ANSWER_MARKER}\n@ana ship it?` }, { type: "sent", id: "m2", at: Date.now() - 30_000, text: "@ana thoughts?", to: "p", label: "AD", author: priya }];
  chat.threads = new Map([["p", asked]]);
  handles.own = ["ana"];
  const { inboxView, mentionCounts } = await import("./inboxView");
  const mentionCount = (p: string) => mentionCounts().get(p) ?? 0;
  const el = inboxView();
  expect(el.querySelectorAll("section[aria-label='Needs your answer'] .inbox-item.mentioned")).toHaveLength(0);
  expect([...el.querySelectorAll("section[aria-label='Mentions'] .inbox-item.mentioned")].map((b) => b.textContent)).toEqual([expect.stringContaining("@ana thoughts?")]);
  expect(mentionCount("p")).toBe(1);
});

it("lists the tasks that need you and what only you can do, counts both, and opens a task's card on its Board", async () => {
  needs.ids = ["t-1", "t-2"];
  hands.count = 2;
  const { inboxView, inboxBadge } = await import("./inboxView");
  const el = inboxView();
  const order = [...el.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  expect(order.slice(0, 3)).toEqual(["Needs your answer", "Only you can do", "Tasks that need you"]);
  const rows = [...el.querySelectorAll<HTMLButtonElement>("section[aria-label='Tasks that need you'] .inbox-item")];
  // A task whose title isn't loaded yet shows its id.
  expect(rows.map((b) => [b.textContent, b.title])).toEqual([["P…YokeNeeds youApprove the release", "Open in Yoke's Board"], ["P…YokeNeeds yout-2", "Open in Yoke's Board"]]);
  // The question waiting on an answer, two tasks and two things only the person can do.
  expect(inboxBadge()).toBe(5);
  rows[0].click();
  expect([app.setMode.mock.lastCall?.[0], app.select.mock.lastCall?.[0], board.landOn.mock.lastCall, app.setView.mock.lastCall?.[0]]).toEqual([{ kind: "view" }, "p", ["t-1", false], "board"]);
  // Mark all read leaves them: each needs the person to act, not to look.
  [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(inboxBadge()).toBe(5);
});

it("says so when no task waits on you", async () => {
  const { inboxView } = await import("./inboxView");
  expect(inboxView().querySelector("section[aria-label='Tasks that need you']")!.textContent).toBe("Tasks that need youNo task is waiting on you.");
});

it("counts a task once when a Hands item already stands for it, listing it there with its steps", async () => {
  needs.ids = ["t-1", "t-2"];
  // One unhandled Hands item, made from task t-1.
  hands.count = 1;
  hands.tasks = ["t-1"];
  const { inboxView, inboxBadge } = await import("./inboxView");
  const rows = [...inboxView().querySelectorAll("section[aria-label='Tasks that need you'] .inbox-item")].map((b) => b.textContent);
  expect(rows).toEqual(["P…YokeNeeds yout-2"]);
  // The question waiting on an answer, the Hands item and t-2: as many as the Board's two tasks plus the question.
  expect(inboxBadge()).toBe(3);
});

it("a blocked task leaves Tasks once its card's Approve records the approval", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t1", title: "Sign the Mac build", to: "blocked" }, why: "accountable" }], Date.now());
  const { inboxView } = await import("./inboxView");
  inboxView().querySelector<HTMLButtonElement>("section[aria-label='Tasks'] .inbox-item")!.click();
  const [source] = card.openInboxCard.mock.calls[0];
  expect(sections(inboxView()).Tasks).toHaveLength(1);
  source.approved();
  expect(sections(inboxView()).Tasks).toEqual([]);
});

it("each row has a priority icon, P0 first down to P4, and the Inbox filters by priority and by project", async () => {
  app.state.projects = [...app.state.projects.slice(0, 1), { id: "q", name: "Site", chief: "AD", kitchen: { host: "local" } }];
  needs.ids = ["t-3", "t-0", "t-n", "t-4"];
  needs.q = ["q-1"];
  for (const [k, v] of [["p/t-3", 3], ["p/t-0", 0], ["p/t-n", null], ["p/t-4", 4], ["q/q-1", 1]] as const) chat.priorities.set(k, v);
  // A question that names a P1 task takes the task's priority.
  chat.beadIds.set("p", new Set(["t-1"]));
  chat.priorities.set("p/t-1", 1);
  chat.threads = new Map([["p", [...events, { type: "posted", id: "q2", at: 40, file: "h", text: `${NEEDS_ANSWER_MARKER}\nCan t-1 ship today?` } as ChatEvent]]]);
  const { inboxView } = await import("./inboxView");
  const rows = (el: HTMLElement, section: string) =>
    [...el.querySelectorAll(`section[aria-label='${section}'] .inbox-item`)].map((b) => `${b.querySelector(".inbox-prio")!.textContent} ${b.querySelector(".inbox-text")!.textContent}`);
  let el = inboxView();
  // Unrated (P–) sorts after P2 and ahead of P3 and P4.
  expect(rows(el, "Tasks that need you")).toEqual(["P0 t-0", "P1 q-1", "P– t-n", "P3 t-3", "P4 t-4"]);
  expect(rows(el, "Needs your answer")).toEqual(["P1 Can t-1 ship today?", "P– Deploy now?"]);
  expect(el.querySelector("section[aria-label='Tasks that need you'] .inbox-prio")!.getAttribute("aria-label")).toBe("Priority P0 Urgent");
  const chip = (name: string) => [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === name)!;
  chip("P0").click();
  el = inboxView();
  expect(rows(el, "Tasks that need you")).toEqual(["P0 t-0"]);
  expect(rows(el, "Needs your answer")).toEqual([]);
  // What the filter hid isn't called nothing waiting, and the count is what's shown.
  expect(el.querySelector("section[aria-label='Needs your answer']")!.textContent).toBe("Needs your answerNothing here matches the filter.");
  expect(el.querySelector("section[aria-label='Tasks that need you'] .inbox-count")!.textContent).toBe("1");
  expect(chip("P0").getAttribute("aria-pressed")).toBe("true");
  chip("None").click();
  expect(rows(inboxView(), "Tasks that need you")).toEqual(["P0 t-0", "P– t-n"]);
  // Both chips off again: every priority. Then one project only.
  chip("P0").click();
  chip("None").click();
  const pick = inboxView().querySelector<HTMLSelectElement>(".inbox-filter-project")!;
  pick.value = "q";
  pick.dispatchEvent(new Event("change"));
  el = inboxView();
  expect(rows(el, "Tasks that need you")).toEqual(["P1 q-1"]);
  expect(rows(el, "Needs your answer")).toEqual([]);
  // The pick stays picked.
  expect(el.querySelector<HTMLSelectElement>(".inbox-filter-project")!.value).toBe("q");
  expect(JSON.parse(localStorage.getItem("yoke.inbox.filter")!)).toEqual({ priorities: [], project: "q" });
  // A kept filter says so, Mark all read says it reaches hidden items, and Clear shows everything.
  expect(el.querySelector(".inbox-filter-note")!.textContent).toBe("Filtered: some items may be hidden.");
  expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Mark all read, hidden ones too")).toBe(true);
  [...el.querySelectorAll<HTMLButtonElement>(".inbox-filter button")].find((b) => b.textContent === "Clear")!.click();
  el = inboxView();
  expect(el.querySelector(".inbox-filter-note")).toBeNull();
  expect(rows(el, "Tasks that need you")).toHaveLength(5);
});

it("a task whose Board isn't read yet shows P… and stays under a priority filter; filters work when storage fails", async () => {
  needs.ids = ["t-0", "t-x"];
  chat.priorities.set("p/t-0", 0);
  chat.priorities.set("p/t-3", 3);
  needs.ids.push("t-3");
  const { inboxView } = await import("./inboxView");
  const set = localStorage.setItem.bind(localStorage);
  const failing = vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => {
    if (k === "yoke.inbox.filter") throw new Error("full");
    set(k, v);
  });
  try {
    const codes = () => [...inboxView().querySelectorAll("section[aria-label='Tasks that need you'] .inbox-prio")].map((i) => i.textContent);
    expect(codes()).toEqual(["P0", "P…", "P3"]);
    [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === "P0")!.click();
    expect(codes()).toEqual(["P0", "P…"]);
    [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter button")].find((b) => b.textContent === "Clear")!.click();
    expect(codes()).toEqual(["P0", "P…", "P3"]);
    expect(localStorage.getItem("yoke.inbox.filter")).toBeNull();
  } finally {
    failing.mockRestore();
  }
});

it("a message from someone you invited waits under Requests to your agents, counted, for Approve or Deny", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const before = [inboxBadge(), inboxUnreadCount()];
  const sam = { project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "@app please delete the old logs", cook: "app" }, who: "Sam", admitted: true };
  const wren = { project: { id: "p", name: "Yoke" }, held: { member: "m2", id: "c2", text: "hi" }, who: "Wren", admitted: false };
  room.held = [sam, wren];
  expect([inboxBadge(), inboxUnreadCount()]).toEqual([before[0] + 2, before[1] + 2]);
  const el = inboxView();
  const rows = [...el.querySelectorAll<HTMLElement>("section[aria-label='Requests to your agents'] .inbox-request")];
  expect(rows.map((r) => r.querySelector(".inbox-who")!.textContent)).toEqual(["Sam → @app", "Wren → the Concierge"]);
  expect(rows[0].textContent).toContain("@app please delete the old logs");
  const press = (row: HTMLElement, label: string) => [...row.querySelectorAll("button")].find((b) => b.textContent === label)!;
  // Someone not let in yet can be denied, not approved.
  expect([press(rows[1], "Approve").disabled, press(rows[1], "Deny").disabled]).toEqual([true, false]);
  expect(rows[1].textContent).toContain("Admit them first");
  press(rows[0], "Approve").click();
  // A second press while the first is out sends nothing more.
  press(rows[0], "Deny").click();
  expect(room.answerHeld.mock.calls).toEqual([[sam, true]]);
  await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
  room.answerHeld.mockImplementation(async () => "admit them first");
  press(inboxView().querySelectorAll<HTMLElement>(".inbox-request")[1], "Deny").click();
  expect(room.answerHeld.mock.calls[1]).toEqual([wren, false]);
  await vi.waitFor(() => expect(inboxView().querySelector(".inbox-request [role=alert]")?.textContent).toBe("admit them first"));
});

it("counts and lists a held request beside what only you can do and the tasks that need you", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const unread = inboxUnreadCount();
  needs.ids = ["t-1"];
  hands.count = 2;
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "ship it" }, who: "Sam", admitted: true }];
  const order = [...inboxView().querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  expect(order.slice(0, 5)).toEqual(["Needs your answer", "Only you can do", "Tasks that need you", "Requests to your agents", "Direct messages"]);
  // The question waiting on an answer, two Hands items, one task and one held request.
  expect(inboxBadge()).toBe(5);
  // The held request is unread until answered; Hands items and tasks need acting on, not seeing.
  expect(inboxUnreadCount()).toBe(unread + 1);
});

it("says so when nobody you invited is waiting on your Approve", async () => {
  const { inboxView } = await import("./inboxView");
  expect(inboxView().querySelector("section[aria-label='Requests to your agents']")!.textContent).toContain("Nobody you invited is waiting on your Approve.");
});

it("a priority filter never hides a request waiting on your Approve; the project filter does", async () => {
  app.state.projects = [...app.state.projects.slice(0, 1), { id: "q", name: "Site", chief: "AD", kitchen: { host: "local" } }];
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "hi" }, who: "Sam", admitted: true }];
  const { inboxView } = await import("./inboxView");
  const requests = () => inboxView().querySelectorAll("section[aria-label='Requests to your agents'] .inbox-request").length;
  [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === "P0")!.click();
  expect(requests()).toBe(1);
  const pick = inboxView().querySelector<HTMLSelectElement>(".inbox-filter-project")!;
  pick.value = "q";
  pick.dispatchEvent(new Event("change"));
  expect(requests()).toBe(0);
  [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter button")].find((b) => b.textContent === "Clear")!.click();
  room.held = [];
});
