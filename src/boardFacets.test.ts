// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { boardFilters, boardView, stopBoard } from "./board";
import type { Project } from "./logic";

const project: Project = { id: "facets", name: "Facets", folder: "/work", kitchen: { host: "this Mac", name: "kitchen" } };
const task = (id: string, priority: number, labels: string[]) => ({
  id, title: id, description: "", status: "open", issue_type: "task", priority, assignee: null, labels, parent: null,
  dependencies: [], created_at: null, updated_at: null, closed_at: null,
});
const beads = [
  task("small-p1", 1, ["size:S", "risk:medium"]),
  task("medium-p2", 2, ["size:M", "risk:high"]),
  task("small-p3", 3, ["size:S", "risk:low"]),
  task("waits", 4, ["needs-you", "size:XL"]),
];
afterEach(() => {
  stopBoard();
  localStorage.clear();
});

const cards = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(".lanes .card[data-bead]")].map((c) => c.dataset.bead).sort();
const filters = () => boardFilters(project.id)!;
const button = (name: string) => filters().querySelector<HTMLButtonElement>(`button[name="filter-${name}"]`)!;
const choose = (name: string, value: string) => {
  button(name).click();
  filters().querySelector<HTMLButtonElement>(`.board-filter-menu .filter-item[data-value="${value}"]`)!.click();
};

describe("Board filters for size, priority and risk", () => {
  it("narrows the lanes, shows each choice on its button, keeps a card waiting on its person, and clears", async () => {
    const el = boardView(project, vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : null)) as never, false);
    await vi.waitFor(() => expect(cards(el)).toEqual(["medium-p2", "small-p1", "small-p3", "waits"]));

    choose("size", "S");
    expect(cards(el)).toEqual(["small-p1", "small-p3", "waits"]);
    expect(button("size").textContent).toBe("Size:S");
    expect(el.querySelector(".lane-backlog .more")?.textContent).toBe("1 hidden by the filters");

    choose("priority", "1");
    expect(cards(el)).toEqual(["small-p1", "waits"]);
    expect(button("priority").textContent).toBe("Priority:P1");

    choose("priority", "");
    expect(button("priority").textContent).toBe("Priority");
    choose("risk", "low");
    expect(cards(el)).toEqual(["small-p3", "waits"]);
    // The risk filter's pill is the same pill the card shows.
    const chip = button("risk").querySelector(".risk-pill");
    const onCard = el.querySelector('.card[data-bead="small-p3"] .risk-pill');
    expect([chip?.textContent, chip?.className]).toEqual([onCard?.textContent, onCard?.className]);
    expect(chip?.textContent).toBe("Low");

    // The choice stays for this project on this Mac.
    expect(JSON.parse(localStorage.getItem("yoke.board.facets.facets")!)).toEqual({ size: "S", priority: null, risk: "low" });

    filters().querySelector<HTMLButtonElement>('.filter-menu-wrap[data-filter="risk"] .facet-clear')!.click();
    expect(cards(el)).toEqual(["small-p1", "small-p3", "waits"]);
    filters().querySelector<HTMLButtonElement>("button.clear")!.click();
    expect(cards(el)).toEqual(["medium-p2", "small-p1", "small-p3", "waits"]);
    expect(filters().querySelector(".facet-clear")).toBeNull();
  });

  it("opens with no menu open, and each menu closes on a pick, Escape or a click elsewhere", async () => {
    const el = boardView(project, vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : null)) as never, false);
    document.body.append(el, filters());
    await vi.waitFor(() => expect(cards(el)).toHaveLength(4));
    const menus = () => [...filters().querySelectorAll<HTMLElement>(".board-filter-menu")].map((m) => m.getAttribute("aria-label"));
    expect([...filters().querySelectorAll("button.filter-btn")].map((b) => b.getAttribute("name"))).toEqual(["filter-show", "filter-size", "filter-priority", "filter-risk", "filter-stale"]);
    expect(menus()).toEqual([]);

    button("size").click();
    expect(menus()).toEqual(["Size"]);
    expect(button("size").getAttribute("aria-expanded")).toBe("true");
    expect([...filters().querySelectorAll(".filter-item")].map((i) => `${i.textContent}:${i.getAttribute("aria-pressed")}`)).toEqual(["Any:true", "XS:false", "S:false", "M:false", "L:false", "XL:false"]);
    filters().querySelector<HTMLButtonElement>('.filter-item[data-value="M"]')!.click();
    expect(menus()).toEqual([]);
    expect(document.activeElement).toBe(button("size"));

    button("risk").click();
    filters().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menus()).toEqual([]);
    expect(document.activeElement).toBe(button("risk"));

    button("priority").click();
    expect(menus()).toEqual(["Priority"]);
    el.querySelector<HTMLElement>(".card")!.click();
    expect(menus()).toEqual([]);
    el.remove();
  });

  it("opens with the filters saved for the project", async () => {
    localStorage.setItem("yoke.board.facets.facets", JSON.stringify({ size: "M", priority: null, risk: null }));
    const el = boardView(project, vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : null)) as never, false);
    await vi.waitFor(() => expect(cards(el)).toEqual(["medium-p2", "waits"]));
    expect(button("size").textContent).toBe("Size:M");
  });

  it("draws risk as one purple-outlined pill, with no per-level colours", () => {
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.board-view \.risk-pill, \.board-filters \.risk-pill \{[^}]*border: 1px solid var\(--risk\)/);
    expect(css).not.toMatch(/risk-pill[^{]*\[data-risk/);
    expect(css).not.toMatch(/task-risk/);
  });
});
