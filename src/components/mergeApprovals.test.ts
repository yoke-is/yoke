// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bead, Comment } from "../boardLogic";

const project = (id: string, name: string, subtitle = "") => ({ id, name, subtitle, folder: `/${id}`, chief: "AD", kitchen: { host: "local", name: id } });
const app = vi.hoisted(() => ({
  state: { status: new Map<string, unknown>(), role: "host", loaded: true, loadError: null as unknown, projects: [] as unknown[], mode: { kind: "inbox" }, view: "chat", selected: null as string | null },
  call: vi.fn(),
  render: vi.fn(),
  select: vi.fn(),
  setMode: vi.fn(),
  setView: vi.fn(),
  inboxShown: () => app.state.mode.kind === "inbox",
}));
vi.mock("../app", () => app);
const board = vi.hoisted(() => ({ landOn: vi.fn(), openBead: vi.fn() }));
vi.mock("../board", () => board);
const world = vi.hoisted(() => ({ beads: {} as Record<string, unknown[]>, comments: {} as Record<string, unknown[] | null>, hands: [] as string[] }));
vi.mock("../chat", () => ({
  chat: { threads: new Map(), viewer: { name: "", role: "host" }, beadIds: new Map(), beadMarks: new Map() },
  savedThread: () => undefined,
  writableAgents: () => new Set<string>(),
  notedBeads: (p: string) => world.beads[p] ?? [],
  beadTitle: (p: string, id: string) => (world.beads[p] as Bead[] | undefined)?.find((b) => b.id === id)?.title,
  beadPriority: (p: string, id: string) => (world.beads[p] as Bead[] | undefined)?.find((b) => b.id === id)?.priority,
}));
vi.mock("./hands", () => ({ handsRead: () => true, handledTaskIds: () => new Set<string>(), handsItems: () => [], handsCount: () => world.hands.length, handsTaskIds: () => new Set(world.hands), handsSection: () => null, handledItems: () => [] }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => ((world.beads[p] ?? []) as Bead[]).filter((b) => b.labels.includes("needs-you")).map((b) => b.id) }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), ownHandles: () => [], selfHandles: () => [] }));
const card = vi.hoisted(() => ({ openInboxCard: vi.fn() }));
vi.mock("./inboxCard", () => card);
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: () => false }));
vi.mock("../statusLights", () => ({ redFacts: () => [], unreadFacts: () => new Set(), lightOf: () => null, lightBesidesInbox: () => null }));
vi.mock("../room", () => ({ heldRequests: () => [], answerHeld: vi.fn() }));

const bead = (id: string, title: string, priority = 2): Bead => ({ id, title, description: "", status: "blocked", issue_type: "task", priority, assignee: null, labels: ["needs-you"], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
const note = (text: string): Comment[] => [{ author: "kim", text, created_at: "2026-12-18T09:00:00Z" }];
const ASKS = (pr: string) => note(`Unblock:\nThe blocker: It changes what people see.\nProposed fix: Merge it; a revert undoes it.\nWhat you can do: Approve merging ${pr}.`);

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  app.state.projects = [project("p", "Orchard", "Web shop"), project("q", "Harbor")];
  app.state.loaded = true;
  app.state.loadError = null;
  app.state.mode = { kind: "inbox" };
  world.hands = [];
  world.beads = { p: [bead("t-1", "Show the total"), bead("t-2", "Pick a colour")], q: [bead("u-1", "Sort the list", 0)] };
  world.comments = { "t-1": ASKS("PR #12"), "t-2": note("Unblock: pick red or blue."), "u-1": ASKS("acme/harbor#7") };
  for (const f of [app.render, app.setMode, app.select, app.setView, board.landOn, card.openInboxCard]) f.mockReset();
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "host_name") return "Robin";
    if (cmd === "inbox_dismiss") return args.dismissed ? (args.items as object[]).map((i) => ({ ...i, at: Date.now() })) : [];
    if (cmd === "bead_blocked_comments") return Object.fromEntries((args.beads as string[]).map((id) => [id, world.comments[id]]));
    if (cmd === "pull_request") return { repo: args.repo ?? "acme/orchard", url: "", state: args.destinationOnly ? null : "open" };
    return null;
  });
});

// A pull request's label loads the app module late: one still loading would outlive the reset above.
afterEach(() => vi.dynamicImportSettled());

/** The Inbox once it has read the tasks' notes and where their pull requests are. */
async function inbox() {
  const view = await import("./inboxView");
  view.inboxView();
  await vi.waitFor(() => expect(view.inboxView().querySelectorAll(".merge-ask").length).toBeGreaterThan(0));
  await vi.waitFor(() => expect(view.inboxView().querySelector(".merge-approvals")!.textContent).not.toContain("PR #"));
  return view;
}
const text = (el: Element | null) => el?.textContent ?? "";
const press = (el: Element, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name)!.click();

it("lists a task asking for a merge under Merge approvals, once, with its project, pull request and reason", async () => {
  const { inboxView, inboxBadge } = await import("./inboxView");
  const before = inboxBadge();
  await inbox();
  const el = inboxView();
  const asks = [...el.querySelectorAll(".merge-ask")];
  // P0 first.
  expect(asks.map((a) => text(a.querySelector(".merge-ask-title")))).toEqual(["Sort the list", "Show the total"]);
  expect(text(asks[1].querySelector(".merge-ask-where"))).toContain("OrchardWeb shop");
  expect(asks.map((a) => text(a.querySelector(".pr-label")))).toEqual(["acme/harbor #7", "acme/orchard #12"]);
  expect(text(asks[1].querySelector(".merge-ask-why"))).toBe("It changes what people see.");
  expect(text(el.querySelector(".merge-approvals .inbox-count"))).toBe("2");
  // The other task stays where it was, and moving two of them changes no count.
  expect([...el.querySelectorAll("section[aria-label='Tasks that need you'] .inbox-text")].map(text)).toEqual(["Pick a colour"]);
  expect(inboxBadge()).toBe(before);
});

it("Review opens the approval card, whose Discuss opens the task; the list itself approves nothing", async () => {
  const { inboxView } = await inbox();
  const ask = inboxView().querySelectorAll(".merge-ask")[1];
  expect(text(ask)).not.toContain("Approve");
  press(ask, "Review");
  const [source] = card.openInboxCard.mock.calls[0];
  expect(source).toMatchObject({ kind: "task", news: { project: "p", id: "t-1", title: "Show the total" } });
  source.discuss();
  expect(app.select).toHaveBeenCalledWith("p");
  expect(board.landOn).toHaveBeenCalledWith("t-1", false);
});

it("an approved merge leaves the section once its task is read again", async () => {
  const { inboxView } = await inbox();
  press(inboxView().querySelectorAll(".merge-ask")[1], "Review");
  world.comments["t-1"] = [...ASKS("PR #12"), { author: "Robin", text: "Approved. Go ahead.", created_at: null }];
  card.openInboxCard.mock.calls[0][0].approved();
  await vi.waitFor(() => expect(inboxView().querySelectorAll(".merge-ask")).toHaveLength(1));
  expect(text(inboxView().querySelector("section[aria-label='Tasks that need you']"))).toContain("Show the total");
});

it("a merge Only you can do also stands for is listed here, with one Dismiss, and is counted once", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t-1", title: "Show the total", to: "blocked" }, why: "accountable" }], Date.now());
  world.hands = ["t-1"];
  // Counted the same before the Inbox has read what the task asks.
  expect((await import("./inboxView")).inboxBadge()).toBe(3);
  const { inboxView, inboxBadge } = await inbox();
  expect([...inboxView().querySelectorAll(".merge-ask-title")].filter((t) => text(t) === "Show the total")).toHaveLength(1);
  expect(inboxBadge()).toBe(3);
  expect([...inboxView().querySelectorAll(".merge-ask")[1].querySelectorAll(".merge-ask-actions button")].map(text)).toEqual(["Review", "Dismiss"]);
});

it("a project the Inbox opens on is shown whatever filter was picked, and Show all projects brings the rest back", async () => {
  localStorage.setItem("yoke.inbox.filter", JSON.stringify({ priorities: [0], project: "q" }));
  const view = await inbox();
  const titles = () => [...view.inboxView().querySelectorAll(".merge-ask-title, .inbox-item .inbox-text")].map(text);
  expect(titles()).toEqual(["Sort the list"]);
  view.openInboxFor("p");
  expect(app.setMode).toHaveBeenCalledWith({ kind: "inbox" });
  expect(titles()).toEqual(["Show the total", "Pick a colour"]);
  // A chip pressed on this visit changes it alone.
  press(view.inboxView(), "P1");
  expect(titles()).toEqual([]);
  press(view.inboxView(), "P1");
  press(view.inboxView(), "Show all projects");
  expect(titles()).toEqual(["Sort the list", "Show the total", "Pick a colour"]);
  // Leaving the Inbox ends it: the person's own pick is as they left it.
  app.state.mode = { kind: "view" };
  view.noteInboxSeen();
  app.state.mode = { kind: "inbox" };
  expect(titles()).toEqual(["Sort the list"]);
});

it("an approval whose project left Yoke says so, offers its source and never Review or Approve, until dismissed", async () => {
  const { inboxView, inboxBadge } = await inbox();
  inboxView();
  app.state.projects = app.state.projects.slice(1);
  const gone = () => inboxView().querySelector(".merge-ask.unavailable")!;
  expect(text(gone())).toContain("Project unavailableacme/orchard #12");
  expect([...gone().querySelectorAll("button")].map(text)).toEqual(["View source", "Dismiss"]);
  press(gone(), "View source");
  expect(app.call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/acme/orchard/pull/12" });
  expect(inboxBadge()).toBe(2);
  press(gone(), "Dismiss");
  expect([inboxBadge(), inboxView().querySelector(".merge-ask.unavailable")]).toEqual([1, null]);
  press(inboxView().querySelector(".inbox-dismissed-note")!, "Undo");
  expect(inboxBadge()).toBe(2);
  // A project list that couldn't be read says nothing about which projects are gone.
  app.state.loadError = { kind: "failed" };
  expect(inboxView().querySelector(".merge-ask.unavailable")).toBeNull();
});

it("one dismissed before its project left Yoke doesn't come back as unavailable", async () => {
  const { inboxView, inboxBadge } = await inbox();
  inboxView();
  press([...inboxView().querySelectorAll(".merge-ask")].find((x) => text(x).includes("acme/orchard"))!, "Dismiss");
  inboxView();
  app.state.projects = app.state.projects.slice(1);
  expect(inboxView().querySelector(".merge-ask.unavailable")).toBeNull();
  // What is left is the other project's approval.
  expect(inboxBadge()).toBe(1);
});

it("an unavailable one leaves the dismissed list a day after it was dismissed", async () => {
  const { inboxView } = await inbox();
  inboxView();
  app.state.projects = app.state.projects.slice(1);
  press(inboxView().querySelector(".merge-ask.unavailable")!, "Dismiss");
  const kept = () => { inboxView(); return localStorage.getItem("yoke.inbox.mergeAsks")!.includes("acme/orchard"); };
  expect(kept()).toBe(true);
  vi.useFakeTimers({ now: Date.now() + 25 * 3_600_000, toFake: ["Date"] });
  try { expect(kept()).toBe(false); } finally { vi.useRealTimers(); }
});

it("one an earlier version marked handled doesn't come back", async () => {
  localStorage.setItem("yoke.inbox.mergeAsks", JSON.stringify([{ project: "gone", id: "t-9", title: "Land it", prs: [{ repo: "a/b", number: 9 }], handled: 5 }]));
  const { inboxView } = await inbox();
  expect(inboxView().querySelector(".merge-ask.unavailable")).toBeNull();
});

it("a task whose notes can't be read stays under Tasks that need you", async () => {
  world.comments["t-1"] = null;
  const { inboxView } = await inbox();
  expect(text(inboxView().querySelector("section[aria-label='Tasks that need you']"))).toContain("Show the total");
});

it("forgets an approval once its task stops waiting, so a later removal shows nothing", async () => {
  await inbox();
  const { keptAsks, pruneAsks } = await import("../mergeAskStore");
  expect(keptAsks().filter((a) => a.project === "p")).toHaveLength(1);
  pruneAsks("p", [{ ...bead("t-1", "Show the total"), status: "closed" }]);
  expect(keptAsks().filter((a) => a.project === "p")).toEqual([]);
});

it("blocked news a checklist item stands for is listed there alone, whatever it asks", async () => {
  const { addTaskNews } = await import("../taskNews");
  addTaskNews("p", [{ change: { id: "t-2", title: "Pick a colour", to: "blocked" }, why: "accountable" }], Date.now());
  world.hands = ["t-2"];
  const { inboxView, inboxBadge } = await inbox();
  expect(text(inboxView())).not.toContain("Pick a colour");
  expect(inboxBadge()).toBe(3);
});

it("offers a gone project's source only for a repository GitHub could have", async () => {
  const { keepAsks } = await import("../mergeAskStore");
  const repos = ["acme/.github", "acme/..", "a/b#c", "a/b c", "a/b/c"];
  keepAsks("gone", repos.map((repo, i) => ({ project: "gone", id: `g-${i}`, title: repo, prs: [{ repo, number: 3 }] })));
  const { inboxView } = await import("./inboxView");
  const sourced = [...inboxView().querySelectorAll(".unavailable")].filter((a) => a.querySelector(".merge-source"));
  expect(sourced.map((a) => text(a.querySelector(".merge-ask-title")))).toEqual(["acme/.github"]);
});
