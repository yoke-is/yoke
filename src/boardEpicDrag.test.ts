// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";
import { beads, room } from "./boardTestFixtures";

afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
});

const host: Project = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
const epic: Bead = { ...beads[0], id: "yoke-e1", title: "Search", issue_type: "epic" };
const kid = (id: string, over: Partial<Bead> = {}): Bead => ({ ...beads[0], id, title: `Task ${id}`, parent: "yoke-e1", ...over });

/** A host's board over a bead store that status writes change, as bd would. */
const board = (all: Bead[], project = host) => {
  const store = all.map((b) => ({ ...b }));
  const writes: { bead: string; kind: string; status?: string; text?: string }[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return store.map((b) => ({ ...b }));
    if (cmd === "bead_write") {
      const w = args!.write as { kind: string; status?: string; text?: string };
      writes.push({ bead: args!.bead as string, ...w });
      const b = store.find((x) => x.id === args!.bead)!;
      if (w.kind === "status") b.status = w.status!;
      return "DROdio";
    }
    return null;
  });
  const tell = vi.fn(async (_text: string) => true);
  const el = boardView(project, call as never, false, tell);
  document.body.append(el);
  return { el, writes, tell };
};

const ptr = (type: string, x: number, y = 0) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
const epicCard = (el: HTMLElement) => el.querySelector<HTMLElement>('.lane .epic-card[data-bead-id="yoke-e1"]');
const laneOf = (el: HTMLElement) => epicCard(el)?.closest<HTMLElement>(".lane")?.dataset.column;
const drag = (el: HTMLElement, column: string) => {
  epicCard(el)!.dispatchEvent(ptr("pointerdown", 0));
  const lane = el.querySelector<HTMLElement>(`.lane[data-column="${column}"]`)!;
  lane.dispatchEvent(ptr("pointermove", 40, 10));
  lane.dispatchEvent(ptr("pointerup", 40, 10));
};
/** The click a drag ends in is swallowed until the next task; a person's next click comes later. */
const press = async (el: HTMLElement, words: string) => {
  await new Promise((r) => setTimeout(r, 0));
  [...el.querySelectorAll<HTMLButtonElement>(".board-prompt button")].find((b) => b.textContent === words)!.click();
};
const toast = (el: HTMLElement) => el.querySelector(".board-toast")?.textContent ?? "";

describe("dragging an epic card between lanes", () => {
  it("is draggable on the host's board and not in a guest's room", async () => {
    const { el } = board([epic, kid("yoke-e1.1")]);
    await vi.waitFor(() => expect(epicCard(el)).not.toBeNull());
    expect(epicCard(el)!.hasAttribute("data-drag")).toBe(true);
    stopBoard();
    const guest = boardView(room, vi.fn(async (cmd: string) => (cmd === "beads_list" ? [epic, kid("yoke-e1.1")] : null)) as never, true);
    await vi.waitFor(() => expect(epicCard(guest)).not.toBeNull());
    expect(epicCard(guest)!.hasAttribute("data-drag")).toBe(false);
  });

  it("from Backlog to In progress: records the start on the epic and asks the Concierge to start it", async () => {
    const { el, writes, tell } = board([epic, kid("yoke-e1.1"), kid("yoke-e1.2")]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("backlog"));
    drag(el, "in_progress");
    await vi.waitFor(() => expect(tell).toHaveBeenCalledWith("Moved yoke-e1 “Search” to In progress on the board. Start its work: pick up its tasks in Backlog."));
    expect(writes).toEqual([
      { bead: "yoke-e1", kind: "status", status: "in_progress" },
      { bead: "yoke-e1", kind: "comment", text: "Moved to In progress by DROdio" },
    ]);
    // Its lane follows its tasks, so the toast says when it will show In progress rather than claiming it does.
    await vi.waitFor(() => expect(toast(el)).toContain("Asked the Concierge to start epic-e1. It shows In progress once one of its tasks starts."));
    expect(el.querySelector(".board-prompt")).toBeNull();
  });

  it("back to Backlog: asks first, naming what stops, and Cancel stops nothing", async () => {
    const { el, writes, tell } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" }), kid("yoke-e1.2")]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    expect(el.querySelector(".board-prompt p")!.textContent).toBe(
      "Move epic-e1 back to Backlog? This stops work on 1 task: task-e1.1 “Task yoke-e1.1” (eng1). It goes back to Backlog, and the Concierge tells its agent to stop.",
    );
    await press(el, "Cancel");
    expect(el.querySelector(".board-prompt")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
  });

  it("back to Backlog, confirmed: each task under way goes to Backlog, the Concierge is told, and Undo restarts them", async () => {
    const { el, writes, tell } = board([
      epic,
      kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" }),
      kid("yoke-e1.2", { status: "in_progress", assignee: "eng2" }),
      kid("yoke-e1.3"),
    ]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    await press(el, "Stop work");
    await vi.waitFor(() => expect(laneOf(el)).toBe("backlog"));
    expect(writes.filter((w) => w.kind === "status")).toEqual([
      { bead: "yoke-e1.1", kind: "status", status: "open" },
      { bead: "yoke-e1.2", kind: "status", status: "open" },
    ]);
    expect(writes).toContainEqual({ bead: "yoke-e1.1", kind: "comment", text: "Moved to Backlog by DROdio: work on epic-e1 stopped" });
    expect(writes).toContainEqual({ bead: "yoke-e1", kind: "comment", text: "Moved to Backlog by DROdio: stopped task-e1.1, task-e1.2" });
    expect(tell).toHaveBeenCalledWith(
      "Moved yoke-e1 “Search” back to Backlog on the board. Stop all work on it: yoke-e1.1 “Task yoke-e1.1” (eng1) and yoke-e1.2 “Task yoke-e1.2” (eng2) are back in Backlog. Tell their agents to stop.",
    );
    await vi.waitFor(() => expect(toast(el)).toContain("Stopped 2 tasks on epic-e1."));
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    expect(writes.filter((w) => w.kind === "status").slice(2)).toEqual([
      { bead: "yoke-e1.1", kind: "status", status: "in_progress" },
      { bead: "yoke-e1.2", kind: "status", status: "in_progress" },
    ]);
  });

  it.each([
    ["blocked", "Can't move epic-e1 to Blocked: its tasks decide when it's Blocked."],
    ["done", "Can't move epic-e1 to Done: its tasks decide when it's Done."],
  ])("is refused onto %s, changing nothing", async (to, says) => {
    const { el, writes, tell } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" })]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, to);
    await vi.waitFor(() => expect(toast(el)).toContain(says));
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
    expect(el.querySelector(".board-prompt")).toBeNull();
  });

  it("is refused out of Blocked, where its tasks hold it", async () => {
    const { el, writes } = board([epic, kid("yoke-e1.1", { labels: ["blocked"] })]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("blocked"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(toast(el)).toContain("Can't move epic-e1 to Backlog: its tasks hold it in Blocked."));
    expect(writes).toEqual([]);
  });
});
