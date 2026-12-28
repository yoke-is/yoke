// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import { NOT_CLAIMABLE, buildBoard, claimableNow, deferredKey, type Bead } from "./boardLogic";

const bead = (id: string, over: Partial<Bead> = {}): Bead => ({
  id, title: id, description: "", status: "open", issue_type: "task", priority: 2, assignee: null, labels: [],
  parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...over,
});
const tasks = [
  bead("free"),
  bead("also-free", { labels: ["risk:low", "size:S"] }),
  bead("claimed", { assignee: "wren" }),
  bead("held", { status: "in_progress" }),
  bead("very-high", { labels: ["risk:very-high"] }),
  bead("retro", { labels: ["retro"] }),
  bead("access", { labels: ["needs-access"] }),
  bead("needs-you", { labels: ["needs-you"] }),
  bead("human-only", { labels: ["human-only"] }),
  bead("ticket", { labels: ["ticket"] }),
  bead("question", { labels: ["discussion"] }),
  bead("blocked", { status: "blocked" }),
  bead("waits", { dependencies: [{ issue_id: "waits", depends_on_id: "free", type: "blocks" }] as never }),
  bead("epic", { issue_type: "epic" }),
];
const byId = new Map(tasks.map((b) => [b.id, b]));

it("counts only what the claim command may take: open, unheld, unblocked tasks without a hold label", () => {
  const backlog = buildBoard(tasks).columns.backlog.map((b) => b.id);
  // Backlog still holds the claimed, held, very-high, retro and needs-access tasks...
  expect(backlog).toEqual(expect.arrayContaining(["free", "also-free", "claimed", "held", "very-high", "retro", "access"]));
  // ...while needs-you, blocked and waiting tasks sit in Blocked. The epic, with no tasks, is
  // in Backlog too, but it is never claimable.
  expect(backlog).not.toEqual(expect.arrayContaining(["needs-you"]));
  expect(backlog).toContain("epic");
  expect(tasks.filter((b) => claimableNow(b, byId)).map((b) => b.id)).toEqual(["free", "also-free"]);
});

it("never counts an idea as claimable, whatever else it is labelled", () => {
  expect(claimableNow(bead("idea", { labels: ["yoke:idea"] }), byId)).toBe(false);
});

it("leaves out the same labels as the claim command", () => {
  const rust = readFileSync("src-tauri/src/preamble.rs", "utf8");
  const skips = /const PULL_SKIPS: &str =\s*"([^"]+)";/.exec(rust)?.[1];
  expect(skips?.split(",").sort()).toEqual([...NOT_CLAIMABLE].sort());
});

it("keeps a task deferred to a later date in Backlog, but not claimable until then", () => {
  const now = Date.parse("2026-12-18T05:00:00Z");
  const later = bead("later", { defer_until: "2026-12-19T00:00:00Z" });
  const due = bead("due", { defer_until: "2026-12-18T04:00:00Z" });
  const all = new Map([later, due].map((b) => [b.id, b]));
  expect(buildBoard([later, due]).columns.backlog.map((b) => b.id)).toEqual(expect.arrayContaining(["later", "due"]));
  expect(claimableNow(later, all, now)).toBe(false);
  expect(claimableNow(due, all, now)).toBe(true);
  // Once a deferral passes, the key that redraws the Board changes.
  expect(deferredKey([later, due], now)).toBe("later");
  expect(deferredKey([later, due], Date.parse("2026-12-19T00:00:01Z"))).toBe("");
  // A date the Board can't read doesn't hide the task: bd decides, and the count says what it can.
  expect(claimableNow(bead("odd", { defer_until: "soon" }), all, now)).toBe(true);
});

it("never counts a task held until people agree one reading as claimable", () => {
  const held = bead("held-reading", { labels: ["risk:low", "one-reading"] });
  expect(claimableNow(held, new Map([[held.id, held]]))).toBe(false);
});

it("never counts a task under an epic held for one reading as claimable", () => {
  const epic = bead("held-epic", { issue_type: "epic", labels: ["one-reading"] });
  const sub = bead("sub", { issue_type: "epic", parent: "held-epic" });
  const child = bead("child", { parent: "held-epic" });
  const grandchild = bead("grandchild", { parent: "sub" });
  const all = new Map([epic, sub, child, grandchild].map((b) => [b.id, b]));
  expect(claimableNow(child, all)).toBe(false);
  expect(claimableNow(grandchild, all)).toBe(false);
  const free = { ...epic, labels: [] };
  expect(claimableNow(child, new Map([[free.id, free], [child.id, child]]))).toBe(true);
  // The label may sit on a task with child tasks, not only on an epic.
  const parent = bead("held-task", { status: "in_progress", labels: ["one-reading"] });
  const under = bead("under-task", { parent: "held-task" });
  expect(claimableNow(under, new Map([parent, under].map((b) => [b.id, b])))).toBe(false);
});

it("counts a split task's ready children, not the task itself, until they are all closed", () => {
  const split = bead("split"), ready = bead("split.1", { parent: "split" });
  const waiting = bead("split.2", { parent: "split", status: "blocked" });
  const claimable = (...all: Bead[]) => all.filter((b) => claimableNow(b, new Map(all.map((x) => [x.id, x])))).map((b) => b.id);
  expect(claimable(split, ready, waiting)).toEqual(["split.1"]);
  expect(claimable(split, waiting)).toEqual([]);
  expect(claimable(split, { ...ready, status: "closed" })).toEqual(["split"]);
});

it("never counts a task the Board shows in Blocked for its label as claimable", () => {
  const marked = [bead("marked", { labels: ["blocked"] }), bead("stalled", { labels: ["risk:low", "stalled"] })];
  const all = new Map(marked.map((b) => [b.id, b]));
  expect(buildBoard(marked).columns.blocked.map((b) => b.id)).toEqual(["marked", "stalled"]);
  expect(marked.filter((b) => claimableNow(b, all))).toEqual([]);
});

it("counts a blank assignee as nobody, and a task whose blocker closed as free", () => {
  const done = bead("done", { status: "closed" });
  const waited = bead("waited", { dependencies: [{ issue_id: "waited", depends_on_id: "done", type: "blocks" }] as never });
  const blank = bead("blank", { assignee: "  " });
  const all = new Map([done, waited, blank].map((b) => [b.id, b]));
  expect(claimableNow(waited, all)).toBe(true);
  expect(claimableNow(blank, all)).toBe(true);
});

afterEach(() => { stopBoard(); document.body.replaceChildren(); });

it("shows how many Backlog tasks an agent may claim now beside the Backlog count", async () => {
  const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? tasks : null));
  const el = boardView(project as never, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-column="backlog"] .card')).not.toBeNull());
  const lane = el.querySelector('[data-column="backlog"]')!;
  // Its tooltip names support tickets, which the count leaves out.
  expect(lane.querySelector<HTMLElement>(".lane-claimable")?.title).toContain("with no open child task, not a support ticket, and not kept for you");
  // Ten tasks, and the epic with no tasks yet, which the claimable count leaves out.
  expect(lane.querySelector("h3 span")?.textContent).toBe("1 epic, 10 tasks");
  const claimable = lane.querySelector(".lane-claimable")!;
  expect(claimable.textContent).toBe("2 claimable now");
  expect(claimable.getAttribute("title")).toContain("not held, waiting on no open task");
  expect(el.querySelectorAll(".lane-claimable")).toHaveLength(1);
});

it("says so when no Backlog task can be claimed", async () => {
  const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
  const held = [bead("claimed", { assignee: "wren" }), bead("very-high", { labels: ["risk:very-high"] })];
  const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? held : null));
  const el = boardView(project as never, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-column="backlog"] .card')).not.toBeNull());
  expect(el.querySelector('[data-column="backlog"] h3 span')?.textContent).toBe("2");
  expect(el.querySelector('[data-column="backlog"] .lane-claimable')?.textContent).toBe("0 claimable now");
});

// bd refuses an epic that depends on a task ("epics can only block other epics"); an epic that
// depends on an open epic drops its tasks from bd ready until that epic closes (checked on bd 1.2.2).
it("doesn't count a task whose epic waits on an open epic: bd's ready list leaves it out", () => {
  const gate = bead("gate", { issue_type: "epic" });
  const epic = bead("epic-w", { issue_type: "epic", dependencies: [{ issue_id: "epic-w", depends_on_id: "gate", type: "blocks" }] as never });
  const child = bead("epic-w.1", { parent: "epic-w" });
  const all = new Map([gate, epic, child].map((b) => [b.id, b]));
  expect(claimableNow(child, all)).toBe(false);
  expect(claimableNow({ ...epic, issue_type: "epic" }, all)).toBe(false);
  // Once what the epic waits on closes, its task is free again.
  all.set("gate", { ...gate, status: "closed" });
  expect(claimableNow(child, all)).toBe(true);
});
