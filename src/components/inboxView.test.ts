// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { HOST, NEEDS_ANSWER_MARKER, eventKey, type ChatEvent } from "../thread";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local" } }], mode: { kind: "inbox" }, view: "chat", selected: "p" as string | null, status: new Map<string, unknown>() },
  call: vi.fn(async () => "DROdio"),
  refreshProject: vi.fn(async () => {}),
  render: vi.fn(),
  select: vi.fn(),
  setMode: vi.fn(),
  setView: vi.fn(),
  showNotice: vi.fn(),
  inboxShown: () => app.state.mode.kind === "inbox",
}));
vi.mock("../app", () => app);
const board = vi.hoisted(() => ({ landOn: vi.fn(), openBead: vi.fn() }));
vi.mock("../board", () => board);
const chat = vi.hoisted(() => ({ threads: new Map<string, ChatEvent[]>(), viewer: { name: "", role: "host" }, beadIds: new Map<string, Set<string>>(), priorities: new Map<string, number | null>(), beadMarks: new Map<string, Map<string, { epic: boolean }>>() }));
vi.mock("../chat", () => ({
  chat,
  savedThread: (id: string) => chat.threads.get(id),
  readJoined: vi.fn(async () => {}),
  threadTurns: () => [],
  writableAgents: () => new Set<string>(),
  notedBeads: () => [],
  beadTitle: (_p: string, id: string) => (id === "t-1" ? "Approve the release" : undefined),
  beadPriority: (p: string, id: string) => chat.priorities.get(`${p}/${id}`),
}));
const hands = vi.hoisted(() => ({ count: 0, tasks: [] as string[], hide: false, items: [] as import("./hands").HandsItem[] }));
vi.mock("./hands", () => ({ handledTaskIds: () => new Set<string>(), markTaskHandled: () => null, handsCount: () => hands.count, handsTaskIds: (p: string) => new Set(p === "p" ? hands.tasks : []), handsSection: () => {
  if (hands.hide) return null;
  const s = document.createElement("section");
  s.setAttribute("aria-label", "Only you can do");
  return s;
}, phoneHands: () => hands.items, setDone: vi.fn(async () => true) }));
const needs = vi.hoisted(() => ({ ids: [] as string[], q: [] as string[] }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => (p === "p" ? needs.ids : p === "q" ? needs.q : []) }));
const showInChat = vi.hoisted(() => vi.fn());
const handles = vi.hoisted(() => ({ own: [] as string[], self: [] as string[] }));
const showAnswerInChat = vi.hoisted(() => vi.fn());
vi.mock("./chatView", () => ({ showInChat, showAnswerInChat, ownHandles: () => handles.own, selfHandles: () => handles.self }));
const card = vi.hoisted(() => ({ openInboxCard: vi.fn(), approveTaskDetail: vi.fn(async () => ({ reached: true, note: "", actor: "Sam" })) }));
vi.mock("./inboxCard", () => card);
const tasks = vi.hoisted(() => ({ openInboxTask: vi.fn(), openProjectTask: vi.fn(), opensInboxTask: (el: HTMLElement) => el }));
vi.mock("./chatTaskPanel", () => tasks);
const logOpen = vi.hoisted(() => ({ for: null as string | null }));
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: (p: string) => logOpen.for === p, hideAgentChatLog: () => {} }));
const room = vi.hoisted(() => ({
  held: [] as { project: { id: string; name: string }; held: { member: string; id: string; text: string; cook?: string; hire?: unknown; approved?: unknown; held_at?: number }; who: string; admitted: boolean }[],
  added: [] as { project: { id: string; name: string }; who: string; added: { member: string; id: string; name: string; at: number; unasked?: boolean; left?: boolean } }[],
  answerHeld: vi.fn(async (_x: unknown, _approve: boolean): Promise<string | null> => null),
  dismissAdded: vi.fn(async (_p: unknown, _a: unknown): Promise<string | null> => null),
}));
const lights = vi.hoisted(() => new Map<string, { color: string; why: string }>());
const wholeLights = vi.hoisted(() => new Map<string, { color: string; why: string }>());
vi.mock("../statusLights", () => ({ lightOf: (p: { id: string }) => wholeLights.get(p.id) ?? null, lightBesidesInbox: (p: { id: string }) => lights.get(p.id) ?? null }));
vi.mock("../room", () => ({ roomMembers: () => [], heldRequests: () => room.held, addedHires: () => room.added, answerHeld: room.answerHeld, dismissAdded: room.dismissAdded }));

const support = vi.hoisted(() => ({ unread: [] as import("../supportDmLogic").SupportInboxItem[], markRead: vi.fn() }));
vi.mock("../supportDm", async (original) => ({
  ...await original<typeof import("../supportDm")>(),
  unreadSupportMessages: () => support.unread,
  markSupportRead: support.markRead,
}));

const events: ChatEvent[] = [
  { type: "sent", id: "s1", at: 10, text: "Ship it", to: "p", label: "AD" },
  { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text: "Shipped." },
  { type: "posted", id: "q1", at: 30, file: "g", text: `${NEEDS_ANSWER_MARKER}\nDeploy now?` },
];

beforeEach(async () => {
  tasks.openInboxTask.mockReset();
  // The filter is kept in the module across draws, so each test starts with none.
  (await import("./inboxView")).clearInboxFilter();
  support.unread = [];
  support.markRead.mockClear();
  room.held = [];
  room.added = [];
  room.answerHeld.mockReset();
  room.answerHeld.mockImplementation(async () => null);
  localStorage.clear();
  handles.own = [];
  handles.self = [];
  hands.count = 0;
  hands.tasks = [];
  hands.items = [];
  hands.hide = false;
  lights.clear();
  wholeLights.clear();
  needs.ids = [];
  needs.q = [];
  app.state.projects = app.state.projects.slice(0, 1);
  chat.beadMarks = new Map();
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
  expect(found["Needs you"]).toHaveLength(1);
  expect(found["Needs you"][0]).toContain("Deploy now?");
  // Needs you starts open, and its heading can close it.
  const needs = el.querySelector<HTMLElement>("section[aria-label='Needs you']")!;
  expect([needs.classList.contains("collapsed"), needs.querySelector("h2 > .needs-toggle")?.getAttribute("aria-expanded")]).toEqual([false, "true"]);
  // Nothing new under Mentions or your threads, so neither section shows.
  expect(Object.keys(found)).toEqual(["Needs you", "Only you can do"]);
  // Until the host's name is read, mentions of them can't be found, and the Inbox says so.
  expect(el.textContent).toContain("Mentions of you show once Yoke knows your name.");
  await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
  expect(inboxView().textContent).not.toContain("Yoke knows your name");
});

it("a question opens its card, whose Show in the chat opens it there", async () => {
  const { inboxView } = await import("./inboxView");
  inboxView().querySelector<HTMLButtonElement>("section[aria-label='Needs you'] .inbox-item")!.click();
  expect(app.setMode).not.toHaveBeenCalled();
  const [source] = card.openInboxCard.mock.calls[0];
  expect(source).toMatchObject({ kind: "ask", item: { project: "p", key: "q1" } });
  source.discuss();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "view" });
  expect(showAnswerInChat).toHaveBeenCalledWith(expect.objectContaining({ key: "q1" }));
});

it("each kind of item that opens another project names that project over it, and Back to Inbox brings back the search", async () => {
  const { inboxView, noteInboxSeen } = await import("./inboxView");
  const { arrivalBar } = await import("./inboxArrival");
  const { dmLists } = await import("../dm");
  const q = { id: "q", name: "Atlas", chief: "AQ", kitchen: { host: "local" } };
  app.state.projects.push(q);
  chat.threads = new Map([["q", events]]);
  chat.beadMarks.set("q", new Map([["t-1", { epic: false }]]));
  needs.q = ["t-1"];
  lights.set("q", { color: "red", why: "1 agent is blocked" });
  dmLists.set("q", { conversations: [{ with: "user_sam", unread: 1, last: { text: "Hello", when: 50 } }] } as never);
  app.setMode.mockImplementation((mode: { kind: string }) => { app.state.mode = mode; });
  app.select.mockImplementation((id: string) => { app.state.selected = id; });
  const named: Record<string, string | undefined> = {};
  try {
    for (const title of ["Needs you", "New in your threads", "Direct messages", "Projects that need you"]) {
      app.state.mode = { kind: "inbox" };
      app.state.selected = "p";
      // Opening a project's chat reads it, so each round starts with its reply unread.
      localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { q: { k: "sent|s1", n: 1 } } }));
      card.openInboxCard.mockReset();
      const el = inboxView();
      const search = el.querySelector<HTMLInputElement>(".inbox-search")!;
      search.value = "Atlas";
      search.dispatchEvent(new Event("input"));
      inboxView().querySelector<HTMLButtonElement>(`section[aria-label='${title}'] .inbox-item`)!.click();
      card.openInboxCard.mock.calls[0]?.[0].discuss();
      noteInboxSeen();
      expect(search.value).toBe("");
      const bar = arrivalBar(q as never);
      named[title] = bar?.querySelector("strong")?.textContent ?? undefined;
      [...(bar?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Back to Inbox")?.click();
      expect([title, app.state.mode.kind, app.state.selected, search.value]).toEqual([title, "inbox", "p", "Atlas"]);
      search.value = "";
      search.dispatchEvent(new Event("input"));
    }
  } finally {
    dmLists.delete("q");
    app.state.selected = "p";
    app.setMode.mockReset();
    app.select.mockReset();
  }
  expect(named).toEqual({ "Needs you": "Atlas", "New in your threads": "Atlas", "Direct messages": "Atlas", "Projects that need you": "Atlas" });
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
  expect(sections(inboxView())["New in your threads"]).toBeUndefined();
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
  expect(readCursors(HOST).p).toEqual({ k: "posted|q1", n: 2, before: ["reply|s1|f", "sent|s1"] });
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
  expect(readCursors(HOST)).toEqual({ p: { k: "posted|q1", n: 2 }, q: { k: "reply|s1|f", n: 1, before: ["sent|s1"] } });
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

it("shares the chat's build of a conversation instead of building it again", async () => {
  const { turns } = await import("../thread");
  let builds = 0;
  const ask = Object.defineProperty({ type: "sent", id: "s9", at: 10, text: "Ship it", label: "AD" }, "to", { enumerable: true, get: () => (builds++, "p") }) as ChatEvent;
  const thread: ChatEvent[] = [ask, { type: "reply", id: "s9", at: 20, file: "f9", seq: 1, is_final: true, text: "Shipped." }];
  chat.threads = new Map([["p", thread]]);
  turns(thread);
  expect(builds).toBe(1);
  const { currentInbox } = await import("./inboxView");
  currentInbox();
  expect(builds).toBe(1);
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

it("a blocked task you're Accountable or Informed for waits under Tasks that need you, counted, and opens over the Inbox, still listed; a done one isn't listed", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t1", title: "Sign the Mac build", to: "blocked" }, why: "accountable" }, { change: { id: "t2", title: "Ship docs", to: "done" }, why: "informed" }], Date.now());
  // Another Mac's project isn't this inbox's.
  addTaskNews("elsewhere", [{ change: { id: "t9", title: "Not here", to: "blocked" }, why: "accountable" }], Date.now());
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  let el = inboxView();
  expect(el.querySelector("section[aria-label='Tasks']")).toBeNull();
  expect(sections(el)["Tasks that need you"]).toEqual(["P…YokeBlockedSign the Mac build. You're Accountable for it.just now"]);
  // The question and the blocked task: a done task needs nothing from the host. The question was
  // there before this Mac first looked, so only the task is new.
  expect([inboxBadge(), inboxUnreadCount()]).toEqual([2, 1]);
  app.state.view = "chat";
  el.querySelector<HTMLButtonElement>("section[aria-label='Tasks that need you'] .inbox-item")!.click();
  // The task itself, in one press, with the Inbox still the page and no card between.
  expect(tasks.openInboxTask).toHaveBeenCalledExactlyOnceWith("p", "t1", expect.any(HTMLButtonElement));
  expect([card.openInboxCard.mock.calls, app.setMode.mock.calls, app.select.mock.calls, app.setView.mock.calls]).toEqual([[], [], [], []]);
  // Looking at it isn't acting on it: it stays listed and counted.
  el = inboxView();
  expect(sections(el)["Tasks that need you"]).toHaveLength(1);
  expect(inboxBadge()).toBe(2);
});

it("lists a blocked task that is also labelled needs-you once, as blocked news", async () => {
  const { addTaskNews, seenTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t-1", title: "Approve the release", to: "blocked" }, why: "accountable" }], Date.now());
  needs.ids = ["t-1", "t-2"];
  const { inboxView, inboxBadge } = await import("./inboxView");
  expect(sections(inboxView())["Tasks that need you"]).toEqual(["P…YokeBlockedApprove the release. You're Accountable for it.just now", "P…YokeNeeds yout-2"]);
  expect(inboxBadge()).toBe(3);
  // Approved, it is no longer news, but its label still says it needs you: listed once, as that,
  // and counted once.
  seenTaskNews([{ project: "p", id: "t-1" }]);
  expect(sections(inboxView())["Tasks that need you"]).toEqual(["P…YokeNeeds youApprove the release", "P…YokeNeeds yout-2"]);
  expect(inboxBadge()).toBe(3);
});

it("Mark all read clears done task news too, though it isn't listed", async () => {
  const { addTaskNews, readTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t2", title: "Ship docs", to: "done" }, why: "informed" }, { change: { id: "t1", title: "Sign the Mac build", to: "blocked" }, why: "accountable" }], Date.now());
  const { inboxView } = await import("./inboxView");
  [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(readTaskNews()).toEqual([]);
});

it("doesn't say nothing needs you while mentions of you can't be found yet", async () => {
  chat.threads = new Map([["p", events.slice(0, 2)]]);
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: eventKey(events[1]), n: 1 } } }));
  hands.hide = true;
  vi.resetModules();
  // The host's name hasn't come back yet.
  let answer = (_name: string) => {};
  const asked = new Promise<string>((resolve) => (answer = resolve));
  const usual = app.call.getMockImplementation()!;
  app.call.mockImplementation((...args: unknown[]) => (args[0] === "host_name" ? asked : (usual as (...a: unknown[]) => Promise<string>)(...args)));
  const { inboxView } = await import("./inboxView");
  const el = inboxView();
  expect([el.querySelector(".inbox-empty"), el.querySelector(".inbox-note")?.textContent]).toEqual([null, "Mentions of you show once Yoke knows your name."]);
  answer("DROdio");
  await vi.waitFor(() => expect(inboxView().querySelector(".inbox-empty")?.textContent).toBe("Nothing needs you right now."));
  app.call.mockImplementation(usual);
});

it("marks each row chat or task with a named icon, and a bead the Board marked an epic as an epic", async () => {
  // The real needs-you list leaves epics out; this stands in for any source that names one.
  needs.ids = ["t-1", "e-1"];
  chat.beadMarks = new Map([["p", new Map([["t-1", { epic: false }], ["e-1", { epic: true }]])]]);
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "ship it" }, who: "Sam", admitted: true }];
  const { inboxView } = await import("./inboxView");
  const el = inboxView();
  const kinds = (label: string) => [...el.querySelectorAll(`section[aria-label='${label}'] li > :first-child .inbox-kind, section[aria-label='${label}'] li > .inbox-kind`)].map((k) => [k.getAttribute("role"), k.getAttribute("aria-label"), k.querySelector("svg") !== null]);
  expect(kinds("Needs you")).toEqual([["img", "Chat", true]]);
  expect(kinds("Tasks that need you")).toEqual([["img", "Task", true], ["img", "Epic", true]]);
  expect(kinds("Requests to your agents")).toEqual([["img", "Chat", true]]);
});

it("hides every empty section and says once that nothing needs you", async () => {
  chat.threads = new Map([["p", events.slice(0, 2)]]);
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: eventKey(events[1]), n: 1 } } }));
  const { inboxView } = await import("./inboxView");
  // The Hands mock always draws its section; its own hiding is tested in hands.test.ts.
  const labels = [...inboxView().querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  expect(labels).toEqual(["Only you can do"]);
  hands.hide = true;
  // Once the host's name is read, so that mentions of them can be looked for.
  await vi.waitFor(() => expect(inboxView().querySelector(".inbox-note")).toBeNull());
  const el = inboxView();
  expect(el.querySelectorAll("section")).toHaveLength(0);
  expect(el.querySelector(".inbox-empty")?.textContent).toBe("Nothing needs you right now.");
});

it("each item that opens a card has a focus key of its own, the same on every draw", async () => {
  const { inboxView } = await import("./inboxView");
  needs.ids = ["t-1", "t-2"];
  const keys = () => [...inboxView().querySelectorAll<HTMLElement>("section:is([aria-label='Needs you'], [aria-label='Tasks that need you']) .inbox-item")].map((b) => b.dataset.focusKey);
  const first = keys();
  expect(first).toHaveLength(3);
  expect(first.every(Boolean) && new Set(first).size === 3).toBe(true);
  expect(keys()).toEqual(first);
});

it("Mark all read clears task news too", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t1", title: "Sign the Mac build", to: "blocked" }, why: "accountable" }], Date.now());
  const { inboxView, inboxBadge } = await import("./inboxView");
  const markRead = [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!;
  expect(markRead.disabled).toBe(false);
  markRead.click();
  expect(sections(inboxView())["Tasks that need you"]).toBeUndefined();
  expect(inboxBadge()).toBe(1);
});

it("no line waiting on you says whether it was reviewed, a line an earlier version labelled included", async () => {
  chat.threads = new Map([["p", [
    ...events,
    { type: "posted", id: "q2", at: 40, file: "h", text: `_Shown before review._\n\n${NEEDS_ANSWER_MARKER}\nMerge it?` },
    { type: "agent_chat", id: "a9", at: 50, from: { name: "fern", project: "p" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nWhich port?` },
  ]]]);
  const { inboxView } = await import("./inboxView");
  const section = inboxView().querySelector("section[aria-label='Needs you']")!;
  expect([...section.querySelectorAll(".inbox-item .inbox-text")].map((t) => t.textContent).sort()).toEqual(["Deploy now?", "Merge it?", "Which port?"]);
  expect(section.textContent).not.toMatch(/review/i);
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
  expect(blue().map((b) => [b.textContent, b.title])).toEqual([[expect.stringMatching(/Priya Naircan you check.*\? Mentions you, not opened yet\./), "Open in Yoke's chat"]]);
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

it("lists a reminder you left yourself with your own @name under Mentions until you open it", async () => {
  const reminder: ChatEvent[] = [{ type: "sent", id: "r1", at: Date.now() - 60_000, text: "@ana renew the domain on Friday", to: "p", label: "AD" }];
  chat.threads = new Map([["p", reminder]]);
  handles.own = ["ana", "all-people"];
  handles.self = ["ana"];
  const { inboxView, mentionCounts } = await import("./inboxView");
  const blue = () => [...inboxView().querySelectorAll<HTMLButtonElement>("section[aria-label='Mentions'] .inbox-item.mentioned")];
  expect(blue().map((b) => b.textContent)).toEqual([expect.stringMatching(/renew the domain on Friday/)]);
  expect(mentionCounts().get("p")).toBe(1);
  blue()[0].click();
  expect(showInChat).toHaveBeenCalledWith("p", "r1");
  expect(blue()).toEqual([]);
});

it("drops a question once the task it was about no longer needs you", async () => {
  const { inboxView } = await import("./inboxView");
  const { forgetTaskAsks, noteNeeds } = await import("../taskAsks");
  forgetTaskAsks();
  const min = 60_000;
  chat.threads.set("p", [
    { type: "posted", id: "q1", at: 100 * min, file: "g", text: `${NEEDS_ANSWER_MARKER}\ntask-1 needs you: A or B?` },
    { type: "posted", id: "q2", at: 101 * min, file: "h", text: `${NEEDS_ANSWER_MARKER}\nWhich logo?` },
  ]);
  const asked = () => [...inboxView().querySelectorAll("section[aria-label='Needs you'] .inbox-item")].map((e) => e.textContent).join("|");
  noteNeeds("p", new Set(["y-1"]), ["y-1"], 100 * min);
  noteNeeds("p", new Set(["y-1"]), ["y-1"], 101 * min);
  expect(asked()).toContain("A or B?");
  noteNeeds("p", new Set(), ["y-1"], 200 * min);
  noteNeeds("p", new Set(), ["y-1"], 202 * min);
  expect(asked()).not.toContain("A or B?");
  expect(asked()).toContain("Which logo?");
  forgetTaskAsks();
});

it("keeps a question waiting on your answer under Needs you, not blue, beside a blue mention", async () => {
  const priya = { id: "m0", name: "Priya Nair", role: "guest" as const };
  const asked: ChatEvent[] = [{ type: "posted", id: "q2", at: Date.now() - 60_000, file: "h", text: `${NEEDS_ANSWER_MARKER}\n@ana ship it?` }, { type: "sent", id: "m2", at: Date.now() - 30_000, text: "@ana thoughts?", to: "p", label: "AD", author: priya }];
  chat.threads = new Map([["p", asked]]);
  handles.own = ["ana"];
  const { inboxView, mentionCounts } = await import("./inboxView");
  const mentionCount = (p: string) => mentionCounts().get(p) ?? 0;
  const el = inboxView();
  expect(el.querySelectorAll("section[aria-label='Needs you'] .inbox-item.mentioned")).toHaveLength(0);
  expect([...el.querySelectorAll("section[aria-label='Mentions'] .inbox-item.mentioned")].map((b) => b.textContent)).toEqual([expect.stringMatching(/Priya Nairthoughts\?/)]);
  expect(mentionCount("p")).toBe(1);
});

it("lists the tasks that need you and what only you can do, counts both, and opens a task over the Inbox", async () => {
  needs.ids = ["t-1", "t-2"];
  hands.count = 2;
  const { inboxView, inboxBadge } = await import("./inboxView");
  const el = inboxView();
  const order = [...el.querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  expect(order.slice(0, 3)).toEqual(["Needs you", "Only you can do", "Tasks that need you"]);
  const rows = [...el.querySelectorAll<HTMLButtonElement>("section[aria-label='Tasks that need you'] .inbox-item")];
  // A task whose title isn't loaded yet shows its id.
  expect(rows.map((b) => [b.textContent, b.title])).toEqual([["P…YokeNeeds youApprove the release", "Open what it needs from you"], ["P…YokeNeeds yout-2", "Open what it needs from you"]]);
  // The question waiting on an answer, two tasks and two things only the person can do.
  expect(inboxBadge()).toBe(5);
  rows[0].click();
  expect(tasks.openInboxTask).toHaveBeenCalledExactlyOnceWith("p", "t-1", rows[0]);
  expect(app.setMode).not.toHaveBeenCalled();
  // Mark all read leaves them: each needs the person to act, not to look.
  [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(inboxBadge()).toBe(5);
});

it("leaves Tasks that need you out when no task waits on you", async () => {
  const { inboxView } = await import("./inboxView");
  expect(inboxView().querySelector("section[aria-label='Tasks that need you']")).toBeNull();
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

it("a question the lead asks inside an Inbox card stays listed and opens that card's conversation", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { inboxView } = await import("./inboxView");
  const context = encodeCardChat({ card: "ask:p:q1", about: "AD asks: Deploy now?" });
  chat.threads = new Map([["p", [
    ...events,
    { type: "sent", id: "c1", at: 40, text: "What would deploying now break?", to: "p", label: "AD", context },
    { type: "reply", id: "c1", at: 50, file: "h", seq: 1, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nNothing; shall I go ahead?` },
  ]]]);
  const el = inboxView();
  const answer = sections(el)["Needs you"];
  // The person's own message in the card came after the card's question, so only the lead's is left.
  expect(answer).toHaveLength(1);
  expect(answer[0]).toContain("shall I go ahead?");
  const row = [...el.querySelectorAll<HTMLButtonElement>("section[aria-label='Needs you'] .inbox-item")].find((b) => b.textContent?.includes("shall I go ahead?"))!;
  row.click();
  const [source] = card.openInboxCard.mock.calls[0];
  expect(source).toMatchObject({ kind: "ask", item: { key: "c1" }, card: { card: "ask:p:q1", about: "AD asks: Deploy now?" } });
  // Not a jump to the main chat, which doesn't show it.
  source.discuss();
  expect(showAnswerInChat).not.toHaveBeenCalled();
  expect(showInChat).not.toHaveBeenCalled();
});

it("the lead's answer inside a card is listed as new in your threads, and opens that card", async () => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { inboxView } = await import("./inboxView");
  const context = encodeCardChat({ card: "ask:p:q1", about: "AD asks: Deploy now?" });
  // Read up to now first, so only what comes after counts as new.
  inboxView();
  chat.threads = new Map([["p", [
    ...events,
    { type: "sent", id: "c1", at: Date.now() + 1000, text: "What would deploying now break?", to: "p", label: "AD", context },
    { type: "reply", id: "c1", at: Date.now() + 2000, file: "h", seq: 1, is_final: true, text: "Nothing that isn't behind a flag." },
    { type: "sent", id: "m1", at: Date.now() + 3000, text: "Ship the docs too", to: "p", label: "AD" },
    { type: "reply", id: "m1", at: Date.now() + 4000, file: "i", seq: 1, is_final: true, text: "Docs shipped." },
  ]]]);
  const el = inboxView();
  const replies: (string | null)[] = sections(el)["New in your threads"];
  expect(replies.some((r) => r?.includes("Docs shipped."))).toBe(true);
  // The person's card message took the question off Needs you, so this row is the way back to it.
  expect(sections(el)["Needs you"]).toBeUndefined();
  const row = [...el.querySelectorAll<HTMLButtonElement>("section[aria-label='New in your threads'] .inbox-item")].find((b) => b.textContent?.includes("behind a flag"));
  expect(row).toBeDefined();
  row!.click();
  const [source] = card.openInboxCard.mock.calls[0];
  expect(source).toMatchObject({ kind: "ask", item: { key: "c1" }, card: { card: "ask:p:q1", about: "AD asks: Deploy now?" } });
  expect(showInChat).not.toHaveBeenCalled();
});

it("doesn't open a question with your own name: the Inbox is yours", async () => {
  chat.threads = new Map([["p", [...events, { type: "posted", id: "q2", at: 40, file: "h", text: `${NEEDS_ANSWER_MARKER}\n@DROdio, merge PR #12 now?` } as ChatEvent]]]);
  const { inboxView } = await import("./inboxView");
  inboxView();
  // The host's name is read on the first draw.
  await vi.waitFor(() => expect(inboxView().querySelector(".inbox-note")).toBeNull());
  const rows = sections(inboxView())["Needs you"];
  expect(rows.some((r: string | null) => r?.includes("merge PR #12 now?"))).toBe(true);
  expect(rows.some((r: string | null) => r?.includes("DROdio"))).toBe(false);
});

it("skips a row's line that is only a greeting of you, and keeps the words' own case", async () => {
  const { inboxLine } = await import("./inboxView");
  expect(inboxLine("<!-- yoke:needs-answer -->\n@DROdio\n\nnpm test fails on main: retry?", ["DROdio"])).toBe("npm test fails on main: retry?");
  expect(inboxLine("[A] @DROdio,\nShip it?", ["DROdio"])).toBe("[A] Ship it?");
  expect(inboxLine("@team, ship it?", ["DROdio", "@team"])).toBe("ship it?");
});

it("shows a row's words when they start on the line after the task the message is about", async () => {
  const { inboxLine } = await import("./inboxView");
  expect(inboxLine("re: epic-ep1\n- check this", ["DROdio"])).toBe("check this");
  expect(inboxLine("<!-- yoke:needs-answer -->\n@DROdio re: epic-ep1\n> Ship it?", ["DROdio"])).toBe("Ship it?");
  // With no words on the next line, the task stays: alone, or before a paste or an attachment.
  expect(inboxLine("re: epic-ep1", ["DROdio"])).toBe("re: epic-ep1");
  expect(inboxLine("re: epic-ep1\n\n```pasted\nlog\n```", ["DROdio"])).toBe("re: epic-ep1");
  expect(inboxLine("re: epic-ep1\n\nAttached:\n- /tmp/a.png", ["DROdio"])).toBe("re: epic-ep1");
  expect(inboxLine("re: epic-ep1 what next?\nmore", ["DROdio"])).toBe("re: epic-ep1 what next?");
});

it("shows a row's words after many markers on one line", async () => {
  const { inboxLine } = await import("./inboxView");
  expect(inboxLine(`${"<!-- yoke:quiet -->".repeat(60)}\nplain words`, ["DROdio"])).toBe("plain words");
});

it("reads the same as the other previews after a review notice", async () => {
  const { inboxLine } = await import("./inboxView");
  const { firstLine } = await import("../attention");
  const text = "_Shown before review._\nre: epic-ep1\n- check this";
  expect(firstLine(text)).toBe("check this");
  expect(inboxLine(text, ["DROdio"])).toBe("check this");
});

it("shows a row's first line as it was when nothing greets you, or there is nothing else", async () => {
  const { inboxLine } = await import("./inboxView");
  expect(inboxLine("**Ship it?**\nmore", ["DROdio"])).toBe("Ship it?");
  expect(inboxLine("@DROdio", ["DROdio"])).toBe("@DROdio");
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
  expect(rows(el, "Needs you")).toEqual(["P1 Can t-1 ship today?", "P– Deploy now?"]);
  expect(el.querySelector("section[aria-label='Tasks that need you'] .inbox-prio")!.getAttribute("aria-label")).toBe("Priority P0 Urgent");
  const chip = (name: string) => [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === name)!;
  chip("P0").click();
  el = inboxView();
  expect(rows(el, "Tasks that need you")).toEqual(["P0 t-0"]);
  // A section the filter emptied is left out, as an empty one is, and the count is what's shown.
  expect(el.querySelector("section[aria-label='Needs you']")).toBeNull();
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
  expect(rows(el, "Needs you")).toEqual([]);
  // The pick stays picked.
  expect(el.querySelector<HTMLSelectElement>(".inbox-filter-project")!.value).toBe("q");
  expect(JSON.parse(localStorage.getItem("yoke.inbox.filter")!)).toEqual({ priorities: [], project: "q" });
  // A kept filter says so, Mark all read says it reaches hidden items, and Show all projects undoes it.
  expect(el.querySelector(".inbox-filter-note")!.textContent).toBe("Filtered: some items may be hidden.");
  expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Mark all read, hidden ones too")).toBe(true);
  [...el.querySelectorAll<HTMLButtonElement>(".inbox-filter button")].find((b) => b.textContent === "Show all projects")!.click();
  el = inboxView();
  expect(el.querySelector(".inbox-filter-note")).toBeNull();
  expect(rows(el, "Tasks that need you")).toHaveLength(5);
});

it("a filter on an Inbox with nothing in it says nothing needs you, not that the filter hid it", async () => {
  chat.threads = new Map([["p", events.slice(0, 2)]]);
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: eventKey(events[1]), n: 1 } } }));
  hands.hide = true;
  const { inboxView } = await import("./inboxView");
  await vi.waitFor(() => expect(inboxView().querySelector(".inbox-note")).toBeNull());
  [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === "P0")!.click();
  const el = inboxView();
  expect(el.querySelector(".inbox-empty")?.textContent).toBe("Nothing needs you right now.");
});

it("orders Tasks that need you P0 first across blocked and labelled tasks", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t-4", title: "Low", to: "blocked" }, why: "accountable" }], Date.now());
  needs.ids = ["t-0"];
  chat.priorities.set("p/t-4", 4);
  chat.priorities.set("p/t-0", 0);
  const { inboxView } = await import("./inboxView");
  expect([...inboxView().querySelectorAll("section[aria-label='Tasks that need you'] .inbox-prio")].map((p) => p.textContent)).toEqual(["P0", "P4"]);
});

it("says once that the filter hid everything, not that nothing needs you", async () => {
  needs.ids = ["t-3"];
  chat.priorities.set("p/t-3", 3);
  hands.hide = true;
  const { inboxView, FILTERED } = await import("./inboxView");
  expect(inboxView().querySelector(".inbox-empty")).toBeNull();
  [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === "P0")!.click();
  const el = inboxView();
  expect(el.querySelectorAll("section.inbox-section")).toHaveLength(0);
  expect([...el.querySelectorAll(".inbox-empty")].map((p) => p.textContent)).toEqual([FILTERED]);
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

it("lists a project that needs you for something with no row of its own, counted, and opens it", async () => {
  const { inboxView, inboxBadge } = await import("./inboxView");
  const section = () => inboxView().querySelector<HTMLElement>("section[aria-label='Projects that need you']");
  lights.set("p", { color: "amber", why: "imac is slow to answer" });
  const before = inboxBadge();
  expect(section()).toBeNull();
  lights.set("p", { color: "red", why: "1 agent is blocked" });
  expect(inboxBadge()).toBe(before + 1);
  const row = section()!.querySelector<HTMLButtonElement>("button")!;
  expect([row.querySelector(".inbox-project")!.textContent, row.querySelector(".inbox-text")!.textContent]).toEqual(["Yoke", "1 agent is blocked"]);
  // A priority filter, which these have none for, doesn't hide it.
  [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-filter-chip")].find((b) => b.textContent === "P1")!.click();
  expect(section()).not.toBeNull();
  row.click();
  expect(app.select).toHaveBeenCalledWith("p");
  expect(app.setMode).toHaveBeenLastCalledWith({ kind: "view" });
});

it("lists a joined project for its own tasks and questions too, which have no other row here", async () => {
  const { inboxView } = await import("./inboxView");
  const why = () => [...inboxView().querySelectorAll("section[aria-label='Projects that need you'] .inbox-text")].map((t) => t.textContent);
  wholeLights.set("p", { color: "red", why: "1 question waits on your answer" });
  expect(why()).toEqual([]);
  const app = (await import("../app")) as unknown as { state: { joined?: { room: string }[] } };
  app.state.joined = [{ room: "p" }];
  try {
    expect(why()).toEqual(["1 question waits on your answer"]);
  } finally {
    delete app.state.joined;
  }
});

it("a message from someone you invited waits under Requests to your agents, counted, for Approve or Deny", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const before = [inboxBadge(), inboxUnreadCount()];
  const sam = { project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "@app please delete the old logs", cook: "app" }, who: "Sam", admitted: true };
  const heldAt = Date.now() - 5 * 60_000;
  const wren = { project: { id: "p", name: "Yoke" }, held: { member: "m2", id: "c2", text: "hi", held_at: heldAt }, who: "Wren", admitted: false };
  room.held = [sam, wren];
  expect([inboxBadge(), inboxUnreadCount()]).toEqual([before[0] + 2, before[1] + 2]);
  const el = inboxView();
  const rows = [...el.querySelectorAll<HTMLElement>("section[aria-label='Requests to your agents'] .inbox-request")];
  expect(rows.map((r) => r.querySelector(".inbox-who")!.textContent)).toEqual(["Sam → @app", "Wren → the Concierge"]);
  expect(rows[0].textContent).toContain("@app please delete the old logs");
  // How long it has waited, beside its buttons; none for one an older Yoke held.
  expect(rows.map((r) => r.querySelector(".inbox-held-since")?.textContent ?? null)).toEqual([null, "held 5 min ago"]);
  // The clock tick redraws it from this.
  expect(rows[1].querySelector<HTMLElement>(".inbox-held-since")!.dataset.heldAt).toBe(String(heldAt));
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

it("a request with a picture shows it between its words, never its data, and keeps the keyboard's place on it", async () => {
  const { inboxView } = await import("./inboxView");
  const picture = "data:image/png;base64,iVBORw0KGgo=";
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: `The totals overlap\n\n![Totals.png](${picture})\n\nCan you fix it?` }, who: "Sam", admitted: true }];
  const words = () => inboxView().querySelector<HTMLElement>(".inbox-request-text")!;
  const drawn = words();
  expect([...drawn.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual([picture]);
  expect(drawn.textContent).toBe("The totals overlapTotals.pngCan you fix it?");
  const key = drawn.querySelector<HTMLElement>(".message-image")!.dataset.focusKey;
  expect(key).toBeTruthy();
  expect(words().querySelector<HTMLElement>(".message-image")!.dataset.focusKey).toBe(key);
});

it("an Owner's new agent waits under Requests to your agents as the agent to add, for Approve or Deny", async () => {
  const { inboxView } = await import("./inboxView");
  const mark = { project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "a1", text: "Add a Codex agent called eng2", hire: { name: "eng2", backend: "codex" } }, who: "Mark", admitted: true };
  room.held = [mark];
  const row = inboxView().querySelector<HTMLElement>("section[aria-label='Requests to your agents'] .inbox-request")!;
  expect(row.querySelector(".inbox-who")!.textContent).toBe("Mark → a new agent");
  expect(row.querySelector(".inbox-request-text")!.textContent).toBe("Add a Codex agent called eng2. It would run on your Mac and your agent login.");
  const press = (label: string) => [...row.querySelectorAll("button")].find((b) => b.textContent === label)!;
  expect(press("Approve").title).toBe("Start eng2 on your Mac and your agent login now, in Yoke");
  expect(press("Deny").title).toBe("Don't add it; Mark is told you declined it");
  press("Approve").click();
  expect(room.answerHeld.mock.calls).toEqual([[mark, true]]);
});

it("an approved agent says it is queued, starting, failed or added, and only one that needs the host is counted", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const before = [inboxBadge(), inboxUnreadCount()];
  const show = (more: { approved?: unknown; start?: unknown; no_room?: boolean; unchecked?: boolean }) => {
    const hire = { name: "eng2", backend: "codex", no_room: more.no_room, unchecked: more.unchecked, ...(more.start ? { start: more.start } : {}) };
    room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "a1", text: "Add a Codex agent called eng2", hire, approved: more.approved, held_at: Date.now() }, who: "Nadia", admitted: true }];
    const el = inboxView().querySelector<HTMLElement>("section[aria-label='Requests to your agents']")!;
    return {
      note: el.querySelector(".inbox-hire-note")?.textContent ?? null,
      buttons: [...el.querySelectorAll("button")].map((b) => b.textContent),
      count: el.querySelector(".inbox-count")?.textContent ?? null,
      counted: [inboxBadge() - before[0], inboxUnreadCount() - before[1]],
    };
  };
  expect(show({})).toEqual({ note: null, buttons: ["Approve", "Deny"], count: "1", counted: [1, 1] });
  expect(show({ approved: { state: "approved_by", name: "Omar" } })).toEqual({
    note: "Queued. New agents start one at a time, and this one starts by itself when it's its turn.", buttons: ["Deny"], count: null, counted: [0, 0],
  });
  expect(show({ approved: { state: "approved_by", name: "Omar" }, no_room: true })).toEqual({
    note: "Waiting for room. The Mac that runs this project's agents is full, and this one starts by itself when an agent stops or room frees.", buttons: ["Cancel"], count: null, counted: [0, 0],
  });
  expect(show({ no_room: true, unchecked: true }).note).toBe("Waiting. Yoke can't check for room on the Mac that runs this project's agents right now. This one starts by itself once there is room.");
  expect(show({ start: { state: "starting" } })).toEqual({ note: "Starting eng2…", buttons: [], count: null, counted: [0, 0] });
  expect(show({ start: { state: "failed", error: "This Mac has no room." } })).toEqual({ note: "Failed: This Mac has no room.", buttons: ["Retry", "Deny"], count: "1", counted: [1, 1] });
  room.held = [];
  room.added = [{ project: { id: "p", name: "Yoke" }, who: "Nadia", added: { member: "m1", id: "a1", name: "eng2", at: Date.now() } }];
  const done = inboxView().querySelector("section[aria-label='Requests to your agents']")!;
  expect([done.querySelector(".inbox-hire-added")!.textContent, done.querySelector(".inbox-count"), inboxBadge() - before[0]]).toEqual(["Added eng2.", null, 0]);
});

it("lists an agent that started unasked with Dismiss alone, and counts nothing", async () => {
  const { inboxView, inboxBadge } = await import("./inboxView");
  const before = inboxBadge();
  const added = { member: "m1", id: "a1", name: "eng2", at: Date.now() - 5 * 60_000, unasked: true };
  room.added = [{ project: { id: "p", name: "Yoke" }, who: "Nadia", added }];
  const row = () => inboxView().querySelector("section[aria-label='Requests to your agents'] .inbox-request")!;
  const press = (label: string) => [...row().querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  expect(row().querySelector(".inbox-who")!.textContent).toBe("Nadia → a new agent");
  expect(row().querySelector(".inbox-hire-added")!.textContent).toBe("Added eng2 5 min ago, without asking you. It runs on your Mac and your agent login. You can retire it in the agents panel.");
  expect(inboxBadge()).toBe(before);
  // Retire goes by name, and an agent by this name can be a later one.
  expect([...row().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Dismiss"]);
  room.dismissAdded.mockResolvedValueOnce("Couldn't reach it.");
  press("Dismiss");
  await vi.waitFor(() => expect(row().querySelector("[role=alert]")?.textContent).toBe("Couldn't reach it."));
  expect(room.dismissAdded).toHaveBeenCalledWith({ id: "p", name: "Yoke" }, added);
  room.added = [{ ...room.added[0], added: { ...added, left: true } }];
  expect(row().querySelector(".inbox-hire-added")!.textContent).toBe("Added eng2 5 min ago, without asking you. It has left since.");
  expect([...row().querySelectorAll("button")].map((b) => [b.textContent, b.title])).toEqual([["Dismiss", "Take this off your Inbox"]]);
  room.added = [];
});

it("counts and lists a held request beside what only you can do and the tasks that need you", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const unread = inboxUnreadCount();
  needs.ids = ["t-1"];
  hands.count = 2;
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "ship it" }, who: "Sam", admitted: true }];
  const order = [...inboxView().querySelectorAll("section")].map((s) => s.getAttribute("aria-label"));
  // No unread direct message, so that section isn't shown.
  expect(order).toEqual(["Requests to your agents", "Needs you", "Only you can do", "Tasks that need you"]);
  // The question waiting on an answer, two Hands items, one task and one held request.
  expect(inboxBadge()).toBe(5);
  // The held request is unread until answered; Hands items and tasks need acting on, not seeing.
  expect(inboxUnreadCount()).toBe(unread + 1);
});

it("counts and lists a message to this person's own agent in a project they joined, with Approve and Deny", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount } = await import("./inboxView");
  const before = [inboxBadge(), inboxUnreadCount()];
  const state = app.state as unknown as Record<string, unknown>;
  const mine = app.state.projects;
  state.projects = [...mine, { id: "r", name: "Garden", chief: "", kitchen: { host: "x" } }];
  const ask = { id: "a1", agent: "finch", text: "@finch check the page", name: "Kim", at: Date.now(), waiting: true };
  state.joined = [{ room: "s", agent_asks: [] }, { room: "r", agent_asks: [ask, { ...ask, id: "a2", waiting: false }] }];
  try {
    expect([inboxBadge(), inboxUnreadCount()]).toEqual([before[0] + 1, before[1] + 1]);
    const section = inboxView().querySelector("section[aria-label='Requests to your agents']")!;
    expect(section.querySelector(".inbox-count")!.textContent).toBe("1");
    expect([...section.querySelectorAll("li")].map((li) => [".inbox-project", ".inbox-who", ".inbox-request-text"].map((c) => li.querySelector(c)!.textContent))).toEqual([["Garden", "Kim → @finch", "@finch check the page"]]);
    expect([...section.querySelectorAll("li button")].map((b) => b.textContent)).toEqual(["Approve", "Deny"]);
    // No filter hides one, whichever project it names.
    const pickProject = (value: string) => {
      const pick = [...inboxView().querySelectorAll("select")].find((x) => [...x.options].some((o) => o.value === "p"))!;
      pick.value = value;
      pick.dispatchEvent(new Event("change"));
    };
    for (const project of ["p", "r"]) {
      pickProject(project);
      expect([...inboxView().querySelectorAll("select")].map((x) => x.value)).toContain(project);
      expect(inboxView().querySelector("section[aria-label='Requests to your agents'] .inbox-who")!.textContent).toBe("Kim → @finch");
    }
    pickProject("");
  } finally {
    state.projects = mine;
    state.joined = undefined;
  }
});

it("leaves Requests to your agents out when nobody you invited is waiting on your Approve", async () => {
  const { inboxView } = await import("./inboxView");
  expect(inboxView().querySelector("section[aria-label='Requests to your agents']")).toBeNull();
});

it("keeps approval news unread when GitHub has not confirmed its PR", async () => {
  const { addTaskNews } = await import("../taskNews");
  const { phoneInboxEntries } = await import("./inboxView");
  const { phoneInbox } = await import("../phoneInboxLogic");
  const detail = { bead: { id: "unchecked-news", title: "Release", description: "Release now?", status: "blocked", priority: 1, issue_type: "task", labels: [], dependencies: [] }, comments: [{ author: "fern", text: "Unblock: approve merging https://github.com/yoke-is/yoke/pull/52.", created_at: null }] };
  addTaskNews("p", [{ change: { id: "unchecked-news", title: "Release", to: "blocked" }, why: "accountable" }], Date.now());
  const usual = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (...args: unknown[]) => (args[0] === "bead_show" ? detail : args[0] === "pull_request" ? { state: null } : await usual()) as never);
  try {
    const inbox = phoneInbox(phoneInboxEntries);
    let item = inbox.items().find((i) => i.id === "task:p:unchecked-news")!;
    await inbox.act({ item: item.id, revision: item.revision, view: "phone", action: "open" });
    item = inbox.items().find((i) => i.id === item.id)!;
    expect(item.actions.some((a) => a.id === "approve")).toBe(false);
    expect(item.actions.some((a) => a.id === "seen"), "an unconfirmed PR must not let reading dismiss its approval request").toBe(false);
  } finally { app.call.mockImplementation(usual); }
});

it("keeps approval available after opening blocked task news without a needs-you label", async () => {
  const { addTaskNews } = await import("../taskNews");
  const { phoneInboxEntries } = await import("./inboxView");
  const { phoneInbox } = await import("../phoneInboxLogic");
  const detail = { bead: { id: "approve-news", title: "Release", description: "Release now?", status: "blocked", priority: 1, issue_type: "task", labels: [], dependencies: [] }, comments: [{ author: "fern", text: "Unblock: approve the release.", created_at: null }] };
  addTaskNews("p", [{ change: { id: "approve-news", title: "Release", to: "blocked" }, why: "accountable" }], Date.now());
  const usual = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (...args: unknown[]) => (args[0] === "bead_show" ? detail : await usual()) as never);
  const inbox = phoneInbox(phoneInboxEntries);
  let item = inbox.items().find((i) => i.id === "task:p:approve-news")!;
  const request = { item: item.id, revision: item.revision, view: "phone" };
  await inbox.act({ ...request, action: "open" });
  item = inbox.items().find((i) => i.id === item.id)!;
  const seen = item.actions.find((a) => a.id === "seen");
  if (seen) await inbox.act({ ...request, revision: item.revision, action: seen.id });
  item = inbox.items().find((i) => i.id === item.id)!;
  expect(item.actions.some((a) => a.id === "approve"), "reading task news must preserve its approval").toBe(true);
  await inbox.act({ ...request, revision: item.revision, action: "approve" });
  expect(card.approveTaskDetail).toHaveBeenCalledWith(app.state.projects[0], detail);
  app.call.mockImplementation(usual);
});

it("publishes the Mac's Inbox sources to the phone without changing the Mac's selection", async () => {
  const { inboxView, phoneInboxEntries } = await import("./inboxView");
  const { addTaskNews } = await import("../taskNews");
  const { dmLists } = await import("../dm");
  const { prompts } = await import("../agentPrompts");
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "sent|s1", n: 0 } } }));
  chat.threads = new Map([["p", [...events, { type: "sent", id: "mention", at: 40, to: "p", label: "AD", text: "@DROdio, the full message.", author: { role: "guest", id: "sam", name: "Sam" } }]]]);
  needs.ids = ["hands-task", "labelled"];
  hands.tasks = ["hands-task"];
  hands.items = [{ id: "h1", project: "p", source: "task/p/hands-task", need: { title: "Do this step", steps: ["The complete step"] }, done: false, active: true }];
  addTaskNews("p", [{ change: { id: "blocked", title: "A blocked task", to: "blocked" }, why: "accountable" }], Date.now());
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "sam", id: "request", text: "Please ask the agent", cook: "fern" }, who: "Sam", admitted: true }];
  lights.set("p", { color: "red", why: "A project needs attention" });
  dmLists.set("p", { me: "me", conversations: [{ with: "sam", unread: 1, last: { id: "dm1", from: "sam", to: "me", text: "A private question", at: 60, when: 60, delivered: true } }] });
  prompts.open.set("p", [{ id: "prompt1", project: "p", agent: "fern", question: "Allow this?", options: ["Yes", "No"] }]);
  try {
    await vi.waitFor(() => expect(inboxView().querySelector(".inbox-note")).toBeNull());
    const items = phoneInboxEntries();
    expect(items.map((i) => i.id)).toEqual([
      "request:p:sam:request", "card:p:q1", "hands:h1", "prompt:p:prompt1", "task:p:labelled", "task:p:blocked",
      "project:p", "dm:p:sam", "chat:p:mention", "chat:p:s1",
    ]);
    expect(items.find((i) => i.id === "task:p:hands-task")).toBeUndefined();
    expect(items.find((i) => i.id === "chat:p:mention")!.body).toBe("@DROdio, the full message.");
    const mac = sections(inboxView());
    for (const section of ["Needs you", "Tasks that need you", "Projects that need you", "Direct messages", "Mentions", "New in your threads"]) {
      expect(items.filter((i) => i.section === section)).toHaveLength(mac[section].length);
    }
    await items[0].actions.find((a) => a.id === "approve")!.run("");
    expect(room.answerHeld).toHaveBeenCalledExactlyOnceWith(room.held[0], true);
    expect(app.select).not.toHaveBeenCalled();
    expect(app.setMode).not.toHaveBeenCalled();
    const seen = items.find((i) => i.id === "chat:p:mention")!.actions.find((a) => a.id === "seen");
    expect(seen, "reading a phone mention publishes the Mac read handler").toBeDefined();
    chat.threads.set("p", [...chat.threads.get("p")!, { type: "sent", id: "later", at: 80, to: "p", label: "AD", text: "@DROdio, a later message", author: { role: "guest", id: "sam", name: "Sam" } }]);
    await seen!.run("");
    expect(phoneInboxEntries().some((i) => i.id === "chat:p:mention")).toBe(false);
    expect(phoneInboxEntries().some((i) => i.id === "chat:p:s1"), "opening one phone item must preserve an older unread reply").toBe(true);
    expect(phoneInboxEntries().find((i) => i.id === "card:p:q1")?.actions.some((a) => a.id === "seen"), "reading a question does not clear its unread state").toBe(false);
    expect(phoneInboxEntries().some((i) => i.id === "chat:p:later")).toBe(true);
    const task = phoneInboxEntries().find((i) => i.id === "task:p:blocked")!;
    app.call.mockResolvedValueOnce({ bead: { id: "blocked", title: "A blocked task", description: "Full task", status: "blocked", priority: 1, issue_type: "task", labels: [], dependencies: [] }, comments: [] } as never);
    await task.actions.find((a) => a.id === "read")!.run("");
    const taskSeen = phoneInboxEntries().find((i) => i.id === "task:p:blocked")!.actions.find((a) => a.id === "seen");
    expect(taskSeen, "a loaded task update has read bookkeeping").toBeDefined();
    await taskSeen!.run("");
    expect(phoneInboxEntries().some((i) => i.id === "task:p:blocked")).toBe(false);
    addTaskNews("p", [{ change: { id: "blocked", title: "A later update", to: "blocked" }, why: "accountable" }], Date.now() + 1);
    await taskSeen!.run("");
    expect(phoneInboxEntries().some((i) => i.id === "task:p:blocked")).toBe(true);
  } finally { dmLists.clear(); prompts.open.clear(); }
});

it("searching shows only the items holding every word typed, and Show all brings back the rest", async () => {
  const { inboxView } = await import("./inboxView");
  needs.ids = ["t-1"];
  room.held = [{ project: { id: "p", name: "Yoke" }, held: { member: "m1", id: "c1", text: "ship it" }, who: "Sam", admitted: true }];
  const field = inboxView().querySelector<HTMLInputElement>("input.inbox-search")!;
  field.value = "DEPLOY yoke";
  field.dispatchEvent(new Event("input"));
  expect(app.render).toHaveBeenCalled();
  const el = inboxView();
  // The same field comes back on each redraw, so typing never loses its caret to polling.
  expect(el.querySelector("input.inbox-search")).toBe(field);
  const visible = [...el.querySelectorAll<HTMLElement>("section")].filter((s) => !s.hidden).map((s) => s.getAttribute("aria-label"));
  expect(visible).toEqual(["Needs you"]);
  expect(el.querySelector(".inbox-search-note")!.textContent).toBe("1 of 3 items match “DEPLOY yoke”. Show all");
  // A section the search empties is hidden, and the Inbox never says nothing waits on you.
  expect(el.querySelector<HTMLElement>("section[aria-label='Tasks that need you']")!.hidden).toBe(true);
  expect(el.querySelector(".inbox-empty")).toBeNull();
  // Mark all read would clear what the search hides.
  const markRead = () => [...inboxView().querySelectorAll<HTMLButtonElement>(".inbox-head button")].find((b) => b.textContent === "Mark all read")!;
  expect(markRead().disabled).toBe(true);
  expect(markRead().title).toBe("Show all to mark everything read");
  [...el.querySelectorAll<HTMLButtonElement>(".inbox-search-note button")].find((b) => b.textContent === "Show all")!.click();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "inbox" });
  expect(field.value).toBe("");
  const all = inboxView();
  expect(all.querySelector(".inbox-search-note")).toBeNull();
  expect([...all.querySelectorAll<HTMLElement>("section")].every((s) => !s.hidden)).toBe(true);
  expect(sections(all)["Tasks that need you"]).toHaveLength(1);
  expect(markRead().title).toBe("");
});

it("says when nothing matches, and Escape in the field clears the search", async () => {
  const { inboxView, searchInbox } = await import("./inboxView");
  searchInbox("zebra");
  const el = inboxView();
  expect(el.querySelector(".inbox-search-note")!.textContent).toContain("Nothing in the Inbox matches “zebra”.");
  expect(el.textContent).not.toContain("Nothing needs you right now.");
  expect([...el.querySelectorAll<HTMLElement>("section")].every((s) => s.hidden)).toBe(true);
  const field = el.querySelector<HTMLInputElement>("input.inbox-search")!;
  expect(field.value).toBe("zebra");
  const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  field.dispatchEvent(esc);
  expect(esc.defaultPrevented).toBe(true);
  expect(field.value).toBe("");
  expect(inboxView().querySelector(".inbox-search-note")).toBeNull();
  // An empty field leaves Escape to close the Inbox.
  const again = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  field.dispatchEvent(again);
  expect(again.defaultPrevented).toBe(false);
});

it("a search in an Inbox with nothing in it says nothing matches, not that nothing needs you", async () => {
  chat.threads = new Map([["p", events.slice(0, 2)]]);
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: eventKey(events[1]), n: 1 } } }));
  const { inboxView, searchInbox } = await import("./inboxView");
  hands.hide = true;
  // Once the host's name is read, an empty Inbox would say nothing needs you.
  await vi.waitFor(() => expect(inboxView().querySelector(".inbox-note")).toBeNull());
  try {
    searchInbox("zebra");
    const el = inboxView();
    expect([el.querySelector(".inbox-search-note")?.textContent, el.querySelector(".inbox-empty")]).toEqual(["Nothing in the Inbox matches “zebra”. Show all", null]);
  } finally {
    searchInbox("");
  }
});

it("forgets a search once the Inbox is left, so coming back shows every item", async () => {
  const { inboxView, noteInboxSeen, searchInbox } = await import("./inboxView");
  searchInbox("zebra");
  expect(inboxView().querySelector(".inbox-search-note")).not.toBeNull();
  noteInboxSeen();
  expect(inboxView().querySelector(".inbox-search-note")).not.toBeNull();
  app.state.mode = { kind: "view" };
  noteInboxSeen();
  app.state.mode = { kind: "inbox" };
  const el = inboxView();
  expect(el.querySelector(".inbox-search-note")).toBeNull();
  expect(el.querySelector<HTMLInputElement>("input.inbox-search")!.value).toBe("");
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

it("keeps Mac-only questions out of the paired Inbox", async () => {
  const { currentInbox, phoneInboxEntries } = await import("./inboxView");
  const { phoneInbox } = await import("../phoneInboxLogic");
  chat.threads.set("p", [
    ...events,
    { type: "sent", id: "mac-only-source", at: 10, text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nMAC_ONLY_SOURCE', to: "p", label: "AD" },
    { type: "reply", id: "mac-only-source", at: 20, file: "f", seq: 1, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nMAC_ONLY_QUESTION` },
    { type: "posted", id: "ordinary-question", at: 30, file: "q.md", text: `${NEEDS_ANSWER_MARKER}\nORDINARY_QUESTION` },
  ]);
  expect(currentInbox().answer.some((i) => i.text.includes("MAC_ONLY_QUESTION"))).toBe(true);
  const wire = JSON.stringify(phoneInbox(phoneInboxEntries).items());
  expect(wire).toContain("ORDINARY_QUESTION");
  for (const value of ["MAC_ONLY_SOURCE", "MAC_ONLY_QUESTION", "mac-only-source"]) expect(wire).not.toContain(value);
});

it("lists each person a Yoke team member blocked, read or emptied, to open and unblock, and counts none as waiting", async () => {
  const s = await import("../supportDm");
  const { supportDmPanel } = await import("./supportDmPanel");
  const { inboxView, inboxBadge, openInboxFor } = await import("./inboxView");
  const wrote = (id: number, conversation: number, name: string, blocked: boolean) => ({ id: conversation, as: "member", with: { name }, blocked, messages: [{ id, from: "them", body: `Hi from ${name}`, created_at: "2026-12-21T10:00:00.000Z" }] });
  const page = { ok: true, member: "cs_00000000000000aa", last: 2, next: null, conversations: [wrote(1, 4, "Bob", true), wrote(2, 5, "Cy", false), { id: 6, as: "member", with: { name: "Eve" }, blocked: true, messages: [] }] };
  s.setSupportAccount(() => "user_ada");
  try {
    app.call.mockResolvedValueOnce(page as never);
    expect(await s.refreshSupport()).toBeNull();
    for (const id of [4, 5]) s.markSupportRead(id);
    const before = inboxBadge();
    const rows = () => [...inboxView().querySelectorAll<HTMLButtonElement>("section[aria-label='People you blocked'] .inbox-item")];
    const names = () => rows().map((b) => b.querySelector(".inbox-who")!.textContent);
    expect(rows().map((b) => b.textContent)).toEqual(["BobHi from Bob", "EveNo messages kept"]);
    expect(inboxView().querySelector("section[aria-label='People you blocked'] .inbox-count")).toBeNull();
    // They belong to no project, so one project's Inbox leaves them out.
    openInboxFor("p");
    expect(names()).toEqual([]);
    (await import("./inboxView")).clearInboxFilter();

    for (const [name, conversation, left] of [["Eve", 6, ["Bob"]], ["Bob", 4, []]] as const) {
      rows().find((b) => b.textContent!.startsWith(name))!.click();
      const unblock = supportDmPanel()!.querySelector<HTMLButtonElement>(".support-dm-block")!;
      expect(unblock.textContent).toBe("Unblock");
      app.call.mockResolvedValueOnce({ ok: true, blocked: false } as never);
      unblock.click();
      expect(app.call).toHaveBeenLastCalledWith("support_dm_block", { expectedUser: "user_ada", conversation, on: false });
      await vi.waitFor(() => expect(names()).toEqual(left));
    }
    expect(inboxBadge()).toBe(before);
  } finally {
    s.closeSupport();
    s.setSupportAccount(() => null);
    s.supportOpen();
  }
});

it("stops listing the people someone blocked once they are off the Yoke team", async () => {
  const s = await import("../supportDm");
  const { inboxView } = await import("./inboxView");
  const list = () => inboxView().querySelector("section[aria-label='People you blocked']");
  const bob = { id: 14, as: "member", with: { name: "Bob" }, blocked: true, messages: [{ id: 11, from: "them", body: "Hi from Bob", created_at: "2026-12-21T10:00:00.000Z" }] };
  s.setSupportAccount(() => "user_cy");
  try {
    app.call.mockResolvedValueOnce({ ok: true, member: "cs_00000000000000aa", last: 11, next: null, conversations: [bob] } as never);
    expect(await s.refreshSupport()).toBeNull();
    expect(list()!.textContent).toContain("Hi from Bob");
    // The same account, no longer a member: the read brings no conversations to replace the old ones.
    app.call.mockResolvedValueOnce({ ok: true, member: null, last: 11, next: null, conversations: [] } as never);
    expect(await s.refreshSupport()).toBeNull();
    expect(list()).toBeNull();
  } finally {
    s.closeSupport();
    s.setSupportAccount(() => null);
    s.supportOpen();
  }
});

it("marks a row about the host's iMessage as only theirs, and no other", async () => {
  const { inboxView } = await import("./inboxView");
  chat.threads.set("p", [
    ...events,
    { type: "sent", id: "i1", at: 10, text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook it', to: "p", label: "AD" },
    { type: "reply", id: "i1", at: 20, file: "f", seq: 1, is_final: true, text: `${NEEDS_ANSWER_MARKER}\nTuesday?` },
  ]);
  const only = inboxView().querySelectorAll("li[data-host-only]");
  expect([...only].map((li) => li.querySelector(".inbox-text")!.textContent)).toEqual(["Tuesday?"]);
});

it("lists support tickets with news, opens one's page in the browser and lets it go only once it opened", async () => {
  const { inboxView, inboxBadge, inboxUnreadCount, phoneInboxEntries } = await import("./inboxView");
  const s = await import("../supportTickets");
  const at = new Date().toISOString();
  s.setTicketAccount(() => "user_ada");
  const calls = app.call as unknown as ReturnType<typeof vi.fn>;
  const before = [inboxBadge(), inboxUnreadCount()];
  let browser = false;
  calls.mockImplementation(async (cmd: string) => {
    if (cmd === "open_url" && !browser) throw { kind: "failed", message: "no browser" };
    return cmd === "support_ticket_updates" ? { member: true, more: true, tickets: [
      { number: 143, kind: "new", subject: "Board is empty", message: 9, body: "It worked yesterday.", created_at: at, url: "https://yoke.is/admin#t143" },
      { number: 131, kind: "reply", subject: "Invite", message: 4, body: "Make a new one.", created_at: at, url: "https://yoke.is/support/t/#x" },
    ] } : "DROdio";
  });
  try {
    await s.refreshTickets();
    expect(sections(inboxView())["Support tickets"]).toEqual([
      expect.stringMatching(/^#143 · NewBoard is empty: It worked yesterday\./),
      expect.stringMatching(/^#131 · AnswerInvite: Make a new one\./),
    ]);
    expect([inboxBadge(), inboxUnreadCount()]).toEqual(before.map((n) => n + 2));
    // The paired phone is told only that there is something to read on the Mac.
    const phone = phoneInboxEntries().filter((e) => e.section === "Support tickets");
    expect(phone).toMatchObject([{ id: "notice:tickets", title: "Read on your Mac", actions: [] }]);
    for (const word of ["143", "Board is empty", "yesterday", "yoke.is"]) expect(JSON.stringify(phone)).not.toContain(word);
    const state = app.state as unknown as Record<string, unknown>;
    const mine = app.state.projects;
    state.projects = [...mine, { id: "r", name: "Garden", chief: "", kitchen: { host: "x" } }];
    state.joined = [{ room: "r", agent_asks: [{ id: "a1", agent: "finch", text: "Check the page", name: "Kim", at: Date.now(), waiting: true }] }];
    try {
      expect([inboxBadge(), inboxUnreadCount()]).toEqual(before.map((n) => n + 3));
      expect(inboxView().querySelector("section[aria-label='Requests to your agents'] .inbox-count")?.textContent).toBe("1");
      expect(inboxView().querySelectorAll("section[aria-label='Support tickets'] .inbox-item")).toHaveLength(2);
    } finally {
      state.projects = mine;
      state.joined = undefined;
    }
    const view = inboxView();
    expect([...view.querySelectorAll(".inbox-sum-part")].map((p) => p.textContent)).toContain("Support tickets 2");
    expect(view.querySelector(".inbox-sum")?.firstElementChild?.textContent).toBe(`${before[0] + 2} waiting:`);
    const press = async () => {
      inboxView().querySelector<HTMLButtonElement>("section[aria-label='Support tickets'] .inbox-item")!.click();
      await new Promise((r) => setTimeout(r, 0));
    };
    await press();
    expect(app.showNotice).toHaveBeenCalledWith("Couldn't open ticket #143 in your browser. Try again.");
    expect(s.unreadTickets()).toHaveLength(2);
    browser = true;
    await press();
    expect(calls).toHaveBeenLastCalledWith("open_url", { url: "https://yoke.is/admin#t143" });
    expect(s.unreadTickets().map((t) => t.number)).toEqual([131]);
    [...inboxView().querySelectorAll("button")].find((b) => b.textContent === "Mark all read")!.click();
    // The site has more than it listed: the section stays to say where they are.
    expect(sections(inboxView())["Support tickets"]).toEqual([]);
    expect(inboxView().querySelector("section[aria-label='Support tickets']")!.textContent).toBe("Support ticketsOlder tickets aren't listed here. See them all on yoke.is");
    inboxView().querySelector<HTMLButtonElement>(".ticket-more button")!.click();
    expect(calls).toHaveBeenLastCalledWith("open_url", { url: "https://yoke.is/admin" });
    expect([inboxBadge(), inboxUnreadCount()]).toEqual(before);
  } finally {
    s.setTicketAccount(() => null);
    calls.mockImplementation(async () => "DROdio");
  }
});

/** This Mac also joined Lena's project, as Ana. */
async function joinLenas(events: ChatEvent[], more: object = {}) {
  const { onTestFinished } = await import("vitest");
  const state = app.state as typeof app.state & { joined?: object[] };
  state.projects = [...state.projects, { id: "r", name: "Rocket", chief: "AD", kitchen: { host: "the owner's Mac" } }];
  state.joined = [{ room: "r", member: "m-ana", name: "Ana", access: "collaborator", admitted: true, ...more }];
  chat.threads.set("r", events);
  handles.own = ["ana"];
  handles.self = ["ana"];
  onTestFinished(() => { delete state.joined; });
  return state;
}
const lena = { name: "Lena", role: "host" as const };
const me = { id: "m-ana", name: "Ana", role: "guest" as const };
const now = Date.now();
const rocket: ChatEvent[] = [
  { type: "sent", id: "a1", at: now - 9_000, text: "Is the page live?", to: "r", label: "AD", author: me },
  { type: "reply", id: "a1", at: now - 8_000, file: "f", seq: 1, is_final: true, text: "It is live." },
  { type: "sent", id: "l1", at: now - 7_000, text: "@Ana can you check it?", to: "r", label: "AD", author: lena },
];
const readFrom = (cursors: object) => localStorage.setItem("yoke.inbox.read", JSON.stringify(cursors));

it("lists a mention and a reply from a joined project, counted, and one press opens each there", async () => {
  await joinLenas(rocket);
  readFrom({ host: { p: { k: eventKey(events[2]), n: 2 } }, "guest:m-ana": { r: { k: "sent|a1", n: 0 } } });
  const { inboxView, inboxBadge, inboxUnreadCount, mentionCounts } = await import("./inboxView");
  const el = inboxView();
  const row = (title: string) => el.querySelector<HTMLButtonElement>(`section[aria-label='${title}'] .inbox-item`)!;
  expect(sections(el)).toMatchObject({ Mentions: [expect.stringMatching(/RocketLenacan you check it\?/)], "New in your threads": [expect.stringMatching(/RocketADIt is live\./)] });
  // With the question waiting in this Mac's own project.
  expect([inboxBadge(), inboxUnreadCount(), mentionCounts().get("r")]).toEqual([3, 2, 1]);
  row("Mentions").click();
  expect([app.select.mock.lastCall, showInChat.mock.lastCall]).toEqual([["r"], ["r", "l1"]]);
  row("New in your threads").click();
  expect(showInChat.mock.lastCall).toEqual(["r", "a1"]);
  // The project picker offers it, and picking it leaves its items alone.
  const picker = el.querySelector<HTMLSelectElement>(".inbox-filter-project")!;
  picker.value = "r";
  picker.dispatchEvent(new Event("change"));
  expect(Object.keys(sections(inboxView())).filter((s) => s !== "Only you can do")).toEqual(["Mentions", "New in your threads"]);
});

it("lists a joined project's mention and reply on the paired phone, and reading one there clears it on both", async () => {
  await joinLenas(rocket);
  readFrom({ "guest:m-ana": { r: { k: "sent|a1", n: 0 } } });
  const { inboxView, phoneInboxEntries } = await import("./inboxView");
  const { phoneInbox } = await import("../phoneInboxLogic");
  const phone = phoneInbox(phoneInboxEntries);
  const rows = () => phone.items().filter((i) => i.project === "Rocket" && (i.section === "Mentions" || i.section === "New in your threads"));
  expect(rows().map((i) => [i.section, i.title])).toEqual([["Mentions", expect.stringContaining("Lena: @Ana can you check it?")], ["New in your threads", expect.stringContaining("It is live.")]]);
  const act = (action: string) => { const i = phone.items().find((x) => x.id === "chat:r:l1")!; return phone.act({ item: i.id, revision: i.revision, action, view: "v" }); };
  await act("open");
  await act("seen");
  await act("close");
  expect(rows().map((i) => i.section)).toEqual(["New in your threads"]);
  expect(sections(inboxView()).Mentions ?? []).toEqual([]);
});

it("a joined project's items clear once its chat is read, or with Mark all read, which keeps this person's place there", async () => {
  const state = await joinLenas(rocket);
  readFrom({ "guest:m-ana": { r: { k: "sent|a1", n: 0 } } });
  const { inboxView, noteInboxSeen } = await import("./inboxView");
  const listed = () => Object.values(sections(inboxView())).flat().filter((t) => String(t).includes("Rocket")).length;
  expect(listed()).toBe(2);
  [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(listed()).toBe(0);
  expect(JSON.parse(localStorage.getItem("yoke.inbox.read")!)["guest:m-ana"].r).toEqual({ k: "sent|l1", n: 2, before: ["reply|a1|f", "sent|a1"] });

  // Read in the chat instead.
  readFrom({ "guest:m-ana": { r: { k: "sent|a1", n: 0 } } });
  (await import("../mentionMarksLogic")).markOpened(localStorage, "r", "l1");
  expect(listed()).toBe(2);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  app.state.mode = { kind: "view" };
  state.selected = "r";
  noteInboxSeen();
  app.state.mode = { kind: "inbox" };
  state.selected = "p";
  expect(listed()).toBe(0);
});

it("two joined projects each list their own items and keep their own place, and leaving one keeps the other's", async () => {
  const state = await joinLenas(rocket);
  // One person has the same member id in every room, so both places are kept under it.
  state.projects = [...state.projects, { id: "s", name: "Saturn", chief: "AD", kitchen: { host: "the owner's Mac" } }];
  state.joined = [...state.joined!, { room: "s", member: "m-ana", name: "Ana", access: "collaborator", admitted: true }];
  chat.threads.set("s", [
    { type: "sent", id: "a2", at: now - 6_000, text: "Is the form live?", to: "s", label: "AD", author: me },
    { type: "reply", id: "a2", at: now - 5_000, file: "g", seq: 1, is_final: true, text: "The form is live." },
  ]);
  const unread = { "guest:m-ana": { r: { k: "sent|a1", n: 0 }, s: { k: "sent|a2", n: 0 } } };
  readFrom(unread);
  const { inboxView } = await import("./inboxView");
  const listed = () => ["Rocket", "Saturn"].map((name) => Object.values(sections(inboxView())).flat().filter((t) => String(t).includes(name)).length);
  expect(listed()).toEqual([2, 1]);
  [...inboxView().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!.click();
  expect(listed()).toEqual([0, 0]);
  expect(JSON.parse(localStorage.getItem("yoke.inbox.read")!)["guest:m-ana"]).toMatchObject({ r: { k: "sent|l1" }, s: { k: "reply|a2|g" } });

  // They leave Rocket.
  readFrom(unread);
  state.projects = state.projects.filter((p) => p.id !== "r");
  state.joined = state.joined.slice(1);
  expect(listed()).toEqual([0, 1]);
});

it("lists nothing from a joined project this person is shut out of, or a message its channel's closing took away", async () => {
  const state = await joinLenas(rocket);
  readFrom({ "guest:m-ana": { r: { k: "sent|a1", n: 0 } } });
  const { inboxView, mentionCounts } = await import("./inboxView");
  const listed = () => Object.values(sections(inboxView())).flat().filter((t) => String(t).includes("Rocket")).length;
  expect(listed()).toBe(2);
  // The backend leaves out what was said in a channel they can't read any more.
  chat.threads.set("r", rocket.slice(0, 2));
  expect(listed()).toBe(1);
  chat.threads.set("r", rocket);
  state.joined = [{ ...state.joined![0], removed: true }];
  expect([listed(), mentionCounts().get("r")]).toEqual([0, undefined]);
});

it("says how long a task labelled needs-you has been blocked, on its row", async () => {
  const { noteBlockStarts } = await import("../blockedFor");
  needs.ids = ["t-1"];
  const row = async () => {
    const section = (await import("./inboxView")).inboxView().querySelector("[aria-label='Tasks that need you']");
    return section?.querySelector(".inbox-ago")?.textContent;
  };
  noteBlockStarts("p", { version: "v", blocked_since: { "t-1": Date.now() - 17.5 * 3_600_000 } });
  expect(await row()).toBe("Blocked for 17 h");
  noteBlockStarts("p", { version: "v", blocked_since: { "t-1": null } });
  expect(await row()).toBe("Blocked, start time not known");
  noteBlockStarts("p", null);
  needs.ids = [];
});

it("represents unread Yoke team messages on the phone without copying the conversation", async () => {
  const { inboxView, inboxBadge, phoneInboxEntries } = await import("./inboxView");
  const { phoneInbox } = await import("../phoneInboxLogic");
  chat.threads = new Map([["p", []]]);
  support.unread = [{ conversation: 876543210987654, who: "PRIVATE_TEAM_SENDER", text: "PRIVATE_TEAM_MESSAGE", at: 100, unread: 43 }];
  inboxView();
  await vi.waitFor(() => expect(inboxBadge()).toBe(1));
  const phone = phoneInbox(phoneInboxEntries);
  const items = phone.items();
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ id: "notice:support", section: "Yoke team messages", title: "Read on your Mac", body: "Open Yoke on your Mac to read and reply to these messages." });
  expect(items[0].actions.map((a) => a.id)).toEqual(["open", "close", "keep"]);
  const wire = JSON.stringify(items);
  for (const privateValue of ["876543210987654", "PRIVATE_TEAM_SENDER", "PRIVATE_TEAM_MESSAGE", '"unread":']) expect(wire).not.toContain(privateValue);
  support.unread[0] = { ...support.unread[0], text: "ANOTHER_PRIVATE_TEAM_MESSAGE", unread: 1 };
  expect(phone.items()).toEqual(items);
  await phone.act({ item: items[0].id, revision: items[0].revision, action: "open", view: "phone-support" });
  expect(support.markRead).not.toHaveBeenCalled();
  support.unread = [];
  expect(phone.items()).toEqual([]);
});

it.each(["approve", "deny"])("publishes joined-project agent requests on the phone and handles %s", async (action) => {
  const { phoneInboxEntries } = await import("./inboxView");
  const state = app.state as unknown as Record<string, unknown>;
  const mine = app.state.projects;
  const ask = { id: "a1", agent: "finch", text: "@finch check the page", name: "Kim", at: 100, waiting: true };
  state.projects = [...mine, { id: "r", name: "Garden", chief: "", kitchen: { host: "x" } }];
  state.joined = [{ room: "r", agent_asks: [ask, { ...ask, id: "a2", waiting: false }] }];
  try {
    const entries = phoneInboxEntries().filter((e) => e.project === "Garden" && e.section === "Requests to your agents");
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry.title).toContain("Kim");
    expect(entry.title).toContain("finch");
    expect(entry.body).toContain(ask.text);
    expect(entry).toMatchObject({ ask: ask.text, at: 100 });
    expect(entry.actions.map((a) => a.quick)).toEqual([true, true]);
    state.joined = [{ room: "r", agent_asks: [{ ...ask, text: "Check the page <!-- and publish it -->\nthen stop" }] }];
    expect(phoneInboxEntries().find((e) => e.id === entry.id)!.actions.map((a) => a.quick)).toEqual([undefined, undefined]);
    state.joined = [{ room: "r", agent_asks: [{ ...ask, text: "Check the page <!-- and publish it -->" }] }];
    expect(phoneInboxEntries().find((e) => e.id === entry.id)!.ask, "a row that can be approved hides no words").toBe("Check the page <!-- and publish it -->");
    state.joined = [{ room: "r", agent_asks: [ask, { ...ask, id: "a2", waiting: false }] }];
    app.call.mockRejectedValueOnce({ message: "Everything is stopped. Resume, then try again." });
    await expect(entry.actions.find((a) => a.id === action)!.run("")).rejects.toThrow("Everything is stopped");
    await entry.actions.find((a) => a.id === action)!.run("");
    expect(app.call).toHaveBeenCalledWith("guest_answer_agent_ask", { id: "r", ask: "a1", yes: action === "approve" });
    state.joined = [{ room: "r", agent_asks: [{ ...ask, waiting: false }] }];
    expect(phoneInboxEntries().some((e) => e.id === entry.id)).toBe(false);
    app.call.mockClear();
    await expect(entry.actions[0].run("")).rejects.toThrow("no longer waiting");
    expect(app.call).not.toHaveBeenCalledWith("guest_answer_agent_ask", expect.anything());
  } finally { state.projects = mine; state.joined = undefined; }
});

it("a Needs you row hides markers and shows its picture under its words", async () => {
  const resolved = "<!-- yoke:resolved msg-01MA7K4A30SQ542A3WYBX82W3A -->";
  const ask = (id: string, at: number, text: string) => ({ type: "posted", id, at, file: id, text: `${NEEDS_ANSWER_MARKER}\n${resolved}\n${text}` }) as ChatEvent;
  chat.threads = new Map([["p", [ask("a", 3, "@DROdio\n![Main chat](data:image/png;base64,iVBORw0KGgo=)\nWhich one?"), ask("b", 2, "![Main chat](data:image/png;base64,iVBORw0KGgo=)"), ask("c", 1, "")]]]);
  const { inboxView } = await import("./inboxView");
  const rows = [...inboxView().querySelectorAll("section[aria-label='Needs you'] .inbox-items > li")];
  expect(rows.map((r) => r.querySelector(".inbox-text")!.textContent)).toEqual(["Which one?", "Picture: Main chat", "Needs an answer from you."]);
  expect(rows.map((r) => r.querySelector("img")?.getAttribute("src"))).toEqual(["data:image/png;base64,iVBORw0KGgo=", "data:image/png;base64,iVBORw0KGgo=", undefined]);
  // The picture is a button of its own, which a button can't hold.
  expect(rows[0].querySelector(".inbox-item .message-image")).toBeNull();
});
