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
    await vi.waitFor(() => expect(el.querySelector('[data-bead="risk-e.1"] .risk-pill')?.textContent).toBe("Medium risk"));
    expect(el.querySelector('[data-epic="risk-e"] .risk-pill')?.textContent).toBe("Medium risk");
    await openBead(task.id);
    expect(el.querySelector(".drawer .risk-pill")?.textContent).toBe("Medium risk");
    await openBead(epic.id);
    expect(el.querySelector(".drawer .risk-pill")?.textContent).toBe("Medium risk");
    expect(el.querySelector(".drawer dd.labels")?.textContent ?? "").not.toContain("risk:");
    expect(el.querySelector(".drawer .risk-pill")?.getAttribute("title")).toContain("rated open tasks");
  });
  it("reads as a risk, sits in the task's details with its priority, and its tooltip gives the host's definition", async () => {
    const task = { ...beads[0], labels: ["risk:high"] };
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [task];
      if (cmd === "bead_show") return { bead: task, comments: [] };
      if (cmd === "get_settings") return { risk_levels: { low: "a", medium: "b", high: "Auth, billing, user data.", very_high: "d" } };
      return null;
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector(".card .risk-pill")?.getAttribute("title")).toBe("High risk: Auth, billing, user data."));
    expect(el.querySelector(".card .risk-pill")?.textContent).toBe("High risk");
    await openBead(task.id);
    const details = el.querySelector('.drawer [data-task-section="details"]')!;
    const risk = details.querySelector(".risk-pill")!;
    expect(risk.textContent).toBe("High risk");
    expect(risk.closest("dd")?.previousElementSibling?.textContent).toBe("Risk");
    expect(el.querySelector(".drawer .task-assignee .risk-pill")).toBeNull();
    expect(call.mock.calls.filter(([cmd]) => cmd === "get_settings")).toHaveLength(1);
  });
  it("gives an epic's chip the definition of its highest open task's level, and asks again after a failed read", async () => {
    const epic = { ...beads[0], id: "risk-e", issue_type: "epic", labels: [] };
    const task = { ...beads[0], id: "risk-e.1", parent: epic.id, labels: ["risk:very-high"] };
    let fail = true;
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [epic, task];
      if (cmd === "bead_show") return { bead: task, comments: [] };
      if (cmd === "get_settings") { if (fail) throw { kind: "failed", message: "busy" }; return { risk_levels: { very_high: "Irreversible." } }; }
      return null;
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector('[data-epic="risk-e"] .risk-pill')?.getAttribute("title")).toBe("Very high risk\nThe highest among its rated open tasks."));
    fail = false;
    await openBead(task.id);
    await vi.waitFor(() => expect(el.querySelector('[data-epic="risk-e"] .risk-pill')?.getAttribute("title")).toBe("Very high risk: Irreversible.\nThe highest among its rated open tasks."));
    await vi.waitFor(() => expect(el.querySelector(".drawer .risk-pill")?.getAttribute("title")).toBe("Very high risk: Irreversible."));
  });
  it("on a guest's board, where the host's settings can't be read, still says it's a risk", async () => {
    const task = { ...beads[0], labels: ["risk:low"] };
    const call = vi.fn(async (_cmd: string) => [task]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card .risk-pill")?.textContent).toBe("Low risk"));
    expect(el.querySelector(".card .risk-pill")?.getAttribute("title")).toBe("Low risk");
    expect(call.mock.calls.some(([cmd]) => cmd === "get_settings")).toBe(false);
  });
  it("leaves unrated tasks without a risk pill", async () => {
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    expect(el.querySelector(".risk-pill")).toBeNull();
  });
});
