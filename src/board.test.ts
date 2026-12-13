// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { NEEDS_YOU_COLOR, type Bead } from "./boardLogic";
import type { Project } from "./logic";

// A guest's room: no folder, beads from the host's snapshot.
const room: Project = { id: "r1", name: "Shared project", folder: "", kitchen: { host: "the host's Mac", name: "kitchen" } };
const beads = [{ id: "demo-1", title: "Make the button blue", description: "Brand blue.", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];

afterEach(() => stopBoard());

describe("an epic's detail header", () => {
  it("uses the epic mark and epic alias instead of a status dot", async () => {
    const epic = { ...beads[0], id: "yoke-kuok", issue_type: "epic" };
    const call = vi.fn(async () => [epic]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic")).not.toBeNull());
    await openBead(epic.id);
    const pill = el.querySelector<HTMLElement>(".drawer-head .chip")!;
    expect(pill.textContent).toBe("epic-kuok");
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

describe("a guest's board", () => {
  it("draws the host's snapshot and opens a card from it, asking the host for nothing more", async () => {
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : Promise.reject({ kind: "host_only", message: "no" })));
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
    expect(el.textContent).not.toContain("no folder yet");
    await openBead("demo-1");
    expect(el.querySelector(".drawer")?.textContent).toContain("Brand blue.");
    expect(call.mock.calls.map((c) => c[0])).not.toContain("bead_show");
  });

  it("opens a card asked for before the snapshot arrived, once it does", async () => {
    let give: (b: unknown) => void = () => {};
    const call = vi.fn(() => new Promise((r) => (give = r)));
    const el = boardView(room, call as never, true);
    await openBead("demo-1");
    expect(el.textContent).not.toContain("isn't in what the host has shared");
    give(beads);
    await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain("Brand blue."));
  });
});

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
      [{}, "var(--idle, #a8a69f)", "Backlog"],
      [{ labels: ["blocked"] }, "var(--bad, #a61b1b)", "Blocked"],
      [{ status: "in_progress" }, "var(--ok, #2f9e5b)", "In progress"],
      [{ status: "closed" }, "var(--ink, #15140f)", "Done"],
      // The chat pills' four states: needing you is amber, unless it's blocked or done.
      [{ labels: ["needs-you"] }, "var(--warn, #e07b00)", "Backlog, needs you"],
      [{ status: "in_progress", labels: ["needs-you"] }, "var(--warn, #e07b00)", "In progress, needs you"],
      [{ labels: ["blocked", "needs-you"] }, "var(--bad, #a61b1b)", "Blocked"],
      [{ status: "closed", labels: ["needs-you"] }, "var(--ink, #15140f)", "Done"],
    ];
    const all = statuses.map(([over], i) => ({ ...beads[0], id: `s-${i}`, ...over }));
    const el = boardView(room, vi.fn(async () => all) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(statuses.length));
    statuses.forEach(([, color, words], i) => {
      const card = el.querySelector<HTMLElement>(`[data-bead-id="s-${i}"]`)!;
      expect(card.className).toBe("card");
      const chip = card.querySelector<HTMLElement>(".chip")!;
      expect([chip.style.getPropertyValue("--dot"), chip.title]).toEqual([color, words]);
    });
    const css = (await import("node:fs")).readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.chip::before\s*\{[^}]*background:\s*var\(--dot/);
    expect(css).not.toMatch(/\.card[.\w-]*\s*\{[^}]*background:\s*var\(--b-wash/);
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

describe("the board's layout", () => {
  const epic = { ...beads[0], id: "e-1", title: "Voice", issue_type: "epic" };
  const kids = [
    { ...beads[0], id: "e-1.1", parent: "e-1", status: "closed" },
    { ...beads[0], id: "e-1.2", parent: "e-1", status: "closed" },
    { ...beads[0], id: "e-1.3", parent: "e-1", status: "in_progress" },
  ];

  it("stacks the epics in a column left of the status lanes, and an epic filters them", async () => {
    const el = boardView(room, vi.fn(async () => [epic, ...kids, beads[0]]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic")).not.toBeNull());
    const main = el.querySelector(".board-main")!;
    expect([...main.children].map((c) => c.className)).toEqual(["epics", "lanes"]);
    expect(el.querySelector(".board-main")!.previousElementSibling).toBeNull();
    expect([...el.querySelectorAll(".lane h3")].map((h) => h.firstChild!.textContent)).toEqual(["Backlog", "Blocked", "In progress", "Done"]);
    el.querySelector<HTMLElement>(".epic")!.click();
    expect([...el.querySelectorAll(".card")].map((c) => c.getAttribute("data-bead-id")).sort()).toEqual(["e-1.1", "e-1.2", "e-1.3"]);
  });

  it("marks an epic as one and draws its mini board, a placeholder for each empty column", async () => {
    const el = boardView(room, vi.fn(async () => [epic, ...kids]) as never, true);
    await vi.waitFor(() => expect(el.querySelector(".epic")).not.toBeNull());
    const card = el.querySelector(".epic")!;
    expect(card.querySelector(".kind")!.textContent).toBe("Epic");
    // Its layered icon in its status colour: a task under way, so on track.
    const mark = card.querySelector<SVGElement>(".kind svg.epic-mark")!;
    expect(mark.style.color).toBe("var(--ok, #2f9e5b)");
    expect(card.querySelector(".kind")!.getAttribute("title")).toBe("Epic, on track");
    // A column per status, side by side; a bar per task stacked in it, a placeholder when empty.
    const cols = [...card.querySelectorAll(".epic-board .status-col")].map((g) => [g.className, g.querySelectorAll(".task-bar").length, g.querySelectorAll("i.no-tasks").length]);
    expect(cols).toEqual([
      ["status-col col-backlog", 0, 1],
      ["status-col col-blocked", 0, 1],
      ["status-col col-in_progress", 1, 0],
      ["status-col col-done", 2, 0],
    ]);
    expect(card.querySelector<HTMLElement>(".col-done .task-bar")!.title).toBe("e-1.1: Make the button blue");
    // The card is a button; its drawing is hidden from assistive tech, whose way in is the panel.
    expect(card.querySelector(".epic-board")!.getAttribute("aria-hidden")).toBe("true");
    expect(card.textContent).toContain("2 of 3 done");
  });

  it("opens a task from its bar on the epic's card, without filtering the board to the epic", async () => {
    const show = vi.fn(async (cmd: string, args?: { bead?: string }) =>
      cmd === "beads_list" ? [epic, ...kids] : cmd === "bead_show" ? { bead: [epic, ...kids].find((b) => b.id === args!.bead), comments: [] } : null,
    );
    const el = boardView({ ...room, folder: "/work" }, show as never, false);
    await vi.waitFor(() => expect(el.querySelector(".epic .task-bar")).not.toBeNull());
    el.querySelector<HTMLElement>('.epic .col-in_progress .task-bar')!.click();
    await vi.waitFor(() => expect(el.querySelector(".drawer .chip")?.textContent).toBe("task-1.3"));
    expect(el.querySelector(".epic.on")).toBeNull();
  });

  it("draws the epic's mini board in its panel between the details and the comments; a bar opens its task", async () => {
    const all = [epic, ...kids];
    const call = vi.fn(async (cmd: string, args?: { bead?: string }) =>
      cmd === "beads_list" ? all : cmd === "bead_show" ? { bead: all.find((b) => b.id === args!.bead), comments: [] } : null,
    );
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector(".epic")).not.toBeNull());
    el.querySelector<HTMLElement>(".epic")!.click();
    const panel = () => el.querySelector<HTMLElement>(".drawer")!;
    await vi.waitFor(() => expect(panel()?.querySelector(".epic-board")).not.toBeNull());
    const board = panel().querySelector(".epic-board")!;
    expect([...board.querySelectorAll(".col-name")].map((n) => n.textContent)).toEqual(["Backlog 0", "Blocked 0", "In progress 1", "Done 2"]);
    // After the description, before the comments.
    const order = [...panel().children].map((c) => c.className || c.tagName);
    expect(order.indexOf("desc")).toBeLessThan(order.indexOf("epic-board titled"));
    expect(order.indexOf("epic-board titled")).toBeLessThan(order.indexOf("H3"));
    const bar = board.querySelector<HTMLButtonElement>(".col-done button.task-bar")!;
    expect(bar.getAttribute("aria-label")).toBe("Open e-1.1: Make the button blue");
    bar.click();
    await vi.waitFor(() => expect(panel().querySelector(".chip")?.textContent).toBe("task-1.1"));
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
    expect(pills[1].previousElementSibling?.className).toBe("chip");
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

describe("unblock dependency button labels", () => {
  it.each(["task", "epic"])("shows the %s alias and opens its canonical bead id", async (kind) => {
    const blocker = { ...beads[0], id: "demo-2", issue_type: kind };
    const task = { ...beads[0], dependencies: [{ depends_on_id: blocker.id, type: "blocks" }] };
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") return [task, blocker];
      if (cmd === "bead_show") return { bead: args!.bead === blocker.id ? blocker : task, comments: [] };
      throw new Error(cmd);
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
    await openBead(task.id);
    const open = el.querySelector<HTMLButtonElement>(".unblock-actions button")!;
    expect(open.textContent).toBe(`Open ${kind}-2`);
    open.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-2" }));
    await vi.waitFor(() => expect(el.querySelector(".drawer-head .chip")?.textContent).toBe(`${kind}-2`));
  });
});

describe("the host's card panel and moves", () => {
  const proj: Project = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
  const task = { ...beads[0], id: "yoke-5si.6", title: "Card panel", status: "open" };
  /** A fake `bd`: each write changes the bead or its comments, as the real one would. */
  const setup = (status = "open", over: Partial<Bead> = {}, others: Bead[] = []) => {
    const bead = { ...task, status, ...over };
    const comments: { author: string; text: string; created_at: null }[] = [];
    const writes: unknown[] = [];
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") return [{ ...bead }, ...others];
      if (cmd === "bead_show") return { bead: { ...bead }, comments: [...comments] };
      if (cmd === "bead_write") {
        const w = args!.write as { kind: string; title?: string; text?: string; status?: string };
        writes.push(w);
        if (w.kind === "title") bead.title = w.title!;
        if (w.kind === "status") bead.status = w.status!;
        if (w.kind === "comment") comments.push({ author: "DROdio", text: w.text!, created_at: null });
        return "DROdio";
      }
      throw new Error(cmd);
    });
    const tell = vi.fn(async (_text: string) => true);
    const el = boardView(proj, call as never, false, tell);
    document.body.append(el);
    return { el, call, tell, writes, bead, comments };
  };
  const card = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-bead="yoke-5si.6"]')!;
  const drawer = (el: HTMLElement) => el.querySelector<HTMLElement>(".drawer");
  const ptr = (type: string, x: number, y = 0) => new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
  /** Press the card, drag it past the threshold and let go over `column`. */
  const drag = (el: HTMLElement, column: string) => {
    card(el).dispatchEvent(ptr("pointerdown", 0));
    const lane = el.querySelector<HTMLElement>(`[data-column="${column}"]`)!;
    lane.dispatchEvent(ptr("pointermove", 40, 10));
    lane.dispatchEvent(ptr("pointerup", 40, 10));
  };

  afterEach(() => document.body.replaceChildren());

  it("renames the bead from the panel's title and leaves its description alone", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLTextAreaElement>(".title-edit")!;
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "title", title: "Card detail panel" }]));
    await vi.waitFor(() => expect(card(el).textContent).toContain("Card detail panel"));
    expect(drawer(el)!.querySelector(".desc")?.textContent).toBe("Brand blue.");
  });

  it("doesn't save a half-typed title when a re-render takes the field away", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLTextAreaElement>(".title-edit")!;
    title.value = "Card det";
    title.remove();
    title.dispatchEvent(new Event("blur"));
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toEqual([]);
  });

  it("posts a comment on the bead, sends it to the Concierge, and shows an agent's reply on the next poll", async () => {
    const { el, writes, tell, comments } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!;
    box.value = "Make the comment box sticky.";
    box.dispatchEvent(new Event("input"));
    drawer(el)!.querySelector("form.comment-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("Make the comment box sticky."));
    expect(writes).toEqual([{ kind: "comment", text: "Make the comment box sticky." }]);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toMatch(/DROdio commented on yoke-5si\.6 .*Make the comment box sticky\..*bd comment yoke-5si\.6/s);
    comments.push({ author: "cook-1", text: "On it.", created_at: null });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("On it."));
  });

  it("says why a blocked card is blocked and how to unblock it, with a red dot and a one-click Approve", async () => {
    const { el, writes, tell, comments } = setup("blocked", { labels: ["needs-you"] });
    comments.push({ author: "ops", text: "Unblock: approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const section = drawer(el)!.querySelector<HTMLElement>(".unblock")!;
    expect(drawer(el)!.querySelector<HTMLElement>(".drawer-head .chip")!.style.getPropertyValue("--dot")).toBe("var(--bad, #a61b1b)");
    expect(section.textContent).toContain("Blocked; it needs you");
    expect(section.textContent).toContain("To unblock: approve the staging deploy.");
    // It sits above the description.
    expect(section.compareDocumentPosition(drawer(el)!.querySelector(".desc")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!;
    box.value = "half-typed";
    box.dispatchEvent(new Event("input"));
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!.value).toBe("half-typed"));
  });

  it("gives an open card that only needs you the same instructions and Approve, headed Needs you", async () => {
    const { el, writes, comments } = setup("open", { labels: ["needs-you"] });
    comments.push({ author: "ops", text: "Unblock: approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const section = drawer(el)!.querySelector<HTMLElement>(".unblock")!;
    expect(section.classList.contains("needs-you")).toBe(true);
    expect(section.querySelector("h3")!.textContent).toBe("Needs you");
    expect(section.textContent).not.toContain("Blocked");
    expect(section.querySelector(".why")).toBeNull();
    expect(drawer(el)!.querySelector<HTMLElement>(".drawer-head .chip")!.style.getPropertyValue("--dot")).toBe(NEEDS_YOU_COLOR);
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
  });

  it("draws code in the description, the Needs you box and comments as chat does: a code chip with a copy button", async () => {
    const description = "Run `npm test` first.\n\n```sh\ncargo fmt --check\n```\nThen ship.";
    const { el, comments } = setup("open", { labels: ["needs-you"], description });
    comments.push({ author: "ops", text: "Unblock: run `gh auth login` on the Mac.", created_at: null });
    comments.push({ author: "AD", text: "Fixed with `bd close yoke-9`.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const chips = (sel: string) => [...drawer(el)!.querySelectorAll(`${sel} .code-chip`)].map((c) => [c.querySelector("code")!.textContent, !!c.querySelector("button.code-copy")]);
    expect(chips(".unblock .how")).toEqual([["gh auth login", true]]);
    expect(chips(".desc")).toEqual([["npm test", true]]);
    const block = drawer(el)!.querySelector(".desc .code-block")!;
    expect([block.querySelector("pre")!.textContent, !!block.querySelector("button.code-copy")]).toEqual(["cargo fmt --check", true]);
    expect(drawer(el)!.querySelector(".desc")!.textContent).toContain("Then ship.");
    expect(drawer(el)!.querySelector(".desc")!.textContent).not.toContain("`");
    expect(chips(".comment")).toContainEqual(["bd close yoke-9", true]);
  });

  it("links a card waiting on another task to that task", async () => {
    const other = { ...task, id: "yoke-5si.7", title: "Other", status: "open" } as Bead;
    const { el } = setup("open", { dependencies: [{ depends_on_id: "yoke-5si.7", type: "blocks" }] }, [other]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    expect(drawer(el)!.querySelector(".unblock")!.textContent).toContain("Finish task-5si.7 first");
    const open = [...drawer(el)!.querySelectorAll<HTMLButtonElement>(".unblock-actions button")].find((b) => b.textContent === "Open task-5si.7")!;
    open.click();
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".drawer-head .chip")!.textContent).toBe("task-5si.7"));
  });

  it("posts a comment sent while a rename is still saving", async () => {
    const { el, call, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const real = call.getMockImplementation()!;
    let finish!: () => void;
    // The title write holds until `finish`.
    call.mockImplementation(((cmd: string, args?: Record<string, unknown>) =>
      cmd === "bead_write" && (args!.write as { kind: string }).kind === "title" ? new Promise((r) => (finish = () => r(real(cmd, args)))) : real(cmd, args)) as typeof real);
    const title = drawer(el)!.querySelector<HTMLTextAreaElement>(".title-edit")!;
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!;
    box.value = "And make it sticky.";
    box.dispatchEvent(new Event("input"));
    drawer(el)!.querySelector("form.comment-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "comment", text: "And make it sticky." }));
    finish();
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "title", title: "Card detail panel" }));
  });

  it.each([
    ["backlog", "in_progress", "in_progress", /to In progress on the board\. Start it/],
    ["in_progress", "backlog", "open", /to Backlog on the board\. Tell whichever agent holds it to stop/],
    ["open", "done", "closed", /to Done on the board\. It's closed\. Tell whichever agent holds it to stop/],
  ])("a card dragged from %s to %s sets the status, comments and tells the Concierge", async (from, to, status, ticket) => {
    const { el, writes, tell } = setup(from === "backlog" ? "open" : from);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    drag(el, to);
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([{ kind: "status", status }, { kind: "comment", text: `Moved to ${{ backlog: "Backlog", in_progress: "In progress", done: "Done" }[to]} by DROdio` }]);
    expect(tell.mock.calls[0][0]).toMatch(ticket);
    await vi.waitFor(() => expect(el.querySelector(`[data-column="${to}"] [data-bead="yoke-5si.6"]`)).not.toBeNull());
  });

  it("asks for an optional reason before moving a card to Blocked", async () => {
    const { el, writes, tell } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    drag(el, "blocked");
    const form = el.querySelector<HTMLFormElement>("form.board-prompt")!;
    expect(writes).toEqual([]);
    form.querySelector("input")!.value = "Waiting on the relay";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    expect(writes).toEqual([{ kind: "status", status: "blocked" }, { kind: "comment", text: "Moved to Blocked by DROdio: Waiting on the relay" }]);
    expect(tell.mock.calls[0][0]).toMatch(/to Blocked .*stop\. Reason: Waiting on the relay/);
  });

  it.each([
    ["an open blocker", "in_progress", "In progress", { dependencies: [{ depends_on_id: "yoke-1", type: "blocks" }] }, /Waiting on yoke-1/],
    ["an open blocker", "backlog", "Backlog", { dependencies: [{ depends_on_id: "yoke-1", type: "blocks" }] }, /Waiting on yoke-1/],
    ["a stalled label", "in_progress", "In progress", { labels: ["stalled"] }, /Stalled/],
  ])("refuses to move a card held in Blocked by %s to %s, and says why", async (_why, to, title, over, reason) => {
    const blocker = { ...task, id: "yoke-1", title: "Relay", status: "in_progress" };
    const { el, writes, tell } = setup("open", over, [blocker]);
    await vi.waitFor(() => expect(el.querySelector('[data-column="blocked"] [data-bead="yoke-5si.6"]')).not.toBeNull());
    drag(el, to);
    await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toMatch(reason));
    expect(el.querySelector(".board-toast")!.textContent).toContain(`Can't move yoke-5si.6 to ${title}`);
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
  });

  it("undoes a move to Done in one click, reopening the bead", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    drag(el, "done");
    await vi.waitFor(() => expect(el.querySelector(".board-toast button")).not.toBeNull());
    el.querySelector<HTMLButtonElement>(".board-toast button")!.click();
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "status", status: "open" }));
    await vi.waitFor(() => expect(el.querySelector('[data-column="backlog"] [data-bead="yoke-5si.6"]')).not.toBeNull());
  });

  it("opens the card on a click, not after a drag, and leaves a press with ⌥ to drag-to-ask", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    expect(card(el).hasAttribute("data-drag")).toBe(true);
    card(el).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, altKey: true }));
    window.dispatchEvent(ptr("pointermove", 80));
    window.dispatchEvent(ptr("pointerup", 80));
    expect(document.querySelector(".card-ghost")).toBeNull();
    drag(el, "done");
    card(el).click();
    expect(drawer(el)).toBeNull();
    await vi.waitFor(() => expect(writes.length).toBe(2));
    card(el).click();
    expect(drawer(el)).not.toBeNull();
    expect(writes.length).toBe(2);
  });

  it("names the status by its column alone, bd's word for it only in the tooltip", async () => {
    const { el } = setup("open");
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector("dl")).not.toBeNull());
    const status = [...drawer(el)!.querySelectorAll("dt")].find((dt) => dt.textContent === "Status")!.nextElementSibling as HTMLElement;
    expect(status.textContent).toBe("Backlog");
    expect(status.title).toBe("bd status: open");
  });

  it("shows Size as an unfilled pill outlined in black, the priority pill's shape", async () => {
    const { el } = setup("open", { labels: ["size:S"] });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector("dl")).not.toBeNull());
    const size = [...drawer(el)!.querySelectorAll("dt")].find((dt) => dt.textContent === "Size")!.nextElementSibling!;
    const pill = size.querySelector<HTMLElement>(".size-pill")!;
    expect([pill.textContent, pill.title]).toEqual(["S", "Size S: up to a day"]);
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    // One rule gives both pills their shape; the size's own rule only outlines it.
    expect(css).toMatch(/\.board-view \.prio, \.bead-pill \.prio, \.board-view \.size-pill \{[^}]*border-radius: 3px/);
    expect(css).toMatch(/\.board-view \.size-pill \{[^}]*background: transparent; border: 1px solid var\(--ink, #15140F\)/);
  });

  it("shows Size on its own row and each other label as a chip that filters the board until cleared", async () => {
    const other = { ...task, id: "yoke-9", title: "Site copy", labels: ["site"] };
    const { el } = setup("open", { labels: ["size:S", "ui", "needs-you"] }, [other]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".label-chip")).not.toBeNull());
    const rows = [...drawer(el)!.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling!.textContent]);
    expect(rows).toContainEqual(["Size", "S"]);
    const chips = [...drawer(el)!.querySelectorAll<HTMLButtonElement>("button.label-chip")];
    expect(chips.map((c) => c.textContent)).toEqual(["ui", "needs-you"]);
    expect(el.querySelector(".board-filter")).toBeNull();

    chips[0].click();
    await vi.waitFor(() => expect(drawer(el)).toBeNull());
    const shown = () => [...el.querySelectorAll<HTMLElement>(".lanes .card")].map((c) => c.dataset.bead);
    expect(shown()).toEqual(["yoke-5si.6"]);
    expect(el.querySelector(".board-filter")?.textContent).toContain("ui");

    el.querySelector<HTMLButtonElement>(".board-filter button.clear")!.click();
    expect(el.querySelector(".board-filter")).toBeNull();
    expect(shown().sort()).toEqual(["yoke-5si.6", "yoke-9"]);
  });
});

describe("a card's chat button", () => {
  it("sits beside Close and starts a chat message about the card", async () => {
    const refer = vi.fn();
    const el = boardView(room, vi.fn(async () => beads) as never, true, undefined, undefined, { mentions: () => [], show: vi.fn(), refer });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    const head = el.querySelector(".drawer .drawer-head")!;
    const talk = head.querySelector<HTMLButtonElement>("button.refer")!;
    expect(talk.getAttribute("aria-label")).toBe("Write about this in the chat");
    expect(talk.nextElementSibling?.matches("button.close")).toBe(true);
    talk.click();
    expect(refer).toHaveBeenCalledWith("demo-1");
  });

  it("isn't drawn when there's no chat to write in", async () => {
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    expect(el.querySelector(".drawer button.close")).not.toBeNull();
    expect(el.querySelector(".drawer button.refer")).toBeNull();
  });
});

/** A mention's words with no Markdown in them. */
const said = (text: string) => ({ text, snippet: text, parts: [{ kind: "text" as const, text }] });

describe("a card's 'Mentioned in chat' list", () => {
  const two = [beads[0], { ...beads[0], id: "demo-9", title: "Another" }];
  const mentions = (id: string) =>
    id === "demo-1"
      ? [
          { key: "m2#0", who: "AD", at: Date.UTC(2026, 11, 12, 18), ...said("Filed demo-1 for the blue button.") },
          { key: "m1", who: "Sam", at: Date.UTC(2026, 11, 12, 17), ...said("is demo-1 done?") },
        ]
      : [];

  it("picks up a message that names the open card while it's open, keeping the list open and focused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const proj: Project = { id: "mh", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
      const found = [{ key: "m1", who: "Sam", at: Date.UTC(2026, 11, 12, 17), ...said("is demo-1 done?") }];
      const links = { mentions: (id: string) => (id === "demo-1" ? [...found] : []), show: vi.fn() };
      const call = vi.fn(async (cmd: string) => {
        if (cmd === "beads_list") return [beads[0]];
        if (cmd === "bead_show") return { bead: { ...beads[0] }, comments: [] };
        throw new Error(cmd);
      });
      const el = boardView(proj, call as never, false, undefined, undefined, links);
      document.body.append(el);
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
      await openBead("demo-1");
      await vi.waitFor(() => expect(el.querySelector(".drawer .mentions-toggle")?.textContent).toBe("Mentioned in chat (1)"));
      el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!.click();
      // A reply naming the card arrives; the app re-renders and asks for the board again.
      found.unshift({ key: "m2#0", who: "AD", at: Date.UTC(2026, 11, 12, 18), ...said("Filed demo-1.") });
      expect(boardView(proj, call as never, false, undefined, undefined, links)).toBe(el);
      await vi.advanceTimersByTimeAsync(9000);
      const toggle = el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!;
      expect(toggle.textContent).toBe("Mentioned in chat (2)");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(toggle);
      expect([...el.querySelectorAll(".drawer .mentions-list .snippet")].map((n) => n.textContent)).toEqual(["Filed task-1.", "is task-1 done?"]);
      // Unchanged mentions leave the panel as it is.
      const panel = el.querySelector(".drawer");
      boardView(proj, call as never, false, undefined, undefined, links);
      expect(el.querySelector(".drawer")).toBe(panel);
      // Focus on a message stays on that message through the next redraw.
      el.querySelector<HTMLElement>('.drawer .mentions-list [data-msg="m1"]')!.focus();
      found.unshift({ key: "m3", who: "Sam", at: Date.UTC(2026, 11, 12, 19), ...said("demo-1 again") });
      boardView(proj, call as never, false, undefined, undefined, links);
      expect(el.querySelector(".drawer .mentions-toggle")!.textContent).toBe("Mentioned in chat (3)");
      expect((document.activeElement as HTMLElement).dataset.msg).toBe("m1");
    } finally {
      vi.useRealTimers();
      document.body.replaceChildren();
    }
  });

  it("keeps focus on the same mention control across chat-only redraws", async () => {
    const found = [{ key: "m1", who: "Sam", at: 1, ...said("is demo-1 done?") }];
    const links = { mentions: () => found, show: vi.fn() };
    const call = vi.fn(async () => two) as never;
    const el = boardView(room, call, true, undefined, undefined, links);
    const { keepingFocus } = await import("./dom");
    const host = document.createElement("div");
    host.append(el);
    document.body.append(host);
    const redraw = async () => {
      keepingFocus(() => {
        const main = document.createElement("main");
        main.append(boardView(room, call, true, undefined, undefined, links));
        host.replaceChildren(main);
      });
      await Promise.resolve();
    };
    try {
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
      await openBead("demo-1");
      el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
      const jump = el.querySelector<HTMLButtonElement>(".mention-jump")!;
      jump.focus();
      expect(document.activeElement).toBe(jump);
      found.unshift({ key: 'm2#"quoted"', who: "AD", at: 2, ...said("Filed demo-1.") });
      await redraw();
      const sameMessage = [...el.querySelectorAll<HTMLButtonElement>(".mention-jump")].find((button) => button.closest("li")?.querySelector(".who b")?.textContent === "Sam");
      expect(sameMessage).not.toBe(jump);
      expect(sameMessage).toBeDefined();
      expect(document.activeElement).toBe(sameMessage);
      const expand = el.querySelector<HTMLButtonElement>('.mention-expand[data-msg="m1"]')!;
      expand.click();
      expand.focus();
      found[1] = { ...found[1], ...said("is demo-1 done now?") };
      await redraw();
      expect(document.activeElement).toBe(el.querySelector('.mention-expand[data-msg="m1"]'));
      expect(document.activeElement?.getAttribute("aria-expanded")).toBe("true");
      // The next keyboard activation still targets the same original message.
      el.querySelector<HTMLButtonElement>('.mention-jump[data-msg="m1"]')!.click();
      expect(links.show).toHaveBeenCalledWith("m1");
      el.querySelector<HTMLButtonElement>('.mention-jump[data-msg="m1"]')!.focus();
      found[0] = { ...found[0], ...said("Filed demo-1 again.") };
      const pending = redraw();
      const close = el.querySelector<HTMLButtonElement>(".drawer button.close")!;
      close.focus();
      await pending;
      expect(document.activeElement).toBe(close);
    } finally {
      host.remove();
    }
  });

  it("keeps a contextual accessible name while expanding and collapsing a mention", async () => {
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions, show: vi.fn() });
    document.body.append(el);
    try {
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
      await openBead("demo-1");
      el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
      const expand = el.querySelector<HTMLButtonElement>('.mention-expand[data-msg="m1"]')!;
      const label = expand.getAttribute("aria-label");
      expect(label).toBe(`Message from Sam: ${expand.textContent}`);
      expect(label).toContain(expand.textContent);
      const body = document.getElementById(expand.getAttribute("aria-controls")!)!;
      expect(body).not.toBeNull();
      expect(body.hidden).toBe(true);
      expand.click();
      expect(expand.getAttribute("aria-label")).toBe(label);
      expect(label).toContain(expand.textContent);
      expect(expand.getAttribute("aria-expanded")).toBe("true");
      expect(body.hidden).toBe(false);
      expand.click();
      expect(expand.getAttribute("aria-label")).toBe(label);
      expect(expand.getAttribute("aria-expanded")).toBe("false");
      expect(body.hidden).toBe(true);
    } finally {
      el.remove();
    }
  });

  it("expands a message in place, with a separate msg control to show it in chat", async () => {
    const show = vi.fn();
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions, show });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    const toggle = el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!;
    expect(toggle.textContent).toBe("Mentioned in chat (2)");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(".drawer .mentions-list")).toBeNull();
    document.body.append(el);
    try {
      toggle.click();
      expect(document.activeElement?.classList.contains("mentions-toggle")).toBe(true);
    } finally {
      el.remove();
    }
    const items = [...el.querySelectorAll<HTMLButtonElement>(".drawer .mentions-list .mention-expand")];
    expect(items.map((b) => b.querySelector(".snippet")?.textContent)).toEqual(["Filed task-1 for the blue button.", "is task-1 done?"]);
    expect(items[1].closest("li")!.querySelector(".who b")?.textContent).toBe("Sam");
    expect(el.querySelector(".drawer .mentions-toggle")!.getAttribute("aria-expanded")).toBe("true");
    items[1].click();
    expect(show).not.toHaveBeenCalled();
    expect(items[1].getAttribute("aria-expanded")).toBe("true");
    const entry = items[1].closest("li")!;
    expect(entry.querySelector(".mention-full")?.textContent).toContain("is task-1 done?");
    expect(entry.querySelector(".mention-full .bead-pill")?.textContent).toBe("task-1");
    const jump = entry.querySelector<HTMLButtonElement>(".mention-jump")!;
    expect(jump.textContent).toBe("msg");
    jump.click();
    expect(show).toHaveBeenCalledWith("m1");
    // Another card starts collapsed, and says when nothing names it.
    await openBead("demo-9");
    expect(el.querySelector(".drawer .mentions-toggle")).toBeNull();
    expect(el.querySelector(".drawer .mentions-none")?.textContent).toBe("Not mentioned in chat.");
    await openBead("demo-1");
    expect(el.querySelector(".drawer .mentions-list")).toBeNull();
  });

  it("expands beyond the snippet and keeps full Markdown across chat-only updates", async () => {
    const { beadMentions } = await import("./thread");
    const text = `demo-1: ${"context ".repeat(40)}\n\n**Full ending**\n\n- final item`;
    const turn = { id: "m1", at: 1, text, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] };
    let found = beadMentions([turn as never], "demo-1");
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions: () => found, show: vi.fn() });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
    el.querySelector<HTMLButtonElement>(".mention-expand")!.click();
    expect(el.querySelector(".mention-full strong")?.textContent).toBe("Full ending");
    expect(el.querySelector(".mention-full li")?.textContent).toBe("final item");
    found = beadMentions([{ ...turn, text: text.replace("Full ending", "Updated ending") } as never], "demo-1");
    boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions: () => found, show: vi.fn() });
    expect(el.querySelector(".mention-full strong")?.textContent).toBe("Updated ending");
    expect(el.querySelector(".mention-expand")?.getAttribute("aria-expanded")).toBe("true");
    el.querySelector<HTMLButtonElement>(".mention-expand")!.click();
    expect(el.querySelector<HTMLElement>(".mention-full")?.hidden).toBe(true);
  });

  it("draws each message's Markdown, not its markers, and the board's ids as pills inside the row", async () => {
    const { beadMentions } = await import("./thread");
    const found = beadMentions([{ id: "m1", at: 1, text: "**Filed:** demo-1 and demo-9, run `npm test`; demo-404 isn't one.", label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] } as never], "demo-1");
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions: () => found, show: vi.fn() });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!.click();
    const snippet = el.querySelector(".drawer .mentions-list .snippet")!;
    expect(snippet.textContent).toBe("Filed: task-1 and task-9, run npm test; demo-404 isn't one.");
    expect(snippet.querySelector("strong")?.textContent).toBe("Filed:");
    expect(snippet.querySelector("code")?.textContent).toBe("npm test");
    const pills = [...snippet.querySelectorAll(".bead-pill")];
    expect(pills.map((p) => p.textContent)).toEqual(["task-1", "task-9"]);
    expect(pills[0].querySelector(".dot")).not.toBeNull();
    // The row is the one button: nothing clickable inside it.
    expect(snippet.querySelector("button, a")).toBeNull();
  });
});

describe("epic rank", () => {
  const proj: Project = { id: "rk", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
  const epic = (id: string, rank: number | null, over: Partial<Bead> = {}): Bead => ({ ...beads[0], id, title: `Epic ${id}`, issue_type: "epic", rank, ...over });
  /** A fake `bd` that stores each rank write, as `--set-metadata rank=N` would. */
  const setup = (all: Bead[], room = false) => {
    const store = all.map((b) => ({ ...b }));
    const writes: { bead: string; rank: number | null }[] = [];
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") return store.map((b) => ({ ...b }));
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
    return { el, writes, store };
  };
  const order = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(".epics .epic")].map((e) => `${e.querySelector(".rank")?.textContent} ${e.dataset.epic}`);

  afterEach(() => document.body.replaceChildren());

  it("shows #1…#N down the column in rank order, unranked epics after", async () => {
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
    // Picking a rank must not also toggle the epic filter.
    menu.querySelectorAll("button")[0].click();
    expect(el.querySelector(".rank-menu")).toBeNull();
    expect(order(el)).toEqual(["#1 e-c", "#2 e-a", "#3 e-b", "#4 e-d"]);
    await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("to #1"));
    expect(writes).toEqual([
      { bead: "e-c", rank: 1 },
      { bead: "e-a", rank: 2 },
      { bead: "e-b", rank: 3 },
    ]);
    expect(el.querySelector(".epic.on")).toBeNull();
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
  });

  it("drops a dragged epic between the others", async () => {
    const { el, writes } = setup([epic("e-a", 1), epic("e-b", 2), epic("e-c", 3)]);
    await vi.waitFor(() => expect(order(el)).toHaveLength(3));
    // happy-dom lays nothing out: stack the cards 100px apart.
    el.querySelectorAll<HTMLElement>(".epics .epic").forEach((e, i) => {
      e.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80, left: 0, right: 200, width: 200, x: 0, y: i * 100, toJSON: () => ({}) });
    });
    const ptr = (type: string, y: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: y });
    const c = el.querySelector<HTMLElement>('[data-epic="e-c"]')!;
    c.dispatchEvent(ptr("pointerdown", 210));
    window.dispatchEvent(ptr("pointermove", 20));
    expect(el.querySelector('[data-epic="e-a"]')!.classList.contains("drop-before")).toBe(true);
    window.dispatchEvent(ptr("pointerup", 20));
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    expect(order(el)).toEqual(["#1 e-c", "#2 e-a", "#3 e-b"]);
    expect(document.querySelector(".epic-ghost")).toBeNull();
  });

  it("numbers only open epics when a closed one with a rank is the filter", async () => {
    const { el, store } = setup([epic("e-x", 1), epic("e-a", 2), epic("e-b", 3)]);
    await vi.waitFor(() => expect(order(el)).toHaveLength(3));
    el.querySelector<HTMLElement>('[data-epic="e-x"]')!.click();
    store[0].status = "closed";
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(el.querySelector('[data-epic="e-x"] .rank')).toBeNull());
    expect(el.querySelector('[data-epic="e-a"] .rank')!.textContent).toBe("#1");
    expect(el.querySelector('[data-epic="e-b"] .rank')!.textContent).toBe("#2");
  });

  it("leaves the order alone when the drag is cancelled", async () => {
    const { el, writes } = setup([epic("e-a", 1), epic("e-b", 2)]);
    await vi.waitFor(() => expect(order(el)).toHaveLength(2));
    const ptr = (type: string, y: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: y });
    el.querySelector<HTMLElement>('[data-epic="e-b"]')!.dispatchEvent(ptr("pointerdown", 150));
    window.dispatchEvent(ptr("pointermove", 0));
    expect(document.querySelector(".epic-ghost")).not.toBeNull();
    window.dispatchEvent(ptr("pointercancel", 0));
    expect(document.querySelector(".epic-ghost")).toBeNull();
    expect(document.documentElement.classList.contains("yk-card-drag")).toBe(false);
    window.dispatchEvent(ptr("pointerup", 0));
    await new Promise((r) => setTimeout(r, 20));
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
    await vi.waitFor(() => expect(el.querySelector(".board-toast")?.textContent).toContain("Couldn't change e-a"));
    await vi.waitFor(() => expect(order(el)).toEqual(["#1 e-a", "#2 e-c", "#3 e-b"]));
    expect(log).toEqual(["e-b=1", "e-a=1", "e-b=3"]);
    expect(store.map((b) => `${b.id}=${b.rank}`)).toEqual(["e-a=1", "e-b=3", "e-c=2"]);
    // The queue isn't stuck: the next move is stored.
    failOn = "";
    log.length = 0;
    pick("e-b", 0);
    await vi.waitFor(() => expect(store.map((b) => `${b.id}=${b.rank}`)).toEqual(["e-a=2", "e-b=1", "e-c=3"]));
  });

  it("shows an epic holding an open P0 first, marked, and keeps its #N; a drop above it means #1", async () => {
    const urgent = { ...beads[0], id: "t-0", title: "Fix the outage", priority: 0, parent: "e-c" };
    const { el, writes } = setup([epic("e-a", 1), epic("e-b", 2), epic("e-c", 3), urgent]);
    await vi.waitFor(() => expect(order(el)).toHaveLength(3));
    expect(order(el)).toEqual(["#3 e-c", "#1 e-a", "#2 e-b"]);
    expect(el.querySelector('[data-epic="e-c"] .p0-inside')?.textContent).toBe("P0 inside");
    expect(el.querySelector('[data-epic="e-a"] .p0-inside')).toBeNull();
    // The menu lists places in rank order, whatever the column shows first.
    el.querySelector<HTMLElement>('[data-epic="e-a"] .rank')!.click();
    expect([...el.querySelectorAll(".rank-menu button")].map((b) => b.textContent)).toEqual(["#1", "#2Epic e-b", "#3Epic e-c"]);
    el.querySelector<HTMLElement>('[data-epic="e-a"] .rank')!.click();
    // Drag e-b to the top of the column, above the P0 epic: it becomes #1.
    el.querySelectorAll<HTMLElement>(".epics .epic").forEach((e, i) => {
      e.getBoundingClientRect = () => ({ top: i * 100, height: 80, bottom: i * 100 + 80, left: 0, right: 200, width: 200, x: 0, y: i * 100, toJSON: () => ({}) });
    });
    const ptr = (type: string, y: number) => new PointerEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: y });
    el.querySelector<HTMLElement>('[data-epic="e-b"]')!.dispatchEvent(ptr("pointerdown", 210));
    window.dispatchEvent(ptr("pointermove", 5));
    expect(el.querySelector('[data-epic="e-c"]')!.classList.contains("drop-before")).toBe(true);
    window.dispatchEvent(ptr("pointerup", 5));
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes).toEqual([
      { bead: "e-b", rank: 1 },
      { bead: "e-a", rank: 2 },
    ]);
    // e-c's stored rank never changes for its P0.
    await vi.waitFor(() => expect(order(el)).toEqual(["#3 e-c", "#1 e-b", "#2 e-a"]));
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

describe("plain references in task text", () => {
  const target = { ...beads[0], id: "demo-2", title: "Finish setup" };
  const subject = { ...beads[0], description: "Waiting for demo-2; review yoke-is/yoke#48. Set YOKE_CLERK_ISSUER in clerk.json.", dependencies: [{ depends_on_id: "demo-2", type: "blocks" }] };
  async function draw() {
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => cmd === "beads_list" ? [subject, target] : cmd === "bead_show" ? { bead: args!.bead === target.id ? target : subject, comments: [{ author: "AD", text: "See demo-2 and yoke-is/yoke#49; copy YOKE_CLERK_ISSUER.", created_at: null }] } : null);
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
    return { el, call };
  }

  it("opens a dependency pill on a Board card without opening the containing card", async () => {
    const { el, call } = await draw();
    const card = el.querySelector<HTMLElement>('[data-bead-id="demo-1"]')!;
    const pill = card.querySelector<HTMLElement>(".why .bead-pill")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toBe("task-2");
    expect(pill.title).toContain("demo-2");
    expect(card.tagName).toBe("ARTICLE");
    expect(card.getAttribute("role")).toBeNull();
    pill.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-2" }));
    expect(call).not.toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-1" });
    expect(card.querySelector("button.t")?.getAttribute("type")).toBe("button");
    card.querySelector<HTMLButtonElement>("button.t")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-1" }));
  });

  it("renders bead and PR references in descriptions and comments without backticks", async () => {
    const { el, call } = await draw();
    await openBead("demo-1");
    for (const selector of [".drawer .desc", ".drawer .comment"]) {
      const text = el.querySelector(selector)!;
      expect(text.querySelector(".bead-pill")).not.toBeNull();
      const pr = text.querySelector<HTMLButtonElement>(".pr-pill")!;
      expect(pr).not.toBeNull();
      expect(pr.querySelector("svg")).not.toBeNull();
      pr.click();
    }
    expect(call).toHaveBeenCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/48" });
    expect(call).toHaveBeenCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/49" });
  });

  it("styles bare identifiers and filenames as code and copies exactly the identifier", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { el } = await draw();
    await openBead("demo-1");
    const chips = [...el.querySelectorAll<HTMLElement>(".desc .code-chip")];
    expect(chips.map((c) => c.querySelector("code")!.textContent)).toEqual(["YOKE_CLERK_ISSUER", "clerk.json"]);
    chips[0].querySelector<HTMLButtonElement>(".copy")!.click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith("YOKE_CLERK_ISSUER"));
    write.mockRestore();
  });
});

describe("whose agent has a card", () => {
  const working = { ...beads[0], id: "demo-3", title: "Wire the relay", status: "in_progress", assignee: "DROdio" };
  const idle = { ...beads[0], id: "demo-4", title: "Pick a colour", assignee: "Pat" };
  const workers = () =>
    new Map([["demo-3", [{ agent: "Builder", owner: { name: "DROdio", this_mac: false } }]]]);
  const draw = async (w?: typeof workers) => {
    const call = vi.fn(async () => [working, idle]);
    const el = boardView(room, call as never, true, undefined, undefined, undefined, w);
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-3"]')).not.toBeNull());
    return el;
  };

  it("names the agent on a card and whose agent it is; a card no agent is on keeps bd's assignee", async () => {
    const el = await draw(workers);
    expect(el.querySelector('[data-bead-id="demo-3"] .worker')?.textContent).toBe("Builder · DROdio's agent");
    // bd's assignee is the shared git user, the agent's owner: not said twice.
    expect(el.querySelector('[data-bead-id="demo-3"] .assignee')).toBeNull();
    expect(el.querySelector('[data-bead-id="demo-4"] .worker')).toBeNull();
    expect(el.querySelector('[data-bead-id="demo-4"] .assignee')?.textContent).toBe("Pat");
  });

  it("takes bd's assignee for the owner whatever its case", async () => {
    const el = await draw(() => new Map([["demo-3", [{ agent: "Builder", owner: { name: "drodio", this_mac: true } }]]]));
    expect(el.querySelector('[data-bead-id="demo-3"] .assignee')).toBeNull();
  });

  it("keeps a person assigned in bd beside an agent that isn't theirs", async () => {
    const el = await draw(() => new Map([["demo-4", [{ agent: "Builder", owner: { name: "DROdio", this_mac: false } }]]]));
    expect(el.querySelector('[data-bead-id="demo-4"] .worker')?.textContent).toBe("Builder · DROdio's agent");
    expect(el.querySelector('[data-bead-id="demo-4"] .assignee')?.textContent).toBe("Pat");
  });

  it("redraws a card when an agent moves onto it, though nothing changed in bd", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let now = new Map<string, { agent: string; owner: { name: string; this_mac: boolean } }[]>();
      const el = await draw(() => now);
      expect(el.querySelector(".worker")).toBeNull();
      now = new Map([["demo-4", [{ agent: "Builder", owner: { name: "DROdio", this_mac: false } }]]]);
      await vi.advanceTimersByTimeAsync(POLL_MS + 1);
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-4"] .worker')?.textContent).toBe("Builder · DROdio's agent"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("says in the card's detail which agent works on it and whose it is, beside bd's assignee", async () => {
    const el = await draw(workers);
    await openBead("demo-3");
    const dl = el.querySelector(".drawer dl")!;
    const rows = [...dl.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(rows).toContainEqual(["Assignee", "DROdio"]);
    expect(rows).toContainEqual(["Agent", "Builder · DROdio's agent"]);
    await openBead("demo-4");
    expect([...el.querySelectorAll(".drawer dt")].map((d) => d.textContent)).not.toContain("Agent");
  });

  it("without agents to go by, shows bd's assignee as before", async () => {
    const el = await draw();
    expect(el.querySelector('[data-bead-id="demo-3"] .s')?.textContent).toContain("DROdio");
    expect(el.querySelector(".worker")).toBeNull();
  });
});

describe("message references in task text", () => {
  it("opens the cited message from descriptions and comments with a chat pill", async () => {
    const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
    const bead = { ...beads[0], description: `See Yoke msg ${id}.` };
    const show = vi.fn();
    const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "AD", text: `Yoke msg ${id}`, created_at: null }] });
    const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show });
    await openBead(bead.id);
    const pills = [...el.querySelectorAll<HTMLButtonElement>(".drawer .msg-pill")];
    expect(pills).toHaveLength(2);
    for (const pill of pills) {
      expect(pill.textContent).toBe("msg-BT3DPGM");
      expect(pill.querySelector("svg")).not.toBeNull();
      pill.click();
    }
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledWith(id);
  });
});


describe("memory references on the board", () => {
  it("opens the full memory key from description and comment pills", async () => {
    const bead = { ...beads[0], description: "See mem:crawl-cap." };
    const memory = vi.fn();
    const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? [bead] : { bead, comments: [{ author: "AD", text: "mem:crawl-cap", created_at: null }] });
    const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, { mentions: () => [], show: () => {}, memory });
    await openBead(bead.id);
    const pills = [...el.querySelectorAll<HTMLButtonElement>(".drawer .mem-pill")];
    expect(pills).toHaveLength(2);
    for (const pill of pills) {
      expect(pill.textContent).toBe("mem-crawl-cap");
      expect(pill.querySelector("svg")).not.toBeNull();
      pill.click();
    }
    expect(memory).toHaveBeenCalledTimes(2);
    expect(memory).toHaveBeenCalledWith("crawl-cap");
  });
});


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
