// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";
import type { UrgentView } from "../urgentLogic";

const world = vi.hoisted(() => ({ beads: [] as unknown[], call: vi.fn(), render: vi.fn(), reread: vi.fn(), chip: vi.fn() }));
vi.mock("../app", () => ({ call: world.call, render: world.render, inboxShown: () => true, state: { projects: [] } }));
vi.mock("../chat", () => ({ notedBeads: () => world.beads, loadBeadIds: world.reread, beadTitle: (_: string, id: string) => `Title of ${id}` }));
vi.mock("../role", () => ({ ownProjects: () => [{ id: "p", name: "Orchard", kitchen: { host: "local", name: "p" } }] }));
vi.mock("./beadChip", () => ({ beadChip: (id: string, ...rest: unknown[]) => { world.chip(id, ...rest); return Object.assign(document.createElement("span"), { textContent: id }); } }));

const bead = (id: string, more: Partial<Bead> = {}): Bead => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 0, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...more });
const many = (n: number) => Array.from({ length: n }, (_, i) => bead(`t-${i + 1}`));
const row = (id: string) => ({ id, assignee: null, quiet_since: Date.now() - 2 * 86_400_000 });
const view = (rows: string[], answers: UrgentView["answers"] = []): UrgentView => ({ urgent: 12, rows: rows.map(row), answers });
const settled = () => new Promise((r) => setTimeout(r));
const press = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name)!.click();

beforeEach(() => {
  vi.resetModules();
  world.beads = many(12);
  world.call.mockReset();
  world.render.mockReset();
  world.reread.mockReset();
});

async function shown(first: UrgentView | null) {
  world.call.mockResolvedValueOnce(first);
  const { urgentSection, urgentProjects } = await import("./urgentTasks");
  urgentSection(() => true);
  await settled();
  return { section: () => urgentSection(() => true), count: () => urgentProjects().length };
}

it("lists the quiet tasks with their reasons, and counts the card once", async () => {
  const { section, count } = await shown(view(["t-1", "t-2"]));
  expect(world.call).toHaveBeenCalledWith("urgent_look", { id: "p", beads: many(12).map((b) => b.id) });
  const text = section()!.textContent!;
  expect(text).toContain("12 tasks in Orchard are Urgent. These 2 haven't been edited or commented on for a day or more.");
  expect(text).toContain("Title of t-2Nobody has claimed it; no edit or comment for 2 days");
  expect(count()).toBe(1);
  expect(section()!.querySelector(".inbox-count")!.textContent).toBe("1");
  // Drawing it changes nothing, however often.
  section();
  expect(world.call.mock.calls.map((c) => c[0])).toEqual(["urgent_look"]);
});

it("opens its tasks beside the Inbox, from a row and from an answer it isn't sure of", async () => {
  const { section } = await shown(view(["t-1"], [{ id: 4, kind: "lowered", at: 1, rows: [], tasks: { "t-3": "unsure" } }]));
  world.chip.mockClear();
  section();
  expect(world.chip.mock.calls).toEqual([["t-1", "p", { inInbox: true }], ["t-3", "p", { inInbox: true }]]);
});

it("lowers the tasks the card shows, not one that changed since", async () => {
  const { section, count } = await shown(view(["t-1", "t-2", "t-3"]));
  world.beads = many(12).map((b) => (b.id === "t-2" ? { ...b, assignee: "wren" } : b));
  const after = view([], [{ id: 4, kind: "lowered", at: 1, rows: [], tasks: { "t-1": "lowered", "t-3": "lowered" } }]);
  world.call.mockResolvedValueOnce(after);
  press(section()!, "Lower 2 to High");
  expect(world.call).toHaveBeenLastCalledWith("urgent_lower", { id: "p", beads: ["t-1", "t-3"] });
  expect([...section()!.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
  await settled();
  expect(world.reread).toHaveBeenCalledWith("p");
  expect(section()!.textContent).toContain("You lowered 2 tasks from Urgent to High.");
  expect(count()).toBe(0);
  expect(section()!.querySelector(".inbox-count")).toBeNull();
  world.call.mockResolvedValueOnce(view(["t-1"]));
  press(section()!, "Undo");
  expect(world.call).toHaveBeenLastCalledWith("urgent_undo", { id: "p", answer: 4 });
});

it("keeps one, or all", async () => {
  const { section } = await shown(view(["t-1", "t-2"]));
  world.call.mockResolvedValueOnce(view(["t-2"]));
  press(section()!, "Keep");
  expect(world.call).toHaveBeenLastCalledWith("urgent_keep", { id: "p", beads: ["t-1"] });
  await settled();
  world.call.mockResolvedValueOnce(view([]));
  press(section()!, "Keep it Urgent");
  expect(world.call).toHaveBeenLastCalledWith("urgent_keep", { id: "p", beads: ["t-2"] });
});

it("says a press failed and leaves the list", async () => {
  const { section } = await shown(view(["t-1", "t-2"]));
  world.call.mockRejectedValueOnce({ kind: "failed", message: "bd: exit 1" }).mockResolvedValueOnce(view(["t-1", "t-2"]));
  press(section()!, "Keep all Urgent");
  await settled();
  expect(section()!.querySelector("[role=alert]")!.textContent).toBe("Couldn't save that. Try again. Dismiss");
  expect(world.call).toHaveBeenLastCalledWith("urgent_look", { id: "p", beads: many(12).map((b) => b.id) });
  expect(section()!.textContent).toContain("Lower 2 to High");
  press(section()!, "Dismiss");
  expect(section()!.querySelector("[role=alert]")).toBeNull();
});

it("looks again at a change that couldn't be checked, without calling it failed", async () => {
  const { section } = await shown(view(["t-1"]));
  const said = (o: "unsure" | "lowered") => view([], [{ id: 4, kind: "lowered", at: 1, rows: [], tasks: { "t-1": o } }]);
  world.call.mockResolvedValueOnce(said("unsure"));
  press(section()!, "Lower it to High");
  await settled();
  // A look that fails too doesn't hold up the next.
  world.call.mockRejectedValueOnce({ kind: "timeout", message: "bd" }).mockResolvedValueOnce(said("lowered"));
  expect(section()!.textContent).toContain("Yoke couldn't check whether the last change to these went through, and will look again: t-1");
  expect(section()!.querySelector("[role=alert]")).toBeNull();
  await settled();
  (await import("../urgent")).urgentTasksRead("p");
  await settled();
  expect(section()!.textContent).toContain("You lowered 1 task from Urgent to High.");
});

it("keeps looking while ten are Urgent, so a task's wait isn't cut short", async () => {
  world.beads = many(10);
  world.call.mockResolvedValueOnce(view([]));
  (await import("../urgent")).urgentTasksRead("p");
  expect(world.call).toHaveBeenCalledWith("urgent_look", { id: "p", beads: many(10).map((b) => b.id) });
});

it("takes an answer that isn't a list as no list", async () => {
  const { lookUrgent, urgentIn } = await import("../urgent");
  world.call.mockResolvedValueOnce([]);
  await expect(lookUrgent("p")).resolves.toBeUndefined();
  expect(urgentIn("p").rows).toEqual([]);
});

it("a look that began before a press doesn't put its list back", async () => {
  let late!: (v: UrgentView) => void;
  world.call.mockReturnValueOnce(new Promise((ok) => (late = ok)));
  const { lowerUrgent, lookUrgent, urgentIn } = await import("../urgent");
  void lookUrgent("p");
  world.call.mockResolvedValueOnce(view([]));
  await lowerUrgent("p", ["t-1"]);
  late(view(["t-1"]));
  await settled();
  expect(urgentIn("p").rows).toEqual([]);
});

it("shows nothing for a project with no list, one the filter hides, or ten Urgent tasks", async () => {
  expect((await shown(null)).section()).toBeNull();
  vi.resetModules();
  const { section, count } = await shown(view(["t-1"]));
  expect(section()).not.toBeNull();
  const { urgentSection } = await import("./urgentTasks");
  expect(urgentSection(() => false)).toBeNull();
  world.beads = many(10);
  expect(section()).toBeNull();
  expect(count()).toBe(0);
});
