// @vitest-environment happy-dom
import { onUsed } from "./called";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { type Bead } from "./boardLogic";
import { readContext } from "./context";
import type { Project } from "./logic";
import { room, beads } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("an epic's detail header", () => {
  it("uses the epic mark and epic alias instead of a status dot", async () => {
    const epic = { ...beads[0], id: "yoke-kuok", issue_type: "epic" };
    const call = vi.fn(async () => [epic]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    await openBead(epic.id);
    const pill = el.querySelector<HTMLElement>(".drawer-head .chip")!;
    expect(pill.querySelector(".pill-id")?.textContent).toBe("epic-kuok");
    expect(pill.querySelector("svg.epic-mark")).not.toBeNull();
    expect(pill.hasAttribute("data-epic-pill")).toBe(true);
    expect(pill.title).toContain("yoke-kuok · Epic");
  });
});

describe("an epic header before its board list arrives", () => {
  it("keeps the loading view until child tasks are known, then renders the epic mark", async () => {
    const epic = { ...beads[0], id: "yoke-e", issue_type: "epic" };
    const child = { ...beads[0], id: "yoke-e.1", parent: epic.id, labels: ["blocked"] };
    let give!: (value: unknown) => void;
    const list = new Promise((resolve) => { give = resolve; });
    const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? list : { bead: epic, comments: [] });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await openBead(epic.id);
    expect(el.textContent).toContain("Loading tasks…");
    expect(el.querySelector(".drawer-head .chip")).toBeNull();
    give([epic, child]);
    await vi.waitFor(() => expect(el.querySelector<HTMLElement>(".drawer-head .chip")!.title).toContain("blocked"));
  });
});

describe("the board's layout", () => {
  const epic = { ...beads[0], id: "e-1", title: "Voice", issue_type: "epic" };
  const kids = [
    { ...beads[0], id: "e-1.1", parent: "e-1", status: "closed" },
    { ...beads[0], id: "e-1.2", parent: "e-1", status: "closed" },
    { ...beads[0], id: "e-1.3", parent: "e-1", status: "in_progress", assignee: "eng1" },
  ];

  it("puts a ? in each lane's heading, asking about the whole of it", async () => {
    const el = boardView(room, vi.fn(async () => [epic, ...kids, beads[0]]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    const asks = [...el.querySelectorAll<HTMLButtonElement>("h3 > button.help-ask")];
    expect(asks.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Ask about the Backlog lane", "Ask about the Blocked lane", "Ask about the In progress lane", "Ask about the Done lane",
    ]);
    expect(asks.map((b) => b.closest(".help-ask-host")!.matches("section.lane"))).toEqual(asks.map(() => true));
    expect([...el.querySelectorAll(".lane h3")].map((h) => h.textContent), "the ? adds nothing to the heading's words").toEqual(
      [...el.querySelectorAll(".lane h3")].map((h) => `${h.firstChild!.textContent}${h.querySelector("span")!.textContent}`));
  });

  it("has no Epics column: an epic sits in the lane its tasks put it in, and a click hides no task", async () => {
    const el = boardView(room, vi.fn(async () => [epic, ...kids, beads[0]]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    const main = el.querySelector(".board-main")!;
    expect([...main.children].map((c) => c.className)).toEqual(["lanes"]);
    expect(el.querySelector(".epics")).toBeNull();
    // No filter row over them: the filters are buttons beside the Board tab.
    expect(el.querySelector(".board-main")!.previousElementSibling).toBeNull();
    expect([...el.querySelectorAll(".lane h3")].map((h) => h.firstChild!.textContent)).toEqual(["Backlog", "Blocked", "In progress", "Done"]);
    // One of its tasks is under way, so the epic is In progress.
    const card = el.querySelector<HTMLElement>('.epic-card[data-epic="e-1"]')!;
    expect(card.closest<HTMLElement>(".lane")!.dataset.column).toBe("in_progress");
    card.click();
    expect([...el.querySelectorAll(".card")].map((c) => c.getAttribute("data-bead-id")).sort()).toEqual(["demo-1", "e-1", "e-1.1", "e-1.2", "e-1.3"]);
  });

  it("tells an agent each epic's counts, and none while the host's snapshot leaves tasks out", async () => {
    const held = { ...beads[0], id: "e-1.4", parent: "e-1", labels: ["blocked"] };
    const empty = { ...epic, id: "e-2", title: "Later" };
    let leftOut = false;
    const links = { mentions: () => [], show: () => {}, tasksLeftOut: () => leftOut };
    const el = boardView(room, vi.fn(async () => [epic, ...kids, held, empty]) as never, true, undefined, undefined, links as never);
    const told = () => ["e-1", "e-2"].map((id) => readContext(el.querySelector(`[data-epic="${id}"]`)!));
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    expect(told()).toEqual([
      { kind: "epic", id: "e-1", title: "Voice", done: 2, total: 4, blocked: 1 },
      { kind: "epic", id: "e-2", title: "Later", done: 0, total: 0, blocked: 0 },
    ]);
    // A new task that didn't fit changes no card here, only how many were left out.
    leftOut = true;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(told()).toEqual([{ kind: "epic", id: "e-1", title: "Voice" }, { kind: "epic", id: "e-2", title: "Later" }]));
  });

  it.each([false, true])("counts an epic's tasks on its card and in its panel, but not while tasks were left out: %s", async (leftOut) => {
    const held = { ...beads[0], id: "e-1.4", parent: "e-1", labels: ["blocked"] };
    const empty = { ...epic, id: "e-2" };
    const links = { mentions: () => [], show: () => {}, tasksLeftOut: () => leftOut };
    const el = boardView(room, vi.fn(async () => [epic, ...kids, held, empty]) as never, true, undefined, undefined, links as never);
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    const lines = [...el.querySelectorAll(".epic-card")].map((c) => [c.getAttribute("data-epic"), c.querySelector(".line")!.textContent]).sort();
    expect(lines).toEqual(leftOut
      ? [["e-1", "Some tasks may not be shown"], ["e-2", "Some tasks may not be shown"]]
      : [["e-1", "2 of 4 done, 1 blocked · 2/4"], ["e-2", "No tasks yet · 0/0"]]);
    expect(el.querySelector<HTMLElement>('[data-epic="e-1"] .bead-pill')!.title).toContain(leftOut ? "Epic, some tasks may not be shown" : "Epic, 1 blocked");
    await openBead("e-1");
    const drawer = el.querySelector(".drawer")!;
    expect([...drawer.querySelectorAll(".col-name")].map((c) => c.textContent)).toEqual(leftOut ? ["Backlog", "Blocked", "In progress", "Done"] : ["Backlog 0", "Blocked 1", "In progress 1", "Done 2"]);
    expect(drawer.textContent!.includes("Some tasks may not be shown.")).toBe(leftOut);
  });

  it("tells an agent the epic of a task by its id when the epic wasn't sent", async () => {
    const el = boardView(room, vi.fn(async () => [kids[2], beads[0]]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    expect(["e-1.3", "demo-1"].map((id) => readContext(el.querySelector(`[data-bead-id="${id}"]`)!))).toMatchObject([{ epic: "e-1" }, { epic: null }]);
  });

  it("puts a task card's pill first, then what it waits on, then its title", async () => {
    const blocked = { ...beads[0], id: "e-1.4", title: "Ship it", parent: "e-1", labels: ["blocked"] };
    const el = boardView(room, vi.fn(async () => [epic, blocked]) as never, true);
    await vi.waitFor(() => expect(el.querySelector('.card[data-bead-id="e-1.4"]')).not.toBeNull());
    const card = el.querySelector('.card[data-bead-id="e-1.4"]')!;
    expect([...card.children].map((c) => c.className)).toEqual(["s", "why", "t"]);
  });

  it("marks an epic as one and draws its mini board, a placeholder for each empty column", async () => {
    const el = boardView(room, vi.fn(async () => [epic, ...kids]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    const card = el.querySelector(".epic-card")!;
    // Its #N, that it's an epic, its pill row, its title, its tasks' mini board, then the line and its status.
    expect([...card.children].map((c) => c.className)).toEqual(["rank", "epic-kind", "s", "t", "epic-board", "epic-foot"]);
    expect(card.querySelector(".epic-kind")!.textContent).toBe("EPIC");
    const status = card.querySelector<HTMLElement>(".epic-status")!;
    expect([status.textContent, status.style.getPropertyValue("--dot")]).toEqual(["In progress", "var(--ok, #2a8f52)"]);
    const pill = card.querySelector<HTMLElement>(".s .task-id-pill")!;
    expect(pill.querySelector(".pill-id")!.textContent).toBe("epic-1");
    // Its layered icon in its status colour: a task under way, so on track.
    const mark = pill.querySelector<SVGElement>("svg.epic-mark")!;
    expect(mark.style.color).toBe("var(--ok, #2a8f52)");
    expect(pill.title).toContain("Epic, on track");
    // A column per status, side by side; a bar per task stacked in it, a placeholder when empty.
    const cols = [...card.querySelectorAll(".epic-board .status-col")].map((g) => [g.className, g.querySelectorAll(".task-bar").length, g.querySelectorAll("i.no-tasks").length]);
    expect(cols).toEqual([
      ["status-col col-backlog", 0, 1],
      ["status-col col-blocked", 0, 1],
      ["status-col col-in_progress", 1, 0],
      ["status-col col-done", 2, 0],
    ]);
    expect(card.querySelector<HTMLElement>(".col-done .task-bar")!.title).toBe("e-1.1: Make the button blue");
    // Its drawing is hidden from assistive tech, whose way in is the panel the card opens.
    expect(card.querySelector(".epic-board")!.getAttribute("aria-hidden")).toBe("true");
    expect(card.textContent).toContain("2 of 3 done");
  });

  it.each([
    ["the epic itself needs you", ["needs-you"], [], "var(--bad, #a61b1b)"],
    ["one of its tasks needs you", [], ["needs-you"], "var(--bad, #a61b1b)"],
    ["a task is only blocked", [], ["blocked"], "var(--warn-mark, #b05e00)"],
  ])("colours the status badge for what holds the epic: %s", async (_, own, task, dot) => {
    const held = { ...beads[0], id: "e-1.4", parent: "e-1", labels: task };
    const el = boardView(room, vi.fn(async () => [{ ...epic, labels: own }, held]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic-status")).not.toBeNull());
    const badge = el.querySelector<HTMLElement>(".epic-status")!;
    expect([badge.textContent, badge.style.getPropertyValue("--dot")]).toEqual(["Blocked", dot]);
  });

  it("opens a task from its bar on the epic's card, not the epic", async () => {
    const show = vi.fn(async (cmd: string, args?: { bead?: string }) =>
      cmd === "beads_list" ? [epic, ...kids] : cmd === "bead_show" ? { bead: [epic, ...kids].find((b) => b.id === args!.bead), comments: [] } : null,
    );
    const el = boardView({ ...room, folder: "/work" }, show as never, false);
    await vi.waitFor(() => expect(el.querySelector(".epic-card .task-bar")).not.toBeNull());
    el.querySelector<HTMLElement>('.epic-card .col-in_progress .task-bar')!.click();
    await vi.waitFor(() => expect(el.querySelector(".drawer .chip")?.querySelector(".pill-id")?.textContent).toBe("task-1.3"));
  });

  it("draws the epic's mini board in its panel between its description and its chat; a pill opens its task", async () => {
    const all = [epic, ...kids.map((b) => ({ ...b, labels: [...b.labels, "size:S"] }))];
    const call = vi.fn(async (cmd: string, args?: { bead?: string }) =>
      cmd === "beads_list" ? all : cmd === "bead_show" ? { bead: all.find((b) => b.id === args!.bead), comments: [] } : null,
    );
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector(".epic-card")).not.toBeNull());
    el.querySelector<HTMLElement>(".epic-card")!.click();
    const panel = () => el.querySelector<HTMLElement>(".drawer")!;
    await vi.waitFor(() => expect(panel()?.querySelector(".epic-board")).not.toBeNull());
    const board = panel().querySelector(".epic-board")!;
    expect([...board.querySelectorAll(".col-name")].map((n) => n.textContent)).toEqual(["Backlog 0", "Blocked 0", "In progress 1", "Done 2"]);
    const description = panel().querySelector('[data-task-section="description"]')!;
    const discussion = panel().querySelector('[data-task-section="discussion"]')!;
    expect(description).not.toBeNull(); expect(discussion).not.toBeNull();
    expect(description.compareDocumentPosition(board) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(board.compareDocumentPosition(discussion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const pill = board.querySelector<HTMLElement>(".col-done .task-id-pill")!;
    expect(board.querySelectorAll(".task-id-pill")).toHaveLength(3);
    // A column's pills stack in one grid that sizes them all to the widest; an empty column has none.
    for (const col of board.querySelectorAll(".status-col")) {
      const pills = col.querySelectorAll(".task-id-pill").length;
      expect(col.querySelectorAll(":scope > .pills")).toHaveLength(pills ? 1 : 0);
      expect(col.querySelectorAll(":scope > .pills > .task-id-pill")).toHaveLength(pills);
    }
    expect(pill.textContent).toContain("task-1.1");
    expect(pill.title).toContain("Make the button blue");
    expect(pill.querySelector(".pill-size")?.textContent).toBe("S");
    expect(pill.querySelector(".dot")).not.toBeNull();
    expect(pill.querySelector(".prio")).not.toBeNull();
    const bar = pill.querySelector<HTMLButtonElement>("button.pill-open")!;
    expect(bar.getAttribute("aria-label")).toContain("task-1.1 · Open on the board");
    expect(bar.getAttribute("aria-label")).toContain("Done");
    bar.click();
    await vi.waitFor(() => expect(panel().querySelector(".chip")?.querySelector(".pill-id")?.textContent).toBe("task-1.1"));
    // A task's panel has no mini board.
    expect(panel().querySelector(".epic-board")).toBeNull();
  });

  it("writes the column headings and counts in black", async () => {
    const { readFileSync } = await import("node:fs");
    const style = document.createElement("style");
    style.textContent = [":root { --ink: #15140f; }", readFileSync(`${__dirname}/board.css`, "utf8")].join("\n");
    document.head.append(style);
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".lane h3")).not.toBeNull());
    const heading = el.querySelector<HTMLElement>(".lane h3")!;
    expect([getComputedStyle(heading).color, getComputedStyle(heading.querySelector("span")!).color]).toEqual(["#15140f", "#15140f"]);
    style.remove();
    el.remove();
  });
});

describe("epic rank", () => {
  const proj: Project = { id: "rk", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
  const epic = (id: string, rank: number | null, over: Partial<Bead> = {}): Bead => ({ ...beads[0], id, title: `Epic ${id}`, issue_type: "epic", rank, ...over });
  /** A fake `bd` that stores each rank write, as `--set-metadata rank=N` would. */
  const setup = (all: Bead[], room = false) => {
    const store = all.map((b) => ({ ...b }));
    const writes: { bead: string; rank: number | null }[] = [];
    const ctl: { failList: boolean; hold?: Promise<void> } = { failList: false };
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") {
        if (ctl.failList) throw { kind: "failed", message: "bd list: locked" };
        const now = store.map((b) => ({ ...b }));
        if (ctl.hold) await ctl.hold;
        return now;
      }
      if (cmd === "bead_write") {
        const w = args!.write as { kind: string; rank: number | null };
        if (w.kind !== "rank") throw new Error(w.kind);
        writes.push({ bead: String(args!.bead), rank: w.rank });
        store.find((b) => b.id === args!.bead)!.rank = w.rank;
        return "DROdio";
      }
      throw new Error(cmd);
    });
    const el = boardView(room ? { ...proj, folder: "" } : proj, call as never, room);
    document.body.append(el);
    return { el, writes, store, ctl };
  };
  const order = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(".lane .epic-card")].map((e) => `${e.querySelector(".rank")?.textContent} ${e.dataset.epic}`);

  afterEach(() => document.body.replaceChildren());

  it("shows #1…#N down the lane in rank order, unranked epics after", async () => {
    const { el } = setup([epic("e-c", null), epic("e-b", 2), epic("e-a", 1)]);
    await vi.waitFor(() => expect(order(el)).toEqual(["#1 e-a", "#2 e-b", "#3 e-c"]));
  });

  it("moves an epic picked from the badge's menu and stores only the ranks that change", async () => {
    const { el, writes, store } = setup([epic("e-a", 1), epic("e-b", 2), epic("e-c", null), epic("e-d", 4)]);
    await vi.waitFor(() => expect(order(el)).toHaveLength(4));
    el.querySelector<HTMLElement>('[data-epic="e-c"] .rank')!.click();
    const menu = el.querySelector<HTMLElement>(".rank-menu")!;
    expect([...menu.querySelectorAll("button b")].map((b) => b.textContent)).toEqual(["#1", "#2", "#3", "#4"]);
    expect(menu.querySelector("[aria-checked=true]")?.textContent).toBe("#4");
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    // Picking a rank must not also open the epic's panel.
    menu.querySelectorAll("button")[0].click();
    expect(el.querySelector(".rank-menu")).toBeNull();
    expect(order(el)).toEqual(["#1 e-c", "#2 e-a", "#3 e-b", "#4 e-d"]);
    await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("to #1"));
    expect(writes).toEqual([
      { bead: "e-c", rank: 1 },
      { bead: "e-a", rank: 2 },
      { bead: "e-b", rank: 3 },
    ]);
    expect(el.querySelector(".drawer")).toBeNull();
    expect(counted).toEqual(["task_moved"]);
    // Undo puts back each rank, clearing the one that had none.
    writes.length = 0;
    el.querySelector<HTMLElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    expect(writes).toEqual([
      { bead: "e-c", rank: null },
      { bead: "e-a", rank: 1 },
      { bead: "e-b", rank: 2 },
    ]);
    await vi.waitFor(() => expect(order(el)).toEqual(["#1 e-a", "#2 e-b", "#3 e-d", "#4 e-c"]));
    expect(store.map((b) => b.rank)).toEqual([1, 2, null, 4]);
    expect(counted).toEqual(["task_moved", "task_moved"]);
  });

  /** Moves e-c to the top of three ranked epics; the toast's Undo is then on offer. */
  async function movedToTop() {
    const b = setup([epic("e-a", 1), epic("e-b", 2), epic("e-c", 3)]);
    await vi.waitFor(() => expect(order(b.el)).toEqual(["#1 e-a", "#2 e-b", "#3 e-c"]));
    b.el.querySelector<HTMLElement>('[data-epic="e-c"] .rank')!.click();
    b.el.querySelector<HTMLElement>(".rank-menu button")!.click();
    await vi.waitFor(() => expect(b.el.querySelector(".board-toast")?.textContent).toContain("to #1"));
    expect(b.store.map((x) => x.rank)).toEqual([2, 3, 1]);
    b.writes.length = 0;
    return { ...b, undo: () => b.el.querySelector<HTMLElement>(".board-toast button")!.click(), toast: () => b.el.querySelector(".board-toast")?.textContent };
  }

  it("Undo leaves alone an epic whose rank changed since the move, and says so", async () => {
    const { store, writes, undo, toast } = await movedToTop();
    // Someone else ranks e-b before Undo.
    store.find((b) => b.id === "e-b")!.rank = 9;
    undo();
    // The fake bd answers at once, so every write has landed a turn after the first two.
    await vi.waitFor(() => expect(writes.length).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r));
    expect(store.map((b) => b.rank)).toEqual([1, 9, 3]);
    expect(writes).toEqual([{ bead: "e-c", rank: 3 }, { bead: "e-a", rank: 1 }]);
    await vi.waitFor(() => expect(toast()).toContain("Put back the rank of 2 epics. 1 changed since the move and was left as it is."));
  });

  it("Undo writes nothing when every rank changed since the move", async () => {
    const { store, writes, undo, toast } = await movedToTop();
    store.forEach((b, i) => { b.rank = 7 + i; });
    undo();
    await vi.waitFor(() => expect(toast()).toContain("Put back no ranks. 3 changed since the move and were left as they are."));
    expect(writes).toEqual([]);
  });

  it("Undo waits for a move still being stored, and leaves what that move set", async () => {
    const { el, store, writes, undo, toast } = await movedToTop();
    el.querySelector<HTMLElement>('[data-epic="e-b"] .rank')!.click();
    el.querySelector<HTMLElement>(".rank-menu button")!.click();
    undo();
    // The Undo is spent at once, so it can't be pressed twice.
    expect(el.querySelector(".board-toast")).toBeNull();
    await vi.waitFor(() => expect(toast()).toContain("Put back no ranks. 3 changed since the move"));
    expect(writes).toEqual([{ bead: "e-b", rank: 1 }, { bead: "e-c", rank: 2 }, { bead: "e-a", rank: 3 }]);
    expect(store.map((b) => b.rank)).toEqual([3, 1, 2]);
  });

  it.each([
    { again: "works", says: "Put back no ranks. 3 changed since the move and were left as they are." },
    { again: "fails", says: "Couldn't read the board, so the epics' order was left as it is." },
  ])("Undo leaves a move made while it was reading, when reading again $again", async ({ again, says }) => {
    const { el, ctl, store, writes, undo, toast } = await movedToTop();
    let release!: () => void;
    ctl.hold = new Promise((r) => { release = r; });
    undo();
    // Undo's read has the ranks from before this move, and hasn't come back yet.
    await new Promise((r) => setTimeout(r));
    el.querySelector<HTMLElement>('[data-epic="e-b"] .rank')!.click();
    el.querySelector<HTMLElement>(".rank-menu button")!.click();
    await vi.waitFor(() => expect(toast()).toContain("Moved “Epic e-b” to #1."));
    ctl.failList = again === "fails";
    release();
    await new Promise((r) => setTimeout(r));
    expect(store.map((b) => b.rank)).toEqual([3, 1, 2]);
    expect(writes).toEqual([{ bead: "e-b", rank: 1 }, { bead: "e-c", rank: 2 }, { bead: "e-a", rank: 3 }]);
    await vi.waitFor(() => expect(toast()).toContain(says));
  });

  it("Undo writes nothing when the board can't be read again", async () => {
    const { ctl, writes, undo, toast } = await movedToTop();
    ctl.failList = true;
    undo();
    await vi.waitFor(() => expect(toast()).toContain("Couldn't read the board, so the epics' order was left as it is."));
    expect(writes).toEqual([]);
  });

  it("stores two quick moves in order, and puts back a batch that fails partway", async () => {
    const store = [epic("e-a", 1), epic("e-b", 2), epic("e-c", 3)];
    const log: string[] = [];
    let failOn = "";
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") return store.map((b) => ({ ...b }));
      const w = args!.write as { rank: number | null };
      // Each write takes a while, so a second move arrives while the first is being stored.
      await new Promise((r) => setTimeout(r, 5));
      if (`${args!.bead}=${w.rank}` === failOn) throw { kind: "failed", message: "bd update: locked" };
      log.push(`${args!.bead}=${w.rank}`);
      store.find((b) => b.id === args!.bead)!.rank = w.rank;
      return "DROdio";
    });
    const el = boardView(proj, call as never, false);
    document.body.append(el);
    await vi.waitFor(() => expect(order(el)).toHaveLength(3));
    const pick = (id: string, n: number) => {
      el.querySelector<HTMLElement>(`[data-epic="${id}"] .rank`)!.click();
      el.querySelectorAll<HTMLElement>(".rank-menu button")[n].click();
    };
    pick("e-c", 0);
    pick("e-a", 0);
    expect(order(el)).toEqual(["#1 e-a", "#2 e-c", "#3 e-b"]);
    await vi.waitFor(() => expect(store.map((b) => `${b.id}=${b.rank}`)).toEqual(["e-a=1", "e-b=3", "e-c=2"]));
    expect(log).toEqual(["e-c=1", "e-a=2", "e-b=3", "e-a=1", "e-c=2"]);
    // Moving e-b up: its write lands, e-a's fails, so both are put back; the move queued
    // behind it assumed it landed and is dropped. Nothing is left half done.
    log.length = 0;
    failOn = "e-a=2";
    pick("e-b", 0);
    pick("e-c", 0);
    await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Couldn't change epic-a"));
    await vi.waitFor(() => expect(order(el)).toEqual(["#1 e-a", "#2 e-c", "#3 e-b"]));
    expect(log).toEqual(["e-b=1", "e-a=1", "e-b=3"]);
    expect(store.map((b) => `${b.id}=${b.rank}`)).toEqual(["e-a=1", "e-b=3", "e-c=2"]);
    // The queue isn't stuck: the next move is stored.
    failOn = "";
    log.length = 0;
    pick("e-b", 0);
    await vi.waitFor(() => expect(store.map((b) => `${b.id}=${b.rank}`)).toEqual(["e-a=2", "e-b=1", "e-c=3"]));
  });

  it("shows an epic holding an open P0 first and keeps its #N; the menu lists places in rank order", async () => {
    const urgent = { ...beads[0], id: "t-0", title: "Fix the outage", priority: 0, parent: "e-c" };
    const { el } = setup([epic("e-a", 1), epic("e-b", 2), epic("e-c", 3), urgent]);
    await vi.waitFor(() => expect(order(el)).toHaveLength(3));
    expect(order(el)).toEqual(["#3 e-c", "#1 e-a", "#2 e-b"]);
    expect(el.querySelector(".p0-inside")).toBeNull();
    el.querySelector<HTMLElement>('[data-epic="e-a"] .rank')!.click();
    expect([...el.querySelectorAll(".rank-menu button")].map((b) => b.textContent)).toEqual(["#1", "#2Epic e-b", "#3Epic e-c"]);
  });

  it("is shown but can't be changed in a guest's room, and a closed epic has none", async () => {
    const { el } = setup([epic("e-a", 1), epic("e-x", null, { status: "closed" })], true);
    await vi.waitFor(() => expect(el.querySelector('[data-epic="e-a"] .rank')).not.toBeNull());
    const badge = el.querySelector<HTMLElement>('[data-epic="e-a"] .rank')!;
    expect(badge.getAttribute("role")).toBeNull();
    expect(el.querySelector('[data-epic="e-a"]')!.hasAttribute("data-drag")).toBe(false);
    badge.click();
    expect(el.querySelector(".rank-menu")).toBeNull();
  });
});
