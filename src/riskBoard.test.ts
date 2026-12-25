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
    expect(el.querySelector(".drawer .label-chip")?.textContent ?? "").not.toContain("risk:");
    expect(el.querySelector(".drawer .risk-pill")?.getAttribute("title")).toContain("rated open tasks");
  });
  const line = { asks_at: "high", asks_to_deploy: true, low: "Copy.", medium: "Behavior.", high: "Auth, billing, user data.", very_high: "Irreversible." };
  const board = (tasks: object[], risks: () => unknown, guest = false) => {
    const call = vi.fn(async (cmd: string, args?: { bead?: string }) => {
      if (cmd === "beads_list") return tasks;
      if (cmd === "bead_show") return { bead: tasks.find((t) => (t as { id: string }).id === args?.bead), comments: [] };
      return cmd === "risk_line" ? risks() : null;
    });
    return { call, el: boardView({ ...room, folder: guest ? "" : "/work" }, call as never, guest) };
  };
  const pill = (el: HTMLElement, at: string) => el.querySelector<HTMLElement>(`${at} .risk-pill`);

  it("says whether agents go ahead with a task or ask first, with the level's meaning on hover", async () => {
    const { el } = board([{ ...beads[0], id: "r-m", labels: ["risk:medium"] }, { ...beads[0], id: "r-h", labels: ["risk:high"] }, { ...beads[0], id: "r-v", labels: ["risk:very-high"] }], () => line);
    await vi.waitFor(() => expect(pill(el, '[data-bead="r-h"]')?.textContent).toBe("High · Asks first"));
    expect(pill(el, '[data-bead="r-m"]')?.textContent).toBe("Medium · Safe to try");
    expect(pill(el, '[data-bead="r-v"]')?.textContent).toBe("Very high · Asks first");
    expect(pill(el, '[data-bead="r-h"]')?.title).toBe("High risk: Auth, billing, user data.");
    expect(pill(el, '[data-bead="r-h"]')?.getAttribute("aria-label")).toBe("High risk, asks first");
    await openBead("r-h");
    expect(pill(el, ".drawer .task-labels")?.textContent).toBe("High · Asks first");
    expect(el.querySelector(".drawer .task-assignee .risk-pill")).toBeNull();
  });

  it("keeps to the level on an epic and on a finished task", async () => {
    const epic = { ...beads[0], id: "risk-e", issue_type: "epic" };
    const { el } = board([epic, { ...beads[0], id: "risk-e.1", parent: "risk-e", labels: ["risk:very-high"] }, { ...beads[0], id: "done", status: "closed", closed_at: new Date().toISOString(), labels: ["risk:high"] }], () => line);
    await vi.waitFor(() => expect(pill(el, '[data-epic="risk-e"]')?.title).toBe("Very high risk: Irreversible.\nThe highest among its rated open tasks."));
    expect(pill(el, '[data-epic="risk-e"]')?.textContent).toBe("Very high");
    await openBead("done");
    expect(pill(el, ".drawer")?.textContent).toBe("High");
  });

  it.each([[false, "ask you first"], [true, "ask the project owner first"]])("opens what every level means from a ? on the task (guest: %s)", async (guest, asks) => {
    const { el } = board([{ ...beads[0], id: "r-q", labels: ["risk:medium"] }], () => line, guest);
    await vi.waitFor(() => expect(pill(el, ".card")?.textContent).toBe("Medium · Safe to try"));
    await openBead("r-q");
    const levels = () => el.querySelector<HTMLElement>(".drawer .risk-levels")!;
    if (levels().hidden) el.querySelector<HTMLElement>(".drawer .task-labels .term-help")!.click();
    expect(levels().hidden).toBe(false);
    expect(levels().textContent).toContain(`Agents go ahead with work rated below High, and ${asks} from High up. They always ask before a deployment, whatever its risk, and before anything that can't be undone.`);
    expect([...levels().querySelectorAll("span")].map((s) => s.textContent)).toEqual([
      "Low · Safe to try Copy.", "Medium · Safe to try Behavior.", "High · Asks first Auth, billing, user data.", "Very high · Asks first Irreversible.",
    ]);
  });

  it("follows the host's change at the next look, and keeps the line through a failed read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    try {
      let now: () => unknown = () => line;
      const { el, call } = board([{ ...beads[0], id: "r-c", labels: ["risk:medium"] }], () => now());
      const look = async () => {
        const seen = () => call.mock.calls.filter(([cmd]) => cmd === "risk_line").length;
        const before = seen();
        for (let i = 0; i < 40 && seen() === before; i++) await vi.advanceTimersByTimeAsync(1000);
        expect(seen()).toBeGreaterThan(before);
        await vi.advanceTimersByTimeAsync(0);
      };
      await vi.advanceTimersByTimeAsync(50);
      expect(pill(el, ".card")?.textContent).toBe("Medium · Safe to try");
      now = () => { throw { kind: "failed", message: "busy" }; };
      await look();
      expect(pill(el, ".card")?.textContent).toBe("Medium · Safe to try");
      now = () => ({ ...line, asks_at: "medium" });
      await look();
      expect(pill(el, ".card")?.textContent).toBe("Medium · Asks first");
      // The host's saved levels can't be read: nothing is claimed.
      now = () => null;
      await look();
      expect(pill(el, ".card")?.textContent).toBe("Medium");
      expect(pill(el, ".card")?.title).toBe("Medium risk");
    } finally {
      vi.useRealTimers();
    }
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

  it("on a guest's board whose host sends no risk line, still says it's a risk", async () => {
    const task = { ...beads[0], labels: ["risk:low"] };
    const call = vi.fn(async (_cmd: string) => [task]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card .risk-pill")?.textContent).toBe("Low"));
    expect(el.querySelector(".card .risk-pill")?.getAttribute("title")).toBe("Low risk");
    expect(el.querySelector(".card .risk-pill")?.getAttribute("aria-label")).toBe("Low risk");
    expect(call.mock.calls.some(([cmd]) => cmd === "get_settings")).toBe(false);
    await openBead(task.id);
    expect(el.querySelector(".drawer .task-labels .term-help")).toBeNull();
  });
  it("leaves unrated tasks without a risk pill", async () => {
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    expect(el.querySelector(".risk-pill")).toBeNull();
  });
});
