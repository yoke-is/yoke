// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";

// A guest's room: no folder, beads from the host's snapshot.
const room: Project = { id: "r1", name: "Shared project", folder: "", kitchen: { host: "the host's Mac", name: "kitchen" } };
const beads = [{ id: "demo-1", title: "Make the button blue", description: "Brand blue.", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];

afterEach(() => stopBoard());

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
    const statuses: [Partial<Bead>, string][] = [
      [{}, "var(--idle, #a8a69f)"],
      [{ labels: ["blocked"] }, "var(--bad, #a61b1b)"],
      [{ status: "in_progress" }, "var(--ok, #2f9e5b)"],
      [{ status: "closed" }, "var(--ink, #15140f)"],
    ];
    const all = statuses.map(([over], i) => ({ ...beads[0], id: `s-${i}`, ...over }));
    const el = boardView(room, vi.fn(async () => all) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(4));
    statuses.forEach(([, color], i) => {
      const card = el.querySelector<HTMLElement>(`[data-bead-id="s-${i}"]`)!;
      expect(card.className).toBe("card");
      expect(card.querySelector<HTMLElement>(".chip")!.style.getPropertyValue("--dot")).toBe(color);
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
    expect(card.querySelector(".kind svg")).not.toBeNull();
    const groups = [...card.querySelectorAll(".strip .g")].map((g) => [g.className, g.querySelectorAll("i").length, g.querySelectorAll("i.empty").length]);
    expect(groups).toEqual([
      ["g g-backlog", 1, 1],
      ["g g-blocked", 1, 1],
      ["g g-in_progress", 1, 0],
      ["g g-done", 2, 0],
    ]);
    expect(card.textContent).toContain("2 of 3 done");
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
    expect(css).toMatch(/\.board-view \.prio \{[^}]*border: 1px solid var\(--pc\)/);
    expect(css).toMatch(/\.board-view \.prio\.outline \{[^}]*border: 1px solid #cfccc4/);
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
});

describe("a card's 'Mentioned in chat' list", () => {
  const two = [beads[0], { ...beads[0], id: "demo-9", title: "Another" }];
  const mentions = (id: string) =>
    id === "demo-1"
      ? [
          { key: "m2#0", who: "AD", at: Date.UTC(2026, 11, 12, 18), snippet: "Filed demo-1 for the blue button." },
          { key: "m1", who: "Sam", at: Date.UTC(2026, 11, 12, 17), snippet: "is demo-1 done?" },
        ]
      : [];

  it("is collapsed with a count, lists each message when opened, and shows the one clicked in the chat", async () => {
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
    const items = [...el.querySelectorAll<HTMLButtonElement>(".drawer .mentions-list button")];
    expect(items.map((b) => b.querySelector(".snippet")?.textContent)).toEqual(["Filed demo-1 for the blue button.", "is demo-1 done?"]);
    expect(items[1].querySelector(".who b")?.textContent).toBe("Sam");
    expect(el.querySelector(".drawer .mentions-toggle")!.getAttribute("aria-expanded")).toBe("true");
    items[1].click();
    expect(show).toHaveBeenCalledWith("m1");
    // Another card starts collapsed, and says when nothing names it.
    await openBead("demo-9");
    expect(el.querySelector(".drawer .mentions-toggle")).toBeNull();
    expect(el.querySelector(".drawer .mentions-none")?.textContent).toBe("Not mentioned in chat.");
    await openBead("demo-1");
    expect(el.querySelector(".drawer .mentions-list")).toBeNull();
  });
});
