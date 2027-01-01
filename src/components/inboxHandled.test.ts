// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bead, Comment } from "../boardLogic";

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
const world = vi.hoisted(() => ({ beads: {} as Record<string, unknown[]>, comments: {} as Record<string, unknown[]>, items: [] as Record<string, unknown>[], refuse: false }));
vi.mock("../chat", () => ({
  chat: { threads: new Map(), viewer: { name: "", role: "host" }, beadIds: new Map(), beadMarks: new Map() },
  savedThread: () => undefined,
  writableAgents: () => new Set<string>(),
  notedBeads: (p: string) => world.beads[p] ?? [],
  beadTitle: (p: string, id: string) => (world.beads[p] as Bead[] | undefined)?.find((b) => b.id === id)?.title,
  beadPriority: () => 2,
}));
vi.mock("../agentPrompts", () => ({ realPrompts: () => [], listsPrompts: () => false }));
vi.mock("../attention", async (real) => ({ ...(await real<object>()), tellAboutTask: vi.fn() }));
vi.mock("./promptCard", () => ({ promptCards: () => [] }));
vi.mock("./beadChip", () => ({ beadChip: () => document.createElement("span") }));
vi.mock("./markdownView", () => ({ markdown: (text: string) => [document.createTextNode(text)] }));
vi.mock("../stopSignal", async (real) => ({ ...(await real<object>()), connectionsRunning: () => false }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => ((world.beads[p] ?? []) as Bead[]).map((b) => b.id) }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), ownHandles: () => [], selfHandles: () => [] }));
vi.mock("./inboxCard", () => ({ openInboxCard: vi.fn() }));
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: () => false }));
vi.mock("../statusLights", () => ({ lightOf: () => null, lightBesidesInbox: () => null }));
vi.mock("../room", () => ({ heldRequests: () => [], addedHires: () => [], answerHeld: vi.fn() }));

const bead = (id: string, title: string): Bead => ({ id, title, description: "", status: "blocked", issue_type: "task", priority: 2, assignee: null, labels: ["needs-you"], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
const HANDLED_AT = Date.parse("2026-12-24T10:00:00Z");
const asks = (pr: number, created_at: string): Comment => ({ author: "kim", text: `Unblock:\nThe blocker: It changes what people see.\nProposed fix: Merge it.\nWhat you can do: Approve merging acme/orchard#${pr}.`, created_at });
const item = (id: string, source: string, title: string) => ({ id, project: "p", source, need: { title, steps: ["Do it."] }, done: false, active: true });
/** The Unblock note `asks(12, …)` posts, as the backend keeps it with the item reviewed for it. */
const ASK_12 = "Unblock: The blocker: It changes what people see. Proposed fix: Merge it. What you can do: Approve merging acme/orchard#12.";

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  app.state.projects = [{ id: "p", name: "Orchard", folder: "/p", chief: "AD", kitchen: { host: "local", name: "p" } }];
  app.state.mode = { kind: "inbox" };
  world.beads = {};
  world.comments = {};
  world.items = [];
  world.refuse = false;
  app.render.mockReset();
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "host_name") return "Robin";
    if (cmd === "bead_blocked_comments") return Object.fromEntries((args.beads as string[]).map((id) => [id, world.comments[id] ?? []]));
    if (cmd === "pull_request") return { repo: args.repo };
    if (cmd === "hands_set_done") {
      if (world.refuse) throw new Error("disk full");
      world.items = world.items.map((i) => (i.id === args.id ? { ...i, done: args.done, handled_at: args.done ? HANDLED_AT : undefined } : i));
    }
    return cmd.startsWith("hands_") ? { items: structuredClone(world.items) } : null;
  });
});
afterEach(() => vi.dynamicImportSettled());

/** The Inbox as a launch opens it, with the checklist and the tasks' notes read. */
async function launch() {
  vi.resetModules();
  const view = await import("./inboxView");
  await (await import("./hands")).refreshHands(true);
  const draw = () => document.body.replaceChildren(view.inboxView());
  app.render.mockImplementation(draw);
  draw();
  await vi.waitFor(() => expect(app.call.mock.calls.some(([cmd]) => cmd === "host_name")).toBe(true));
  await new Promise((r) => setTimeout(r));
  draw();
  return { ...view, draw };
}
const text = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent);
const press = (name: string, within = "body") => [...document.querySelector(within)!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!.click();
const settled = () => new Promise((r) => setTimeout(r));

it("a handled item leaves the list at once with an Undo that ends on leaving the Inbox, and stays gone after a restart", async () => {
  world.items = [item("one", "reply/one", "Finish sign-in"), item("two", "reply/two", "Connect your Mac")];
  let inbox = await launch();
  expect(inbox.inboxBadge()).toBe(2);
  press("Mark handled", "[data-hands-id='one']");
  await settled();
  expect(text("[data-hands-id] h3")).toEqual(["P– Connect your Mac"]);
  expect(inbox.inboxBadge()).toBe(1);
  expect(text(".inbox-handled-note")).toEqual(["Marked “Finish sign-in” handled. Undo"]);
  expect(document.activeElement?.textContent).toBe("Undo");

  app.state.mode = { kind: "view" };
  inbox.noteInboxSeen();
  app.state.mode = { kind: "inbox" };
  inbox.draw();
  expect(text(".inbox-handled-note")).toEqual([]);

  inbox = await launch();
  expect(text("[data-hands-id] h3")).toEqual(["P– Connect your Mac"]);
  expect(text(".inbox-handled-row .inbox-handled-about")).toEqual(["Finish sign-in"]);
});

it("Undo and Put back each return the item to the list and the count", async () => {
  world.items = [item("one", "reply/one", "Finish sign-in")];
  const inbox = await launch();
  for (const back of ["Undo", "Put back"]) {
    press("Mark handled");
    await settled();
    expect([text("[data-hands-id]").length, inbox.inboxBadge()]).toEqual([0, 0]);
    press(back);
    await settled();
    expect([text("[data-hands-id]").length, inbox.inboxBadge()]).toEqual([1, 1]);
    expect(document.querySelector(".inbox-handled, .inbox-handled-note")).toBeNull();
  }
});

it("a Mark handled that isn't saved leaves the item listed and offers no Undo", async () => {
  world.items = [item("one", "reply/one", "Finish sign-in")];
  await launch();
  world.refuse = true;
  press("Mark handled");
  await settled();
  expect(text("[data-hands-id]")).toHaveLength(1);
  expect(document.activeElement?.textContent).toBe("Mark handled");
  expect(text(".hands .notice")).toEqual(["That change wasn't saved. Try again."]);
  expect(text(".inbox-handled-note, .inbox-handled")).toEqual([]);
});

it("Handled lists the latest first, and says why Yoke marked one itself", async () => {
  world.items = [
    { ...item("a", "reply/a", "Older"), done: true, handled_at: 1 },
    { ...item("b", "reply/b", "Newer"), done: true, handled_at: 2, settled: "You answered it in the chat." },
  ];
  await launch();
  expect(text(".inbox-handled h2")).toEqual(["Handled 2"]);
  expect(text(".inbox-handled-about")).toEqual(["NewerYoke marked this handled: You answered it in the chat.", "Older"]);
  // Closed until opened.
  const list = () => document.querySelector<HTMLElement>(".inbox-handled ul")!;
  expect(list().hidden).toBe(true);
  document.querySelector<HTMLButtonElement>(".inbox-handled-toggle")!.click();
  expect(list().hidden).toBe(false);
});

it("a handled merge approval leaves Merge approvals, stays gone after a restart, and returns for a new request", async () => {
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(12, "2026-12-24T09:00:00Z")];
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12 }];
  let inbox = await launch();
  expect(text(".merge-ask-title")).toEqual(["Show the total"]);
  press("Mark handled", ".merge-ask");
  await settled();
  expect([text(".merge-ask-title"), text(".inbox-item"), inbox.inboxBadge()]).toEqual([[], [], 0]);

  inbox = await launch();
  expect([text(".merge-ask-title"), text(".inbox-item"), inbox.inboxBadge()]).toEqual([[], [], 0]);
  expect(text(".inbox-handled-about")).toEqual(["Approve the merge"]);

  // The same request posted again asks nothing new; one for another pull request does.
  world.comments["t-1"] = [...world.comments["t-1"], asks(12, "2026-12-24T11:00:00Z")];
  inbox = await launch();
  expect([text(".merge-ask-title"), inbox.inboxBadge()]).toEqual([[], 0]);
  world.comments["t-1"] = [...world.comments["t-1"], asks(13, "2026-12-24T12:00:00Z")];
  inbox = await launch();
  expect([text(".merge-ask-title"), inbox.inboxBadge()]).toEqual([["Show the total"], 1]);
  expect(text(".inbox-handled")).toEqual([]);
});

it("a handled task returns under Tasks that need you when it asks something new", async () => {
  world.beads.p = [bead("t-2", "Pick a colour")];
  world.comments["t-2"] = [{ author: "kim", text: "Unblock: pick red or blue.", created_at: "2026-12-24T09:00:00Z" }];
  world.items = [{ ...item("two", "task/p/t-2", "Pick a colour"), ask: "Unblock: pick red or blue.", done: true, handled_at: HANDLED_AT }];
  let inbox = await launch();
  expect([text(".inbox-item"), inbox.inboxBadge()]).toEqual([[], 0]);
  world.comments["t-2"].push({ author: "kim", text: "Unblock: pick a size too.", created_at: "2026-12-24T12:00:00Z" });
  inbox = await launch();
  expect([text(".inbox-item .inbox-text"), inbox.inboxBadge()]).toEqual([["Pick a colour"], 1]);
});

it("a gone project's approval marked handled leaves, and can be put back weeks later", async () => {
  const { keepAsks } = await import("../mergeAskStore");
  keepAsks("gone", [{ project: "gone", id: "g-1", title: "Sort the list", prs: [{ repo: "acme/harbor", number: 7 }] }]);
  let inbox = await launch();
  press("Mark handled", ".merge-ask.unavailable");
  await settled();
  expect([text(".merge-ask"), inbox.inboxBadge(), text(".inbox-handled-note")]).toEqual([[], 0, ["Marked “Sort the list” handled. Undo"]]);
  const later = Date.now() + 20 * 24 * 60 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  inbox = await launch();
  expect([text(".merge-ask"), inbox.inboxBadge(), text(".inbox-handled-about")]).toEqual([[], 0, ["Sort the list"]]);
  press("Put back");
  await settled();
  expect([text(".merge-ask-title"), inbox.inboxBadge()]).toEqual([["Sort the list"], 1]);
  vi.restoreAllMocks();
});

it("a new merge request shows whatever this Mac's clock said when the last one was handled", async () => {
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(12, "2026-12-24T08:00:00Z"), asks(13, "2026-12-24T09:00:00Z")];
  // Marked for #12 by a clock an hour ahead of the one that stamped #13.
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12, done: true, handled_at: HANDLED_AT }];
  const inbox = await launch();
  expect([text(".merge-ask-title"), inbox.inboxBadge(), text(".inbox-handled")]).toEqual([["Show the total"], 1, []]);
});

it("offers no Mark handled on a merge request newer than the one its checklist item is about", async () => {
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(13, "2026-12-24T09:00:00Z")];
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12 }];
  await launch();
  expect(text(".merge-ask-actions button")).toEqual(["Review"]);
});

it("a merge approval handled while its project was here can be put back once the project is gone", async () => {
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(12, "2026-12-24T09:00:00Z")];
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12 }];
  vi.spyOn(Date, "now").mockReturnValue(HANDLED_AT + 60_000);
  let inbox = await launch();
  press("Mark handled", ".merge-ask");
  await settled();
  app.state.projects = [];
  inbox.draw();
  // Listed once, before the backend's sweep has dropped the gone project's item and after.
  expect(text(".inbox-handled-about")).toEqual(["Show the total"]);
  world.items = [];
  inbox = await launch();
  expect([text(".merge-ask"), inbox.inboxBadge(), text(".inbox-handled-about")]).toEqual([[], 0, ["Show the total"]]);
  press("Put back");
  await settled();
  expect([text(".merge-ask-title"), inbox.inboxBadge()]).toEqual([["Show the total"], 1]);
  vi.restoreAllMocks();
});

it("handling the only unread task leaves nothing unread, and Mark all read keeps its news for Put back", async () => {
  const { addTaskNews, readTaskNews } = await import("../taskNews");
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(12, "2026-12-24T09:00:00Z")];
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12, done: true, handled_at: HANDLED_AT }];
  addTaskNews("p", [{ change: { id: "t-1", title: "Show the total", to: "blocked" }, why: "accountable" }], HANDLED_AT);
  const inbox = await launch();
  const markRead = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark all read")!;
  expect([inbox.inboxBadge(), inbox.inboxUnreadCount(), markRead().disabled]).toEqual([0, 0, true]);
  addTaskNews("p", [{ change: { id: "t-9", title: "Another", to: "blocked" }, why: "accountable" }], HANDLED_AT);
  inbox.draw();
  expect([inbox.inboxUnreadCount(), markRead().disabled]).toEqual([1, false]);
  markRead().click();
  expect(readTaskNews().map((n) => n.id)).toEqual(["t-1"]);
});

/** Open the card behind `row`, approve what it asks there, and draw the Inbox after it. */
async function approveFrom(inbox: Awaited<ReturnType<typeof launch>>, row: string, ask: string) {
  document.querySelector<HTMLElement>(row)!.click();
  const { openInboxCard } = await import("./inboxCard");
  const source = vi.mocked(openInboxCard).mock.lastCall![0];
  if (source.kind !== "task") throw new Error("not a task's card");
  source.approved!(ask);
  inbox.draw();
  await settled();
}

it("an approved merge leaves the Inbox by itself, also once its checklist item comes, and returns for a new request", async () => {
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(12, "2026-12-24T09:00:00Z")];
  let inbox = await launch();
  expect([text(".merge-ask-title"), inbox.inboxBadge()]).toEqual([["Show the total"], 1]);
  await approveFrom(inbox, ".merge-review", ASK_12);
  expect([text(".merge-ask-title"), text(".inbox-item"), inbox.inboxBadge()]).toEqual([[], [], 0]);
  expect(text(".inbox-handled-note")).toEqual(["Approved “Show the total”, so it left the list. Put back"]);
  expect(document.activeElement?.textContent).toBe("Put back");

  world.comments["t-1"].push({ author: "Robin", text: "Approved. Go ahead.", created_at: "2026-12-24T09:05:00Z" });
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12 }];
  inbox = await launch();
  expect([text(".merge-ask-title"), text(".inbox-item"), text("[data-hands-id]"), inbox.inboxBadge()]).toEqual([[], [], [], 0]);
  expect(text(".inbox-handled-about")).toEqual(["Show the totalYou approved this"]);

  world.comments["t-1"].push(asks(13, "2026-12-24T12:00:00Z"));
  inbox = await launch();
  expect([text(".merge-ask-title"), inbox.inboxBadge(), text(".inbox-handled")]).toEqual([["Show the total"], 1, []]);
});

it("an approved blocked task leaves, not to come back as a task that needs you, and Put back returns it", async () => {
  const { addTaskNews } = await import("../taskNews");
  const ask = "Unblock: approve the new colour.";
  world.beads.p = [bead("t-2", "Pick a colour")];
  world.comments["t-2"] = [{ author: "kim", text: ask, created_at: "2026-12-24T09:00:00Z" }];
  addTaskNews("p", [{ change: { id: "t-2", title: "Pick a colour", to: "blocked" }, why: "accountable" }], HANDLED_AT);
  const inbox = await launch();
  expect([text(".inbox-item .inbox-text"), inbox.inboxBadge(), inbox.inboxUnreadCount()]).toEqual([["Pick a colour. You're Accountable for it."], 1, 1]);
  await approveFrom(inbox, ".inbox-item", ask);
  expect([text(".inbox-item"), inbox.inboxBadge(), inbox.inboxUnreadCount()]).toEqual([[], 0, 0]);
  press("Put back", ".inbox-handled-note");
  await settled();
  expect([text(".inbox-item .inbox-text"), inbox.inboxBadge(), inbox.inboxUnreadCount()]).toEqual([["Pick a colour. You're Accountable for it."], 1, 1]);
});

it("a task handled, then approved from its thread, is under Handled once, and Put back returns it", async () => {
  world.beads.p = [bead("t-1", "Show the total")];
  world.comments["t-1"] = [asks(12, "2026-12-24T09:00:00Z")];
  world.items = [{ ...item("one", "task/p/t-1", "Approve the merge"), ask: ASK_12, done: true, handled_at: HANDLED_AT }];
  const inbox = await launch();
  const { taskApproved } = await import("./hands");
  taskApproved("p", "t-1", "Show the total", ASK_12);
  inbox.draw();
  expect(text(".inbox-handled-about")).toEqual(["Show the totalYou approved this"]);
  press("Put back", ".inbox-handled-note");
  await settled();
  expect([text(".merge-ask-title"), text(".inbox-handled"), inbox.inboxBadge()]).toEqual([["Show the total"], [], 1]);
});
