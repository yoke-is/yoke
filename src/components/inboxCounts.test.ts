// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";
import { NEEDS_ANSWER_MARKER, type ChatEvent } from "../thread";

const project = (id: string, name: string) => ({ id, name, subtitle: "", folder: `/${id}`, chief: "AD", kitchen: { host: "local", name: id } });
const app = vi.hoisted(() => ({
  state: { role: "host", loaded: true, loadError: null as unknown, projects: [] as unknown[], mode: { kind: "inbox" }, view: "chat", selected: null as string | null },
  call: vi.fn(),
  render: vi.fn(),
  select: vi.fn(),
  setMode: vi.fn(),
  setView: vi.fn(),
  inboxShown: () => app.state.mode.kind === "inbox",
}));
vi.mock("../app", () => app);
vi.mock("../board", () => ({ landOn: vi.fn(), openBead: vi.fn() }));
const world = vi.hoisted(() => ({
  beads: [] as unknown[], threads: new Map<string, unknown[]>(), hands: [] as unknown[], prompts: [] as string[],
  held: [] as unknown[], red: false,
}));
vi.mock("../chat", () => ({
  chat: { threads: new Map(), viewer: { name: "", role: "host" }, beadIds: new Map(), beadMarks: new Map(), beadColumns: new Map(), beadNeedsYou: new Map(), beadPriority: new Map(), beadSizes: new Map() },
  savedThread: (p: string) => world.threads.get(p),
  writableAgents: () => new Set<string>(),
  notedBeads: (p: string) => (p === "p" ? world.beads : []),
  beadTitle: (_p: string, id: string) => (world.beads as Bead[]).find((b) => b.id === id)?.title,
  beadPriority: (_p: string, id: string) => (world.beads as Bead[]).find((b) => b.id === id)?.priority,
}));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => (p === "p" ? (world.beads as Bead[]).filter((b) => b.labels.includes("needs-you")).map((b) => b.id) : []) }));
vi.mock("./chatView", () => ({ chatTurns: vi.fn(() => []), showInChat: vi.fn(), showAnswerInChat: vi.fn(), ownHandles: () => [], selfHandles: () => [] }));
vi.mock("./inboxCard", () => ({ openInboxCard: vi.fn() }));
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: () => false }));
vi.mock("../statusLights", () => ({ lightOf: () => null, lightBesidesInbox: (p: { id: string }) => (world.red && p.id === "q" ? { color: "red", why: "Can't reach imac" } : null) }));
vi.mock("../room", () => ({ heldRequests: () => world.held, answerHeld: vi.fn(), addedHires: () => [], roomMembers: () => [] }));
vi.mock("../agentPrompts", () => ({ realPrompts: (p: string) => (p === "p" ? world.prompts : []), listsPrompts: (p: string) => p === "p" && world.prompts.length > 0 }));
vi.mock("./promptCard", () => ({ promptCards: () => world.prompts.map((t) => { const d = document.createElement("div"); d.className = "prompt"; d.textContent = t; return d; }) }));

const bead = (id: string, title: string): Bead => ({ id, title, description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: ["needs-you"], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
const hand = (id: string, source: string, done = false) => ({ id, project: "p", source, need: { title: `Do ${id}`, steps: ["Open it."] }, done, active: true });
const UNBLOCK = "Unblock:\nThe blocker: It changes what people see.\nProposed fix: Merge it; a revert undoes it.\nWhat you can do: Approve merging PR #12.";

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  localStorage.setItem("yoke.inbox.read", JSON.stringify({ host: { p: { k: "", n: 0 }, q: { k: "", n: 0 } } }));
  app.state.projects = [project("p", "Orchard"), project("q", "Harbor")];
  Object.assign(app.state, { status: new Map() });
  Object.assign(world, { beads: [], threads: new Map(), hands: [], prompts: [], held: [], red: false });
  app.setMode.mockReset();
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "host_name") return "Robin";
    if (cmd === "hands_list" || cmd === "hands_refresh") return { items: world.hands };
    if (cmd === "bead_blocked_comments") return Object.fromEntries((args.beads as string[]).map((id) => [id, id === "t-merge" ? [{ author: "kim", text: UNBLOCK, created_at: "2026-12-18T09:00:00Z" }] : []]));
    if (cmd === "pull_request") return { repo: "acme/orchard", url: "", state: "open" };
    return null;
  });
});

const ROWS = ".inbox-item, .inbox-request, .merge-ask:not(.handled), .hands-list > li:not(.handled), .prompt";
const text = (el: Element | null | undefined) => el?.textContent ?? "";
/** Each section's heading count and how many rows wait in it. */
const counts = (el: HTMLElement) => Object.fromEntries([...el.querySelectorAll("section")].map((s) => [s.getAttribute("aria-label"), [Number(text(s.querySelector(".inbox-count"))), s.querySelectorAll(ROWS).length]]));
const jumps = (el: HTMLElement) => [...el.querySelectorAll(".inbox-sum button")].map(text);

/** The Inbox once everything it asks for has been read. */
async function read() {
  const view = await import("./inboxView");
  const { refreshHands } = await import("./hands");
  await refreshHands(true);
  view.inboxView();
  await new Promise((r) => setTimeout(r));
  return view;
}

/** Something in every section. */
async function everything() {
  world.beads = [bead("t-merge", "Show the total"), bead("t-hands", "Sign in"), bead("t-blocked", "Pick a colour"), bead("t-label", "Pick a name")];
  world.hands = [hand("a", "task/p/t-hands"), hand("b", "reply-1"), hand("c", "reply-2", true)];
  world.prompts = ["Allow this command?"];
  world.held = [{ project: { id: "p", name: "Orchard" }, who: "Sam", admitted: true, held: { member: "m", id: "h1", text: "Please look" } }];
  world.red = true;
  world.threads = new Map<string, ChatEvent[]>([["p", [
    { type: "sent", id: "s1", at: 10, text: "Ship it", to: "p", label: "AD" },
    { type: "reply", id: "s1", at: 20, file: "f", seq: 1, is_final: true, text: "Shipped." },
    { type: "sent", id: "s2", at: 30, text: "And the docs?", to: "p", label: "AD" },
    { type: "reply", id: "s2", at: 40, file: "g", seq: 1, is_final: true, text: "@Robin the docs are up." },
    { type: "posted", id: "q1", at: 50, file: "h", text: `${NEEDS_ANSWER_MARKER}\nDeploy now?` },
  ]]]);
  const { addTaskNews } = await import("../taskNews");
  // One task that is blocked news, labelled needs-you, and listed once; and one the checklist has too.
  addTaskNews("p", ["t-blocked", "t-hands"].map((id) => ({ change: { id, title: id, to: "blocked" as const }, why: "accountable" as const })), Date.now());
  const { dmLists } = await import("../dm");
  dmLists.set("p", { me: "me", conversations: [{ with: "kim", unread: 2, last: { id: "d1", from: "kim", text: "Hi", when: 5 } }] } as never);
}

it("the badge is the sum of the sections' counts, each count is its rows, and an item two could list counts once", async () => {
  await everything();
  const view = await read();
  expect(counts(view.inboxView())).toEqual({
    "Merge approvals": [1, 1],
    "Needs you": [1, 1],
    "Only you can do": [3, 3],
    "Tasks that need you": [2, 2],
    "Requests to your agents": [1, 1],
    "Projects that need you": [1, 1],
    "Direct messages": [1, 1],
    Mentions: [1, 1],
    "New in your threads": [1, 1],
  });
  expect(view.inboxBadge()).toBe(12);
});

it("a merge marked handled leaves Merge approvals as it leaves the badge", async () => {
  world.beads = [bead("t-merge", "Show the total"), bead("t-label", "Pick a name")];
  world.hands = [hand("a", "task/p/t-merge")];
  let view = await read();
  expect(counts(view.inboxView())).toEqual({ "Merge approvals": [1, 1], "Tasks that need you": [1, 1] });
  expect(view.inboxBadge()).toBe(2);
  world.hands = [hand("a", "task/p/t-merge", true)];
  view = await read();
  // Only you can do keeps it, for its Undo, and doesn't count it.
  expect(counts(view.inboxView())).toEqual({ "Only you can do": [0, 0], "Tasks that need you": [1, 1] });
  expect(view.inboxBadge()).toBe(1);
});

it("the Inbox says what its count is made of, and each part goes to its section, opening it", async () => {
  await everything();
  const view = await read();
  const el = view.inboxView();
  document.body.replaceChildren(el);
  expect(text(el.querySelector(".inbox-sum > span"))).toBe("12 waiting:");
  expect(jumps(el)).toEqual(["Merge approvals 1", "Requests to your agents 1", "Needs you 1", "Only you can do 3", "Tasks that need you 2", "Projects that need you 1", "Direct messages 1", "Mentions 1", "New in your threads 1"]);
  const section = el.querySelector<HTMLElement>("section[aria-label='Only you can do']")!;
  const scrolled = vi.fn();
  section.scrollIntoView = scrolled;
  section.querySelector<HTMLButtonElement>(".needs-toggle")!.click();
  expect(section.classList.contains("collapsed")).toBe(true);
  [...el.querySelectorAll<HTMLButtonElement>(".inbox-sum button")][3].click();
  expect(section.classList.contains("collapsed")).toBe(false);
  expect(scrolled).toHaveBeenCalledOnce();
  // Pressed again, it stays open.
  [...el.querySelectorAll<HTMLButtonElement>(".inbox-sum button")][3].click();
  expect(section.classList.contains("collapsed")).toBe(false);
});

it("a filter that hides some says how many of the badge's count it shows", async () => {
  await everything();
  const view = await read();
  view.openInboxFor("q");
  const el = view.inboxView();
  expect(text(el.querySelector(".inbox-sum > span"))).toBe("1 of 12 waiting shown:");
  expect(jumps(el)).toEqual(["Projects that need you 1"]);
  expect(view.inboxBadge()).toBe(12);
});

it("an Inbox with nothing in it, or a search, has no such line", async () => {
  let view = await read();
  expect(view.inboxView().querySelector(".inbox-sum")).toBeNull();
  await everything();
  view = await read();
  view.searchInbox("docs");
  expect(view.inboxView().querySelector(".inbox-sum")).toBeNull();
});

it.each([
  ["an Inbox card, moved to the chat since", "card", false, "You wrote that inside an Inbox card. The card is about: AD asks: Which colour?"],
  ["an Ask window about two tasks", "task", false, "You wrote that in the window for asking about something you selected. You had selected: t-9 Colours +1 more"],
  ["an Ask window about text", "text", false, "You wrote that in the window for asking about something you selected."],
  ["a card, where the chat shows it", "card", true, ""],
])("pressing a shipped ask says at once where it was written: %s", async (_, from, inChat, says) => {
  const { encodeCardChat } = await import("../cardChatLogic");
  const { contextBlock } = await import("../drag/selection");
  const { showInChat, chatTurns } = await import("./chatView");
  const id = "01MADK2QG7A1B2C3D4E5F6G7H8";
  const about = { card: "ask:p:q1", about: "AD asks: Which colour?" };
  const secret = { kind: "region" as const, text: "door code zqxv" };
  const context = from === "card" ? encodeCardChat(about) : contextBlock(from === "task" ? [secret, { kind: "bead", id: "t-9", title: "Colours" } as never, { kind: "bead", id: "t-10", title: "Fonts" } as never] : [secret], "Board");
  document.body.replaceChildren();
  vi.mocked(chatTurns).mockReturnValue(inChat ? [{ id } as never] : []);
  localStorage.setItem("yoke.inbox.shipped", JSON.stringify({ since: 0, answered: {} }));
  world.beads = [{ ...bead("t-1", "Blue"), description: `msg-${id}`, status: "closed", labels: [], closed_at: new Date().toISOString(), close_reason: "Merged in #12" }];
  world.threads.set("p", [{ type: "sent", id, at: 1, text: "Make it blue", to: "p", label: "AD", context }, { type: "sent", id: "m2", at: 2, text: "Taking it", to: "p", label: "AD", context: encodeCardChat({ ...about, moved: [id] }) }]);
  app.call.mockImplementation(async (cmd: string) => (cmd === "pull_request_stage" ? { state: "merged", live: "release v1" } : null));
  (await import("../stopSignal")).observeStop(false);
  const { inboxView } = await read();
  inboxView().querySelector<HTMLButtonElement>(".shipped-ask")!.click();
  expect(text(document.querySelector(".toast"))).toBe(says);
  expect(vi.mocked(showInChat).mock.lastCall).toEqual(["p", id]);
});
