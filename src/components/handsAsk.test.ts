// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Bead, Comment } from "../boardLogic";

const project = (id: string, name: string) => ({ id, name, subtitle: "", folder: `/${id}`, chief: "AD", kitchen: { host: "local", name: id } });
const app = vi.hoisted(() => ({
  state: { role: "host", loaded: true, loadError: null as unknown, projects: [] as unknown[], status: new Map(), beads: new Map(), mode: { kind: "inbox" }, view: "chat", selected: null as string | null },
  call: vi.fn(), render: vi.fn(), select: vi.fn(), setMode: vi.fn(), setView: vi.fn(),
  inboxShown: () => app.state.mode.kind === "inbox",
}));
vi.mock("../app", () => app);
vi.mock("../board", () => ({ landOn: vi.fn(), openBead: vi.fn() }));
const world = vi.hoisted(() => ({ beads: {} as Record<string, unknown[]>, comments: {} as Record<string, unknown[]>, hands: [] as unknown[] }));
const tellConcierge = vi.hoisted(() => vi.fn());
vi.mock("../chat", () => ({
  chat: { threads: new Map(), viewer: { name: "", role: "host" }, beadIds: new Map(), beadMarks: new Map(), beadColumns: new Map(), beadNeedsYou: new Map(), beadPriority: new Map(), beadSizes: new Map() },
  tellConcierge,
  savedThread: () => undefined,
  writableAgents: () => new Set<string>(),
  notedBeads: (p: string) => world.beads[p] ?? [],
  beadTitle: (p: string, id: string) => (world.beads[p] as Bead[] | undefined)?.find((b) => b.id === id)?.title,
  beadPriority: () => 1,
}));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: (p: string) => ((world.beads[p] ?? []) as Bead[]).filter((b) => b.labels.includes("needs-you")).map((b) => b.id) }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), ownHandles: () => [], selfHandles: () => [] }));
const openInboxCard = vi.hoisted(() => vi.fn());
vi.mock("./inboxCard", () => ({ openInboxCard }));
vi.mock("./agentChatLogPanel", () => ({ agentChatLogOpen: () => false }));
vi.mock("../statusLights", () => ({ lightOf: () => null, lightBesidesInbox: () => null }));
vi.mock("../room", () => ({ heldRequests: () => [], answerHeld: vi.fn(), addedHires: () => [], roomMembers: () => [] }));
vi.mock("../agentPrompts", () => ({ realPrompts: () => [], listsPrompts: () => false }));

const bead = (id: string, title: string): Bead => ({ id, title, description: "", status: "blocked", issue_type: "task", priority: 1, assignee: null, labels: ["needs-you"], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
const hand = (p: string, id: string) => ({ id: `${p}-${id}`, project: p, source: `task/${p}/${id}`, need: { title: `Do ${id}`, steps: ["Open it."] }, done: false, active: true });
const at = "2026-12-18T09:00:00Z";
const said = (text: string, created_at = at): Comment => ({ author: "kim", text, created_at });
const DOMAIN = said("Unblock:\nThe blocker: The site has no address.\nProposed fix: Buy orchard.example for $12.\nWhat you can do: Approve buying it.");

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  app.state.projects = [project("p", "Orchard"), project("q", "Harbor")];
  app.state.mode = { kind: "inbox" };
  Object.assign(world, { beads: { p: [bead("t-1", "Launch the site")] }, comments: { "p t-1": [DOMAIN] }, hands: [hand("p", "t-1")] });
  for (const f of [app.render, app.setMode, openInboxCard, tellConcierge]) f.mockReset();
  tellConcierge.mockResolvedValue(true);
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string, a: { id: string; bead: string; beads: string[]; write: { text: string } }) => {
    if (cmd === "host_name") return "Robin";
    if (cmd === "hands_list" || cmd === "hands_refresh") return { items: world.hands };
    if (cmd === "bead_blocked_comments") return Object.fromEntries(a.beads.map((id) => [id, structuredClone(world.comments[`${a.id} ${id}`] ?? [])]));
    if (cmd === "bead_show") return { bead: (world.beads[a.id] as Bead[]).find((b) => b.id === a.bead), comments: structuredClone(world.comments[`${a.id} ${a.bead}`] ?? []) };
    if (cmd === "bead_write") {
      (world.comments[`${a.id} ${a.bead}`] ??= []).push(said(a.write.text));
      return "Robin";
    }
    return null;
  });
});

const settle = () => new Promise((r) => setTimeout(r));
/** The Inbox once what it asks for has been read. */
async function inbox() {
  const view = await import("./inboxView");
  await (await import("./hands")).refreshHands(true);
  const draw = async () => {
    view.inboxView();
    await settle();
    document.body.replaceChildren(view.inboxView());
  };
  await draw();
  return draw;
}
const row = (id = "p-t-1") => document.querySelector<HTMLElement>(`[data-hands-id="${id}"]`)!;
const named = (label: string, el = row()) => [...el.querySelectorAll("button")].find((b) => b.textContent === label);
const parts = (el = row()) => [...el.querySelectorAll(".hands-ask-part")].map((x) => [...x.children].map((c) => c.textContent));
const status = (el = row()) => el.querySelector(".hands-ask-said")?.textContent;
const written = () => app.call.mock.calls.filter(([c]) => c === "bead_write").map(([, a]) => [a.id, a.bead, a.write.text]);

it("shows the blocker, the fix and what you can do, and approves them once from the item", async () => {
  const draw = await inbox();
  expect(parts()).toEqual([["The blocker", "The site has no address."], ["Proposed fix", "Buy orchard.example for $12."], ["What you can do", "Approve buying it."]]);
  const approve = named("Approve")!;
  approve.click();
  approve.click();
  await settle(); await settle();
  await draw();
  expect(written()).toEqual([["p", "t-1", "Approved. Go ahead."]]);
  expect(tellConcierge).toHaveBeenCalledTimes(1);
  expect([status(), named("Approve"), !!named("Undo"), !!named("Mark handled")]).toEqual(["Approved on the task.", undefined, true, true]);
});

it("takes an approval back with Undo, on the task and with the Concierge, and can approve again", async () => {
  const draw = await inbox();
  named("Approve")!.click();
  await settle(); await settle(); await draw();
  named("Undo")!.click();
  await settle(); await settle(); await draw();
  expect(written().at(-1)).toEqual(["p", "t-1", "Approval withdrawn. Don't go ahead."]);
  expect(tellConcierge.mock.calls.at(-1)![1]).toContain("Approval withdrawn. Don't go ahead.");
  expect([status(), named("Undo")]).toEqual(["Approval withdrawn. What the agents already did stays.", undefined]);
  named("Approve")!.click();
  await settle(); await settle(); await draw();
  expect(written().map((w) => w[2])).toEqual(["Approved. Go ahead.", "Approval withdrawn. Don't go ahead.", "Approved. Go ahead."]);
});

it("approves nothing when the ask changed, was answered elsewhere or the task closed since it was drawn", async () => {
  const draw = await inbox();
  world.comments["p t-1"] = [DOMAIN, said("Unblock: approve buying orchard.example for $900.", "2026-12-18T10:00:00Z")];
  named("Approve")!.click();
  await settle(); await draw();
  expect([written(), status(), parts().at(-1)]).toEqual([[], "What it asks has changed, so nothing was approved. Read it again first.", ["What you can do", "approve buying orchard.example for $900."]]);
  world.comments["p t-1"].push(said("Approved. Go ahead.", "2026-12-18T10:05:00Z"));
  named("Approve")!.click();
  await settle(); await draw();
  expect([written(), status(), named("Approve"), named("Undo")]).toEqual([[], "Approved on the task.", undefined, undefined]);
});

it("approves nothing on a task that closed, or that can't be read", async () => {
  const draw = await inbox();
  world.beads.p = [{ ...bead("t-1", "Launch the site"), status: "closed" }];
  named("Approve")!.click();
  await settle();
  world.beads.p = [bead("t-1", "Launch the site")];
  await draw();
  expect(status()).toBe("This task doesn't need you any more, so nothing was approved.");
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: never) => { if (cmd === "bead_show") throw { kind: "failed", message: "x" }; return real(cmd, a); });
  named("Approve")!.click();
  await settle(); await draw();
  expect([status(), written()]).toEqual(["The task couldn't be read, so nothing was approved. Try again.", []]);
});

it("never approves a merge from the item, even one that names no pull request: Review opens the card", async () => {
  world.comments["p t-1"] = [said("Unblock: approve merging the export branch.")];
  await inbox();
  expect(named("Approve")).toBeUndefined();
  named("Review")!.click();
  expect(openInboxCard).toHaveBeenCalledWith(expect.objectContaining({ kind: "task", news: { project: "p", id: "t-1", title: "Launch the site" } }));
  expect(written()).toEqual([]);
});

it("opens the card from the item, keeping the Inbox's filter, and not from its buttons", async () => {
  await inbox();
  row().querySelector<HTMLElement>("ol")!.click();
  row().querySelector<HTMLElement>(".task-open")!.click();
  expect(openInboxCard).toHaveBeenCalledTimes(2);
  expect(app.setMode).not.toHaveBeenCalled();
  named("Mark handled")!.click();
  expect(openInboxCard).toHaveBeenCalledTimes(2);
});

it("keeps two projects' tasks of one id apart", async () => {
  world.beads.q = [bead("t-1", "Launch the other site")];
  world.comments["q t-1"] = [DOMAIN];
  world.hands = [hand("p", "t-1"), hand("q", "t-1")];
  const draw = await inbox();
  named("Approve", row("q-t-1"))!.click();
  await settle(); await settle(); await draw();
  expect(written()).toEqual([["q", "t-1", "Approved. Go ahead."]]);
  expect([status(row("q-t-1")), status(row("p-t-1")), !!named("Approve", row("p-t-1"))]).toEqual(["Approved on the task.", undefined, true]);
});

it("says when a task has no blocker written down, keeps its steps, and offers no Approve", async () => {
  world.comments["p t-1"] = [];
  await inbox();
  expect(parts()).toEqual([["The blocker", "No blocker details yet."], ["Proposed fix", "No separate fix was recorded."]]);
  expect([named("Approve"), row().querySelector("ol")!.textContent]).toEqual([undefined, "Open it."]);
});

it("tells only the Concierge on the next press when it wasn't told, as while everything is stopped", async () => {
  tellConcierge.mockResolvedValue(false);
  const draw = await inbox();
  named("Approve")!.click();
  await settle(); await settle(); await draw();
  expect(status()).toBe("Approved on the task, but the Concierge wasn't told.");
  tellConcierge.mockResolvedValue(true);
  named("Tell the Concierge")!.click();
  await settle(); await settle(); await draw();
  expect([written().length, tellConcierge.mock.calls.length, status()]).toEqual([1, 2, "Approved on the task."]);
});

it("says so when the approval wasn't saved, and keeps Approve", async () => {
  const draw = await inbox();
  const real = app.call.getMockImplementation()!;
  app.call.mockImplementation(async (cmd: string, a: never) => { if (cmd === "bead_write") throw { kind: "failed", message: "x" }; return real(cmd, a); });
  named("Approve")!.click();
  await settle(); await settle(); await draw();
  expect([status(), !!named("Approve"), tellConcierge.mock.calls.length]).toEqual(["The approval wasn't saved. Try again.", true, 0]);
});

it("shows a guest or a Viewer the words with no way to approve", async () => {
  app.state.role = "guest";
  try {
    const { handsAsk } = await import("./handsAsk");
    const { readMergeAsks } = await import("./mergeApprovals");
    readMergeAsks([{ project: "p", id: "t-1" }], Date.now());
    await settle();
    const el = handsAsk("p", "t-1", (text) => [text], document.createElement("ol"), vi.fn())!;
    expect([parts(el).length, el.querySelectorAll("button").length]).toEqual([3, 0]);
  } finally {
    app.state.role = "host";
  }
});

/** The task's real card, opened and read while the Inbox lists the item. */
async function card() {
  const real = await vi.importActual<typeof import("./inboxCard")>("./inboxCard");
  real.openInboxCard({ kind: "task", news: { project: "p", id: "t-1", title: "Launch the site" }, discuss: vi.fn() });
  await settle();
  return { press: () => named("Approve", real.inboxCardOverlay()!)?.click(), text: () => real.inboxCardOverlay()!.textContent };
}
/** Saves wait until let go: kept on the task, or refused. */
function slowSaves() {
  const real = app.call.getMockImplementation()!;
  const held: ((saved: boolean) => void)[] = [];
  app.call.mockImplementation((cmd: string, a: never) => (cmd !== "bead_write" ? real(cmd, a)
    : new Promise((done, fail) => held.push((saved) => (saved ? done(real(cmd, a)) : fail({ kind: "failed", message: "x" }))))));
  return async (saved: boolean) => {
    held.shift()!(saved);
    await settle(); await settle();
  };
}

it.each(["while it saves", "once it is saved", "both"])("posts one approval when the card, opened while the item's is saving, is pressed %s", async (when) => {
  const answer = slowSaves();
  const draw = await inbox();
  named("Approve")!.click();
  await settle();
  const c = await card();
  await draw();
  if (when !== "once it is saved") { c.press(); c.press(); await settle(); }
  await answer(true);
  if (when !== "while it saves") { c.press(); await settle(); }
  await draw();
  expect([app.call.mock.calls.filter(([cmd]) => cmd === "bead_write").length, tellConcierge.mock.calls.length, status()]).toEqual([1, 1, "Approved on the task."]);
  expect(c.text()).toContain("Approved. Posted on the task.");
});

it("says on both that a save they share failed, and either can try again", async () => {
  const answer = slowSaves();
  const draw = await inbox();
  named("Approve")!.click();
  await settle();
  const c = await card();
  c.press();
  await answer(false);
  await draw();
  expect([status(), c.text()]).toEqual(["The approval wasn't saved. Try again.", expect.stringContaining("The approval wasn't saved. Try again.")]);
  c.press();
  await settle();
  await answer(true);
  expect([written().length, c.text()]).toEqual([2, expect.stringContaining("Approved. Posted on the task.")]);
});

it.each([
  ["was approved in another window", [said("Approved. Go ahead.")], 0, "Approved. Posted on the task."],
  ["got a reply", [said("Not now, maybe tomorrow.")], 1, "Approved. Posted on the task."],
  ["was approved and taken back", [said("Approved. Go ahead."), said("Approval withdrawn. Don't go ahead.")], 1, "Approved. Posted on the task."],
  ["asks something else", [said("Unblock: approve buying orchard.example for $900.", "2026-12-18T10:00:00Z")], 0, "What it asks has changed, so nothing was approved. Read it again first."],
])("the card reads the task again before it approves one that %s since", async (_, since, posts, words) => {
  await inbox();
  const c = await card();
  world.comments["p t-1"].push(...since);
  c.press();
  await settle(); await settle();
  expect([written().length, c.text()]).toEqual([posts, expect.stringContaining(words)]);
});
