// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import type { Project } from "./logic";
const room: Project = { id: "r1", name: "Shared project", folder: "", kitchen: { host: "the host's Mac", name: "kitchen" } };
const beads = [{ id: "demo-1", title: "Make the button blue", description: "Brand blue.", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];
afterEach(() => stopBoard());

describe("risk pills", () => {
  it("shows label-backed task risks and the highest open task risk on epics and panels", async () => {
    const epic = { ...beads[0], id: "risk-e", issue_type: "epic", labels: ["risk:very-high"] };
    const task = { ...beads[0], id: "risk-e.1", parent: epic.id, labels: ["risk:medium"] };
    const closed = { ...task, id: "risk-e.2", status: "closed", labels: ["risk:very-high"] };
    const el = boardView(room, vi.fn(async () => [epic, task, closed]) as never, true);
    await vi.waitFor(() => expect(el.querySelector('[data-bead="risk-e.1"] .risk-pill')?.textContent).toBe("Medium"));
    expect(el.querySelector('[data-epic="risk-e"] .risk-pill')?.textContent).toBe("Medium");
    await openBead(task.id);
    expect(el.querySelector(".drawer .risk-pill")?.textContent).toBe("Medium");
    await openBead(epic.id);
    expect(el.querySelector(".drawer .risk-pill")?.textContent).toBe("Medium");
    expect(el.querySelector(".drawer dd.labels")?.textContent ?? "").not.toContain("risk:");
    expect(el.querySelector(".drawer .risk-pill")?.getAttribute("title")).toContain("rated open tasks");
  });
  it("leaves unrated tasks without a risk pill", async () => {
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    expect(el.querySelector(".risk-pill")).toBeNull();
  });
});
