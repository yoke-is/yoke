// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import type { Project } from "./logic";
const room: Project = { id: "r1", name: "Shared project", folder: "", kitchen: { host: "the owner's Mac", name: "kitchen" } };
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
    expect(el.querySelector(".card .risk-pill")?.textContent).toBe("High");
    await openBead(task.id);
    const details = el.querySelector('.drawer [data-task-section="details"]')!;
    const risk = details.querySelector(".risk-pill")!;
    expect(risk.textContent).toBe("High");
    expect(risk.getAttribute("title")).toBe("High risk: Auth, billing, user data.");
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
  it("shows no definition the host's settings couldn't read, and asks again", async () => {
    const task = { ...beads[0], id: "risk-u", labels: ["risk:high"] };
    let unreadable = true;
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [task];
      if (cmd === "bead_show") return { bead: task, comments: [] };
      // The backend answers with factory defaults, and says the saved ones couldn't be read.
      if (cmd === "get_settings") return unreadable
        ? { risk_levels: { low: "x", medium: "x", high: "Factory default.", very_high: "x" }, risk_levels_error: "couldn't read risk-levels.json" }
        : { risk_levels: { low: "x", medium: "x", high: "The owner's own.", very_high: "x" }, risk_levels_error: null };
      return null;
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(call.mock.calls.filter(([cmd]) => cmd === "get_settings")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(el.querySelector('[data-bead="risk-u"] .risk-pill')?.getAttribute("title")).toBe("High risk");
    unreadable = false;
    await openBead(task.id);
    await vi.waitFor(() => expect(el.querySelector(".drawer .risk-pill")?.getAttribute("title")).toBe("High risk: The owner's own."));
  });

  it("shows the risk the task's own read has, when an agent changed it since the last poll", async () => {
    const listed = { ...beads[0], id: "risk-n", labels: ["risk:low"] };
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [listed];
      if (cmd === "bead_show") return { bead: { ...listed, labels: ["risk:high"] }, comments: [] };
      return null;
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector('[data-bead="risk-n"]')).not.toBeNull());
    await openBead(listed.id);
    await vi.waitFor(() => expect(el.querySelector(".drawer .risk-pill")?.textContent).toBe("High"));
  });

  it("on a guest's board, where the host's settings can't be read, still says it's a risk", async () => {
    const task = { ...beads[0], labels: ["risk:low"] };
    const call = vi.fn(async (_cmd: string) => [task]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card .risk-pill")?.textContent).toBe("Low"));
    expect(el.querySelector(".card .risk-pill")?.getAttribute("title")).toBe("Low risk");
    expect(el.querySelector(".card .risk-pill")?.getAttribute("aria-label")).toBe("Low risk");
    expect(call.mock.calls.some(([cmd]) => cmd === "get_settings")).toBe(false);
  });
  it("leaves unrated tasks without a risk pill", async () => {
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    expect(el.querySelector(".risk-pill")).toBeNull();
  });
});
