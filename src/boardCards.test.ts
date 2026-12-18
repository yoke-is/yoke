// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, stopBoard } from "./board";
import { type Bead } from "./boardLogic";
import type { Project } from "./logic";
import { room, beads } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("a task card", () => {
  const working = { ...beads[0], id: "demo-2", title: "Wire the relay", status: "in_progress", assignee: "DROdio" };
  const draw = async () => {
    const call = vi.fn(async () => [working]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-2"]')).not.toBeNull());
    return el.querySelector<HTMLElement>('[data-bead-id="demo-2"]')!;
  };

  it("isn't draggable in a guest's room: no grab cursor, and a press on it starts drag-to-ask", async () => {
    const c = await draw();
    expect(c.hasAttribute("data-drag")).toBe(false);
    const { startsAsk } = await import("./drag/selection");
    expect(startsAsk(c.querySelector(".t")!, false)).toBe(true);
    const css = (await import("node:fs")).readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.board-view \.card\[data-drag\]\s*\{\s*cursor:\s*grab/);
    expect(css).not.toMatch(/\.board-view \.card\s*\{\s*cursor:\s*grab/);
  });

  it("has no colour fill; its bead pill's dot shows the status", async () => {
    const statuses: [Partial<Bead>, string, string][] = [
      [{}, "var(--idle, #807e77)", "Backlog"],
      // Blocked on something other than its person is a wait: amber.
      [{ labels: ["blocked"] }, "var(--warn-mark, #b05e00)", "Blocked"],
      [{ status: "in_progress", assignee: "eng1" }, "var(--ok, #2a8f52)", "In progress"],
      [{ status: "closed" }, "var(--ink, #15140f)", "Done"],
      // Waiting on its person puts a task in Blocked, red as the project light is: they must act.
      [{ labels: ["needs-you"] }, "var(--bad, #a61b1b)", "Blocked, needs you"],
      [{ status: "in_progress", assignee: "eng1", labels: ["needs-you"] }, "var(--bad, #a61b1b)", "Blocked, needs you"],
      [{ labels: ["blocked", "needs-you"] }, "var(--bad, #a61b1b)", "Blocked, needs you"],
      [{ status: "closed", labels: ["needs-you"] }, "var(--ink, #15140f)", "Done"],
    ];
    const all = statuses.map(([over], i) => ({ ...beads[0], id: `s-${i}`, ...over }));
    const el = boardView(room, vi.fn(async () => all) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(statuses.length));
    statuses.forEach(([, color, words], i) => {
      const card = el.querySelector<HTMLElement>(`[data-bead-id="s-${i}"]`)!;
      expect(card.className).toBe("card");
      const chip = card.querySelector<HTMLElement>(".chip")!;
      expect(chip.style.getPropertyValue("--dot")).toBe(color);
      expect(chip.title).toContain(words);
    });
    const css = (await import("node:fs")).readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.chip::before\s*\{[^}]*background:\s*var\(--dot/);
    expect(css).not.toMatch(/\.card[.\w-]*\s*\{[^}]*background:\s*var\(--b-wash/);
  });

  it("says in red that a task needs you; any other block is ink with an amber mark", async () => {
    const all = [{ ...beads[0], id: "w-1", labels: ["needs-you"] }, { ...beads[0], id: "w-2", labels: ["blocked"] }];
    const el = boardView(room, vi.fn(async () => all) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
    const why = (id: string) => el.querySelector<HTMLElement>(`[data-bead-id="${id}"] .why`)!;
    expect([why("w-1").textContent, why("w-1").classList.contains("needs-you")]).toEqual(["Needs you", true]);
    expect([why("w-2").textContent, why("w-2").classList.contains("needs-you")]).toEqual(["Marked blocked", false]);
    const css = (await import("node:fs")).readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.card \.why\s*\{[^}]*color:\s*var\(--ink/);
    expect(css).toMatch(/\.card \.why::before\s*\{[^}]*background:\s*var\(--warn/);
    expect(css).toMatch(/\.card \.why\.needs-you\s*\{[^}]*color:\s*var\(--bad/);
    expect(css).toMatch(/\.card \.why\.needs-you::before\s*\{[^}]*background:\s*var\(--bad/);
  });

  // A card class that another stylesheet pins with `position: fixed` turns the card into a
  // window-sized overlay: the board once rendered as one beige card covering everything.
  it("carries no class that any stylesheet positions fixed", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? css(join(dir, e.name)) : e.name.endsWith(".css") ? [readFileSync(join(dir, e.name), "utf8")] : [],
      );
    const fixed = css(join(__dirname))
      .flatMap((text) => [...text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)])
      .filter((m) => /position\s*:\s*fixed/.test(m[2]))
      .map((m) => m[1].trim());
    for (const cls of (await draw()).classList) {
      const token = new RegExp(`\\.${cls}(?![\\w-])`);
      expect(fixed.filter((sel) => token.test(sel)), `.${cls}`).toEqual([]);
    }
  });
});

describe("a narrow card", () => {
  it("wraps its id, priority and size onto another line instead of clipping them", async () => {
    const { readFileSync } = await import("node:fs");
    const style = document.createElement("style");
    style.textContent = readFileSync(`${__dirname}/board.css`, "utf8");
    document.head.append(style);
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    document.body.append(el);
    try {
      await vi.waitFor(() => expect(el.querySelector(".card .s")).not.toBeNull());
      const row = getComputedStyle(el.querySelector<HTMLElement>(".card .s")!);
      expect(row.flexWrap).toBe("wrap");
      expect(row.overflow).not.toBe("hidden");
      const items = [...el.querySelectorAll(".card .s > *")].map((c) => getComputedStyle(c).whiteSpace);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((w) => w === "nowrap")).toBe(true);
    } finally {
      style.remove();
      el.remove();
    }
  });
});

describe("priority and size on a card", () => {
  const host: Project = { ...room, id: "h1", folder: "/work/p" };
  const task = (id: string, over: Partial<Bead> = {}) => ({ ...beads[0], id, title: id, ...over });

  it("shows a chiclet per priority reading just P0…P4, in its colour, right after the id chip", async () => {
    const all = [0, 1, 2, 3, 4, null].map((p) => task(`p-${p}`, { priority: p }));
    const el = boardView(room, vi.fn(async () => all) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(6));
    const pills = [0, 1, 2, 3, 4, null].map((p) => el.querySelector<HTMLElement>(`[data-bead-id="p-${p}"] .prio`)!);
    expect(pills.map((x) => [x.textContent, x.style.getPropertyValue("--pc"), x.classList.contains("outline"), x.title])).toEqual([
      ["P0", "var(--bad, #a61b1b)", false, "P0 Urgent"],
      ["P1", "#7c3aed", false, "P1 High"],
      ["P2", "#2563eb", false, "P2 Medium"],
      ["P3", "#6f6d66", false, "P3 Low"],
      ["P4", "", true, "P4 Someday"],
      ["P–", "", false, "No priority"],
    ]);
    expect(pills[1].getAttribute("aria-label")).toBe("Priority P1 High");
    expect(pills[5].getAttribute("aria-label")).toBe("Priority: none");
    // A guest's chiclet is a labelled image, so readers announce the name, not just "P1".
    expect(pills[1].getAttribute("role")).toBe("img");
    // Status dot and bead id first, then the chiclet.
    expect(pills[1].parentElement?.previousElementSibling?.className).toBe("pill-open");
    expect(pills[1].closest(".task-id-pill")?.classList.contains("task-id-pill")).toBe(true);
    // A guest sees the chiclet but can't change it.
    expect(pills[0].getAttribute("tabindex")).toBeNull();
  });

  it("draws P4's outline: a chiclet with no --pc sets a whole border of its own", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    // The base border is `1px solid var(--pc)`; with --pc unset that declaration drops to no border.
    expect(css).toMatch(/\.board-view \.prio, \.bead-pill \.prio \{[^}]*border: 1px solid var\(--pc\)/);
    expect(css).toMatch(/\.board-view \.prio\.outline, \.bead-pill \.prio\.outline \{[^}]*border: 1px solid #cfccc4/);
  });

  it("shows the size code from a size: label, and nothing without one", async () => {
    const el = boardView(room, vi.fn(async () => [task("a", { labels: ["size:M"] }), task("b")]) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
    const a = el.querySelector('[data-bead-id="a"] .size')!;
    expect([a.textContent, a.getAttribute("title")]).toEqual(["M", "Size M: up to a week"]);
    expect(el.querySelector('[data-bead-id="b"] .size')).toBeNull();
  });

  it("changes the priority from the pill's menu with bd, without opening the card", async () => {
    const list = [task("a", { priority: 2 }), task("z", { priority: null })];
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? list : undefined));
    const el = boardView(host, call as never);
    await vi.waitFor(() => expect(el.querySelector(".card .prio")).not.toBeNull());
    const none = el.querySelector<HTMLElement>('[data-bead-id="z"] .prio')!;
    expect([none.textContent, none.getAttribute("aria-label"), none.title]).toEqual(["P–", "Priority: none, change", "No priority · Change priority"]);
    const chip = el.querySelector<HTMLElement>(".card .prio")!;
    expect([chip.getAttribute("role"), chip.getAttribute("aria-label"), chip.title]).toEqual(["button", "Priority P2 Medium, change", "P2 Medium · Change priority"]);
    chip.click();
    const items = [...el.querySelectorAll<HTMLElement>(".prio-menu [role=menuitemradio]")];
    // Each choice shows the same chiclet the card does, with the name beside it.
    expect(items.map((i) => [i.querySelector(".prio")?.textContent, i.textContent, i.getAttribute("aria-checked")])).toEqual([
      ["P0", "P0 Urgent", "false"],
      ["P1", "P1 High", "false"],
      ["P2", "P2 Medium", "true"],
      ["P3", "P3 Low", "false"],
      ["P4", "P4 Someday", "false"],
    ]);
    items[0].click();
    expect(el.querySelector(".prio-menu")).toBeNull();
    expect(el.querySelector(".card .prio")!.textContent).toBe("P0");
    expect(el.querySelector(".drawer")).toBeNull();
    expect(call).toHaveBeenCalledWith("bead_set_priority", { id: "h1", bead: "a", priority: 0 });
  });

  it("puts the priority back and says so when bd refuses", async () => {
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? [task("a", { priority: 2 })] : Promise.reject({ kind: "failed", message: "bd update: locked" })));
    const el = boardView(host, call as never);
    await vi.waitFor(() => expect(el.querySelector(".card .prio")).not.toBeNull());
    el.querySelector<HTMLElement>(".card .prio")!.click();
    el.querySelectorAll<HTMLElement>(".prio-menu button")[4].click();
    await vi.waitFor(() => expect(el.querySelector(".board-flash")?.textContent).toBe("Couldn't change a's priority: bd update: locked"));
    expect(el.querySelector(".card .prio")!.textContent).toBe("P2");
  });
});

describe("a priority change racing bd and the poll", () => {
  const host: Project = { ...room, id: "h2", folder: "/work/p" };
  /** A fake `bd`: a list waits for the test while `held`; a priority write always does. */
  const setup = () => {
    let stored = 2;
    const list = (p: number) => [{ ...beads[0], id: "a", title: "a", priority: p }];
    const gate = { held: true };
    const lists: ((p: number) => void)[] = [];
    const writes: { ok: () => void; no: () => void }[] = [];
    const call = vi.fn((cmd: string, args?: { priority: number }) => {
      if (cmd === "beads_list") return gate.held ? new Promise((r) => lists.push((p) => r(list(p)))) : Promise.resolve(list(stored));
      return new Promise<void>((ok, no) => writes.push({ ok: () => ((stored = args!.priority), ok()), no: () => no({ kind: "failed", message: "locked" }) }));
    });
    const el = boardView(host, call as never);
    const pill = () => el.querySelector<HTMLElement>(".card .prio")!;
    const pick = (n: number) => {
      pill().click();
      el.querySelectorAll<HTMLElement>(".prio-menu button")[n].click();
    };
    return { gate, lists, writes, pill, pick };
  };

  it("keeps the new priority when a poll that started before it lands afterwards", async () => {
    const { gate, lists, writes, pill, pick } = setup();
    lists.shift()!(2);
    await vi.waitFor(() => expect(pill().textContent).toBe("P2"));
    window.dispatchEvent(new Event("focus"));
    expect(lists).toHaveLength(1);
    pick(0);
    gate.held = false;
    lists.shift()!(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(pill().textContent).toBe("P0");
    writes[0].ok();
    await new Promise((r) => setTimeout(r, 0));
    expect(pill().textContent).toBe("P0");
  });

  it("a failed first change doesn't undo a second one made meanwhile", async () => {
    const { gate, lists, writes, pill, pick } = setup();
    lists.shift()!(2);
    await vi.waitFor(() => expect(pill().textContent).toBe("P2"));
    gate.held = false;
    pick(0);
    pick(4);
    writes[0].no();
    await new Promise((r) => setTimeout(r, 0));
    expect(pill().textContent).toBe("P4");
    writes[1].ok();
    await new Promise((r) => setTimeout(r, 0));
    expect(pill().textContent).toBe("P4");
  });
});

it("uses the shared kind/priority/size pill inside task cards and their clickable headers", async () => {
  const task = { ...beads[0], labels: ["size:XL"] };
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [task] : { bead: task, comments: [] });
  const el = boardView(room, call as never, true);
  await vi.waitFor(() => expect(el.querySelector(".card .task-id-pill")).not.toBeNull());
  const cardPill = el.querySelector<HTMLElement>(".card .task-id-pill")!;
  expect(cardPill.querySelector(".pill-id")?.textContent).toBe("task-1");
  expect(cardPill.querySelector(".prio")?.nextElementSibling?.textContent).toBe("XL");
  cardPill.querySelector<HTMLButtonElement>(".pill-open")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer-head .task-id-pill")).not.toBeNull());
  const header = el.querySelector<HTMLElement>(".drawer-head .task-id-pill")!;
  expect(header.querySelector(".pill-id")?.textContent).toBe("task-1");
  expect(header.querySelector(".prio")?.textContent).toBe("P1");
  expect(header.querySelector(".prio")?.nextElementSibling?.textContent).toBe("XL");
  expect(header.querySelector("button.pill-open")).not.toBeNull();
});

it("closes an open priority menu when another task pill opens its task", async () => {
  const tasks = [beads[0], { ...beads[0], id: "demo-2" }];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? tasks : { bead: tasks.find(b => b.id === args?.bead), comments: [] });
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
  el.querySelector<HTMLElement>('[data-bead="demo-1"] .prio')!.click();
  expect(el.querySelector(".prio-menu")).not.toBeNull();
  el.querySelector<HTMLButtonElement>('[data-bead="demo-2"] .pill-open')!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer-head .pill-id")?.textContent).toBe("task-2"));
  expect(el.querySelector(".prio-menu")).toBeNull();
});

it("switches priority menus between cards and applies an item to the second card", async () => {
  const tasks = [beads[0], { ...beads[0], id: "demo-2", priority: 3 }];
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? tasks : null);
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
  el.querySelector<HTMLElement>('[data-bead="demo-1"] .prio')!.click();
  el.querySelector<HTMLElement>('[data-bead="demo-2"] .prio')!.click();
  expect(el.querySelectorAll(".prio-menu")).toHaveLength(1);
  expect(el.querySelector('.prio-menu [aria-checked="true"] .prio')?.textContent).toBe("P3");
  [...el.querySelectorAll<HTMLButtonElement>(".prio-menu button")].find(b => b.textContent?.includes("P4"))!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_set_priority", { id: "r1", bead: "demo-2", priority: 4 }));
  expect(el.querySelector(".prio-menu")).toBeNull();
});

describe("an epic in a lane", () => {
  const epic = { ...beads[0], id: "e-1", title: "Search", issue_type: "epic" };
  const kid = (id: string, over: Partial<Bead>) => ({ ...beads[0], id, parent: "e-1", ...over });
  const draw = async (all: Bead[]) => {
    const host: Project = { ...room, id: "p1", folder: "/work/yoke" };
    const el = boardView(host, vi.fn(async (cmd: string) => (cmd === "beads_list" ? all : null)) as never, false);
    await vi.waitFor(() => expect(el.querySelector(".lane .epic-card")).not.toBeNull());
    return el;
  };

  it("sits in the lane its tasks put it in, as a card its tasks move and a drag can't", async () => {
    const el = await draw([epic, kid("e-1.1", { labels: ["blocked"] }), kid("e-1.2", { status: "in_progress", assignee: "eng1" })]);
    const card = el.querySelector<HTMLElement>('.lane .epic-card[data-bead-id="e-1"]')!;
    expect(card.closest<HTMLElement>(".lane")!.dataset.column).toBe("blocked");
    expect(card.hasAttribute("data-drag")).toBe(false);
    expect(el.querySelector('.lane .card[data-bead-id="e-1.2"]')!.hasAttribute("data-drag")).toBe(true);
    expect(card.querySelector(".line")!.textContent).toBe("0 of 2 done, 1 blocked");
    // Held only by a task, the epic itself has no reason line; the line counts the held task.
    expect(card.querySelector(".why")).toBeNull();
    // The lane counts its tasks, as the project light does, and names its epics apart.
    expect(el.querySelector('.lane[data-column="blocked"] h3 span')!.textContent).toBe("1 task · 1 epic");
    expect(el.querySelectorAll('.lane[data-column="blocked"] .card')).toHaveLength(2);
  });

  it("says why when the epic itself waits on its person", async () => {
    const el = await draw([{ ...epic, labels: ["needs-you"] }, kid("e-1.1", {})]);
    const card = el.querySelector<HTMLElement>('.lane .epic-card[data-bead-id="e-1"]')!;
    expect(card.closest<HTMLElement>(".lane")!.dataset.column).toBe("blocked");
    expect(card.querySelector(".why.needs-you")!.textContent).toBe("Needs you");
    // Alone in its lane, it isn't counted as a task there, and the lane says so.
    expect(el.querySelector('.lane[data-column="blocked"] h3 span')!.textContent).toBe("0 tasks · 1 epic");
    expect(el.querySelector('.lane[data-column="blocked"] .lane-empty')).toBeNull();
  });

  it("caps Done by its tasks, with an epic whose tasks are all done always shown, and never a closed epic", async () => {
    const done = Array.from({ length: 41 }, (_, i) => kid(`e-1.${i}`, { status: "closed", closed_at: `2026-12-01T00:00:${String(i).padStart(2, "0")}Z` }));
    const closed = { ...epic, id: "e-old", status: "closed" };
    const el = await draw([epic, ...done, closed]);
    const lane = el.querySelector<HTMLElement>('.lane[data-column="done"]')!;
    expect(lane.querySelector("h3 span")!.textContent).toBe("41 tasks · 1 epic");
    expect(lane.querySelector('.epic-card[data-bead-id="e-1"]')).not.toBeNull();
    expect(lane.querySelectorAll(".card:not(.epic-card)")).toHaveLength(40);
    expect(lane.querySelector(".more")!.textContent).toBe("1 more done");
    expect(el.querySelector('[data-bead-id="e-old"]')).toBeNull();
  });
});
