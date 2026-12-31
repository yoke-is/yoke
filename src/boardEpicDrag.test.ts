// @vitest-environment happy-dom
import { onUsed } from "./called";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import type { Bead } from "./boardLogic";
import { beads, room, hostProject as host } from "./boardTestFixtures";
import { setDragCapture } from "./drag/capturePreference";

const counted: string[] = [];
beforeEach(() => onUsed((f) => counted.push(f)));
afterEach(() => {
  onUsed(null);
  counted.length = 0;
  stopBoard();
  document.body.replaceChildren();
});

const epic: Bead = { ...beads[0], id: "yoke-e1", title: "Search", issue_type: "epic" };
const kid = (id: string, over: Partial<Bead> = {}): Bead => ({ ...beads[0], id, title: `Task ${id}`, parent: "yoke-e1", ...over });

/** A host's board over a bead store that status writes change, as bd would. */
const board = (all: Bead[], project = host, failFor: string[] = [], unsureFor: string[] = [], links?: object) => {
  const store = all.map((b) => ({ ...b }));
  const ctl = { failList: false, tellOk: true };
  const writes: { bead: string; kind: string; status?: string; text?: string }[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") {
      if (ctl.failList) throw new Error("bd is out of reach");
      return store.map((b) => ({ ...b }));
    }
    if (cmd === "bead_write") {
      const w = args!.write as { kind: string; status?: string; text?: string };
      if (w.kind === "status" && failFor.includes(args!.bead as string)) throw new Error("bd is busy");
      if (w.kind === "status" && unsureFor.includes(args!.bead as string)) throw { kind: "unconfirmed", message: "not confirmed: unread" };
      writes.push({ bead: args!.bead as string, ...w });
      const b = store.find((x) => x.id === args!.bead)!;
      if (w.kind === "status") b.status = w.status!;
      return "DROdio";
    }
    return null;
  });
  const tell = vi.fn(async (_text: string) => ctl.tellOk);
  const el = boardView(project, call as never, false, tell, undefined, links as never);
  document.body.append(el);
  return { el, writes, tell, store, ctl };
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

  it("with Option held it is left to drag to capture, and moves as usual once that is off", async () => {
    const { el, writes } = board([epic, kid("yoke-e1.1")]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("backlog"));
    const lifted = () => {
      epicCard(el)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, altKey: true, clientX: 0 }));
      window.dispatchEvent(ptr("pointermove", 40, 10));
      const ghost = !!document.querySelector(".card-ghost");
      window.dispatchEvent(ptr("pointerup", 40, 10));
      return ghost;
    };
    expect(lifted()).toBe(false);
    try {
      setDragCapture(false);
      expect(lifted()).toBe(true);
    } finally {
      localStorage.removeItem("yoke.drag-capture");
    }
    expect(writes).toEqual([]);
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
    expect(counted).toEqual(["task_moved"]);
    // Undo takes the start back.
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(tell).toHaveBeenCalledWith("Moved yoke-e1 “Search” back to Backlog on the board before any of its tasks started. Don't start its work."));
    expect(writes.slice(2)).toEqual([
      { bead: "yoke-e1", kind: "status", status: "open" },
      { bead: "yoke-e1", kind: "comment", text: "Moved to Backlog by DROdio: not started yet" },
    ]);
    await vi.waitFor(() => expect(toast(el)).toContain("Moved epic-e1 back to Backlog."));
    expect(counted).toEqual(["task_moved", "task_moved"]);
  });

  // An Admin may have brought theirs, so it says only what the project itself lacks.
  it.each([[true, "Marked epic-e1 started, but this project has no agents of its own to work on it."], [false, "Marked epic-e1 started, but couldn't tell the Concierge."]])("says why nobody was asked to start it (no agents: %s)", async (noAgents, words) => {
    const { el, ctl } = board([epic, kid("yoke-e1.1")], undefined, undefined, undefined, { mentions: () => [], noAgents: () => noAgents });
    ctl.tellOk = false;
    await vi.waitFor(() => expect(laneOf(el)).toBe("backlog"));
    drag(el, "in_progress");
    await vi.waitFor(() => expect(toast(el)).toContain(words));
  });

  it("isn't asked to start twice, and a drag back before any task started takes the start back", async () => {
    const { el, writes, tell } = board([{ ...epic, status: "in_progress" }, kid("yoke-e1.1")]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("backlog"));
    drag(el, "in_progress");
    await vi.waitFor(() => expect(toast(el)).toContain("Can't move epic-e1 to In progress: it's already marked started"));
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
    drag(el, "backlog");
    await vi.waitFor(() => expect(writes).toContainEqual({ bead: "yoke-e1", kind: "status", status: "open" }));
    await vi.waitFor(() => expect(toast(el)).toContain("Moved epic-e1 back to Backlog."));
  });

  it("leaves the start alone on Undo once one of its tasks has started", async () => {
    const { el, writes, tell, store } = board([epic, kid("yoke-e1.1", { assignee: "eng1" })]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("backlog"));
    drag(el, "in_progress");
    await vi.waitFor(() => expect(el.querySelector(".board-toast button")).not.toBeNull());
    store.find((b) => b.id === "yoke-e1.1")!.status = "in_progress";
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(toast(el)).toContain("epic-e1 was left as it is: its work has started"));
    expect(writes.filter((w) => w.kind === "status")).toEqual([{ bead: "yoke-e1", kind: "status", status: "in_progress" }]);
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it("back to Backlog with no Concierge: the question names none", async () => {
    const { el } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "Pat" })], undefined, undefined, undefined, { mentions: () => [], noAgents: () => true });
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    expect(el.querySelector(".board-prompt p")!.textContent).toBe("Move epic-e1 back to Backlog? This stops work on 1 task: task-e1.1 “Task yoke-e1.1” (Pat). It goes back to Backlog.");
    await press(el, "Cancel");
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
    expect(counted).toEqual([]);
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
    expect(counted, "one drag counts once, whatever it writes and tells").toEqual(["task_moved"]);
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    expect(writes.filter((w) => w.kind === "status").slice(2)).toEqual([
      { bead: "yoke-e1.1", kind: "status", status: "in_progress" },
      { bead: "yoke-e1.2", kind: "status", status: "in_progress" },
    ]);
  });

  it("reads the board again on Stop work: a task that finished meanwhile isn't reopened, and a changed list is asked again", async () => {
    const { el, writes, tell, store } = board([
      epic,
      kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" }),
      kid("yoke-e1.2", { status: "in_progress", assignee: "eng2" }),
    ]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    store.find((b) => b.id === "yoke-e1.2")!.status = "closed";
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("The tasks under way changed. Check the list again."));
    expect(writes).toEqual([]);
    expect(el.querySelector(".board-prompt p")!.textContent).toContain("This stops work on 1 task: task-e1.1");
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("Stopped 1 task on epic-e1."));
    expect(writes.filter((w) => w.kind === "status")).toEqual([{ bead: "yoke-e1.1", kind: "status", status: "open" }]);
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it("stops nothing when every listed task finished while the question was open", async () => {
    const { el, writes, tell, store } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" }), kid("yoke-e1.2")]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    store.find((b) => b.id === "yoke-e1.1")!.status = "closed";
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("Nothing to stop on epic-e1 now: none of its tasks is under way, so there's nothing to stop."));
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
  });

  it("says which tasks couldn't be moved, and Undo leaves alone a task that changed since the stop", async () => {
    const { el, writes, store } = board([
      epic,
      kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" }),
      kid("yoke-e1.2", { status: "in_progress", assignee: "eng2" }),
      kid("yoke-e1.3", { status: "in_progress", assignee: "eng3" }),
    ], host, ["yoke-e1.3"]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("Stopped 2 tasks on epic-e1. 1 couldn't be moved."));
    counted.length = 0;
    // Someone else picks task 2 up again before Undo.
    store.find((b) => b.id === "yoke-e1.2")!.assignee = "eng9";
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(toast(el)).toContain("Restarted 1 task on epic-e1. 1 changed since the stop and was left as it is."));
    expect(counted).toEqual(["task_moved"]);
    expect(writes.filter((w) => w.kind === "status" && w.status === "in_progress")).toEqual([{ bead: "yoke-e1.1", kind: "status", status: "in_progress" }]);
  });

  it("counts a task nobody can tell was moved apart from those moved and those not", async () => {
    const under = { status: "in_progress", assignee: "eng1" };
    const maybe: string[] = [];
    const { el, tell } = board([epic, kid("yoke-e1.1", under), kid("yoke-e1.2", under), kid("yoke-e1.3", under)], host, ["yoke-e1.3"], maybe);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    maybe.push("yoke-e1.2");
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("Stopped 1 task on epic-e1. 1 couldn't be moved. Yoke can't tell whether 1 moved, so it didn't tell the Concierge."));
    expect(tell.mock.calls[0][0]).not.toContain("yoke-e1.2");
    maybe.push("yoke-e1.1");
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(toast(el)).toBe("Restarted nothing on epic-e1 for certain. Yoke can't tell whether 1 moved, so it didn't tell the Concierge."));
  });

  it("doesn't say nothing stopped when the one task may have", async () => {
    const { el, tell } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" })], host, [], ["yoke-e1.1"]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toBe("Stopped nothing on epic-e1 for certain. Yoke can't tell whether 1 moved, so it didn't tell the Concierge."));
    expect(tell).not.toHaveBeenCalled();
  });

  it("still counts a task that couldn't be moved when nothing stopped for certain", async () => {
    const under = { status: "in_progress", assignee: "eng1" };
    const { el } = board([epic, kid("yoke-e1.1", under), kid("yoke-e1.2", under)], host, ["yoke-e1.2"], ["yoke-e1.1"]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toBe("Stopped nothing on epic-e1 for certain. 1 couldn't be moved. Yoke can't tell whether 1 moved, so it didn't tell the Concierge."));
  });

  it("stops nothing when the board can't be read again", async () => {
    const { el, writes, tell, ctl } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" })]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    ctl.failList = true;
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("Couldn't read the board, so nothing on epic-e1 was stopped."));
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
  });

  it("says when the Concierge couldn't be told, and Undo that restarts nothing leaves the epic's start off", async () => {
    const { el, writes, store, ctl } = board([{ ...epic, status: "in_progress" }, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" })]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    ctl.tellOk = false;
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    await press(el, "Stop work");
    await vi.waitFor(() => expect(toast(el)).toContain("Stopped 1 task on epic-e1. Couldn't tell the Concierge."));
    expect(writes).toContainEqual({ bead: "yoke-e1", kind: "status", status: "open" });
    store.find((b) => b.id === "yoke-e1.1")!.status = "closed";
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(toast(el)).toContain("Restarted nothing on epic-e1. 1 changed since the stop and was left as it is."));
    expect(writes.filter((w) => w.status === "in_progress")).toEqual([]);
  });

  it("leaves things as they are when the board can't be read for an Undo", async () => {
    const started = board([epic, kid("yoke-e1.1")]);
    await vi.waitFor(() => expect(laneOf(started.el)).toBe("backlog"));
    drag(started.el, "in_progress");
    await vi.waitFor(() => expect(started.el.querySelector(".board-toast button")).not.toBeNull());
    started.ctl.failList = true;
    started.el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(toast(started.el)).toContain("Couldn't read the board, so epic-e1 was left as it is."));
    expect(started.writes.filter((w) => w.kind === "status")).toEqual([{ bead: "yoke-e1", kind: "status", status: "in_progress" }]);
    stopBoard();
    document.body.replaceChildren();

    const stopped = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" })]);
    await vi.waitFor(() => expect(laneOf(stopped.el)).toBe("in_progress"));
    drag(stopped.el, "backlog");
    await vi.waitFor(() => expect(stopped.el.querySelector(".board-prompt")).not.toBeNull());
    await press(stopped.el, "Stop work");
    await vi.waitFor(() => expect(stopped.el.querySelector(".board-toast button")).not.toBeNull());
    stopped.ctl.failList = true;
    stopped.el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(toast(stopped.el)).toContain("Couldn't read the board, so nothing on epic-e1 was restarted."));
    expect(stopped.writes.filter((w) => w.status === "in_progress")).toEqual([]);
  });

  it("closes the question on Escape, stopping nothing", async () => {
    const { el, writes } = board([epic, kid("yoke-e1.1", { status: "in_progress", assignee: "eng1" })]);
    await vi.waitFor(() => expect(laneOf(el)).toBe("in_progress"));
    drag(el, "backlog");
    await vi.waitFor(() => expect(el.querySelector(".board-prompt")).not.toBeNull());
    el.querySelector(".board-prompt")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(el.querySelector(".board-prompt")).toBeNull();
    expect(writes).toEqual([]);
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
