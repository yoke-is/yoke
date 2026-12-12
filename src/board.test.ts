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

describe("priority and size on a card", () => {
  const host: Project = { ...room, id: "h1", folder: "/work/p" };
  const task = (id: string, over: Partial<Bead> = {}) => ({ ...beads[0], id, title: id, ...over });

  it("shows a pill per priority: P0 red, P1 purple, P2 blue, P3 gray, P4 outlined", async () => {
    const all = [0, 1, 2, 3, 4].map((p) => task(`p-${p}`, { priority: p }));
    const el = boardView(room, vi.fn(async () => all) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(5));
    const pills = [0, 1, 2, 3, 4].map((p) => el.querySelector<HTMLElement>(`[data-bead-id="p-${p}"] .prio`)!);
    expect(pills.map((x) => [x.textContent, x.style.getPropertyValue("--pc"), x.classList.contains("outline")])).toEqual([
      ["P0 Urgent", "var(--bad, #a61b1b)", false],
      ["P1 High", "#7c3aed", false],
      ["P2 Medium", "#2563eb", false],
      ["P3 Low", "#8c8a82", false],
      ["P4 Someday", "", true],
    ]);
    // A guest sees the pill but can't change it.
    expect(pills[0].getAttribute("role")).toBeNull();
  });

  it("shows the size code from a size: label, and nothing without one", async () => {
    const el = boardView(room, vi.fn(async () => [task("a", { labels: ["size:M"] }), task("b")]) as never, true);
    await vi.waitFor(() => expect(el.querySelectorAll(".card")).toHaveLength(2));
    const a = el.querySelector('[data-bead-id="a"] .size')!;
    expect([a.textContent, a.getAttribute("title")]).toEqual(["M", "Size M: up to a week"]);
    expect(el.querySelector('[data-bead-id="b"] .size')).toBeNull();
  });

  it("changes the priority from the pill's menu with bd, without opening the card", async () => {
    const list = [task("a", { priority: 2 })];
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? list : undefined));
    const el = boardView(host, call as never);
    await vi.waitFor(() => expect(el.querySelector(".card .prio")).not.toBeNull());
    el.querySelector<HTMLElement>(".card .prio")!.click();
    const items = [...el.querySelectorAll<HTMLElement>(".prio-menu [role=menuitemradio]")];
    expect(items.map((i) => [i.textContent, i.getAttribute("aria-checked")])).toEqual([
      ["P0 Urgent", "false"],
      ["P1 High", "false"],
      ["P2 Medium", "true"],
      ["P3 Low", "false"],
      ["P4 Someday", "false"],
    ]);
    items[0].click();
    expect(el.querySelector(".prio-menu")).toBeNull();
    expect(el.querySelector(".card .prio")!.textContent).toBe("P0 Urgent");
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
    expect(el.querySelector(".card .prio")!.textContent).toBe("P2 Medium");
  });
});
