import { describe, expect, it } from "vitest";
import { beadMark, lightCounts, pillDot, type Bead } from "./boardLogic";
import { agentColor, statusLight } from "./agentLogic";
const task = (id: string, fields: Partial<Bead> = {}): Bead => ({ id, title: id, status: "open", issue_type: "task", priority: 1, labels: [], description: "", assignee: null, parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...fields });
describe("human attention versus waiting", () => {
  it("counts only live labelled tasks, excluding dependency blocks and epic labels", () => {
    const beads = [task("human", { labels: ["needs-you"] }), task("waiting", { status: "blocked" }), task("done", { status: "closed", labels: ["needs-you"] }), task("epic", { issue_type: "epic", labels: ["needs-you"] })];
    expect(lightCounts(beads).needsYou).toBe(1);
  });
  it("makes human tasks red even if in progress, and dependency waits amber", () => {
    expect(pillDot("blocked")).toBe("var(--warn, #e07b00)");
    expect(pillDot("in_progress", true)).toBe("var(--bad, #a61b1b)");
    expect(pillDot("blocked", true)).toBe("var(--bad, #a61b1b)");
  });
  it("rolls human attention up ahead of waiting siblings", () => {
    const epic = task("epic", { issue_type: "epic" });
    const beads = [epic, task("waiting", { parent: "epic", status: "blocked" }), task("human", { parent: "epic", labels: ["needs-you"] })];
    expect(beadMark(epic, beads, new Map(beads.map(b => [b.id, b]))).color).toBe("var(--bad, #a61b1b)");
    const waiting = beads.slice(0, 2);
    expect(beadMark(epic, waiting, new Map(waiting.map(b => [b.id, b]))).color).toBe("var(--warn, #e07b00)");
  });
  it("colors agents by their task instead of calling every hold human-only", () => {
    const a = { state: "busy", blocked: { reason: "Waiting for CI" } };
    expect(agentColor(a, { column: "blocked" })).toBe("amber");
    expect(agentColor(a, { needsYou: true })).toBe("red");
    expect(agentColor({ state: "busy", blocked: null }, { needsYou: true })).toBe("red");
    expect(statusLight([a], null, { blockedTasks: 3, needsYou: 0 })?.color).toBe("amber");
    expect(statusLight([a], null, { blockedTasks: 3, needsYou: 1 })?.color).toBe("red");
  });
});

it("keeps an epic-only label out of task attention and preserves human count while unreachable", () => {
  const epic = task("e", { issue_type: "epic", labels: ["needs-you"] });
  expect(beadMark(epic, [epic], new Map([[epic.id, epic]])).color).toBe("var(--idle, #a8a69f)");
  expect(statusLight(null, "imac", { needsYou: 1 })).toEqual({ color: "red", why: "1 task needs you; Can't reach imac" });
});

it("keeps dependency reasons alongside an unlabelled question", () => {
  const light = statusLight([{ state: "busy", blocked: null }], null, { blockedTasks: 2, waiting: ["Bea"] });
  expect(light?.color).toBe("amber");
  expect(light?.why).toContain("2 tasks are blocked");
  expect(light?.why).toContain("Bea is waiting on you");
});

it("classifies a needs-you dependency block once, separately from nonhuman waits", () => {
  const beads = [task("base"), task("human", { labels: ["needs-you"], dependencies: [{ depends_on_id: "base", type: "blocks" }] }), task("ci", { dependencies: [{ depends_on_id: "base", type: "blocks" }] })];
  expect(lightCounts(beads)).toEqual({ blocked: 2, waiting: 1, needsYou: 1, inProgress: 0 });
});
