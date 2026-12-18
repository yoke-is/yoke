// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { boardView, stopBoard } from "./board";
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
const choose = (el: HTMLElement, name: string, value: string) => {
  const pick = el.querySelector<HTMLSelectElement>(`.board-facets select[name="facet-${name}"]`)!;
  pick.value = value;
  pick.dispatchEvent(new Event("change"));
};

describe("Board filters for size, priority and risk", () => {
  it("narrows the lanes, shows each choice as a pill, keeps a card waiting on its person, and clears", async () => {
    const el = boardView(project, vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : null)) as never, false);
    await vi.waitFor(() => expect(cards(el)).toEqual(["medium-p2", "small-p1", "small-p3", "waits"]));

    choose(el, "size", "S");
    expect(cards(el)).toEqual(["small-p1", "small-p3", "waits"]);
    expect(el.querySelector('.board-facets .facet-chip[data-facet="size"]')?.textContent).toBe("size:S");
    expect(el.querySelector(".lane-backlog .more")?.textContent).toBe("1 hidden by the filters");

    choose(el, "priority", "1");
    expect(cards(el)).toEqual(["small-p1", "waits"]);
    expect(el.querySelector('.board-facets .facet-chip[data-facet="priority"]')?.textContent).toBe("P1");

    choose(el, "priority", "");
    choose(el, "risk", "low");
    expect(cards(el)).toEqual(["small-p3", "waits"]);
    // The risk filter's pill is the same pill the card shows.
    const chip = el.querySelector('.board-facets .facet-chip[data-facet="risk"] .risk-pill');
    const onCard = el.querySelector('.card[data-bead="small-p3"] .risk-pill');
    expect([chip?.textContent, chip?.className]).toEqual([onCard?.textContent, onCard?.className]);
    expect(chip?.textContent).toBe("Low");

    // The choice stays for this project on this Mac.
    expect(JSON.parse(localStorage.getItem("yoke.board.facets.facets")!)).toEqual({ size: "S", priority: null, risk: "low" });

    el.querySelector<HTMLButtonElement>('.board-facets .facet-chip[data-facet="risk"] .facet-clear')!.click();
    expect(cards(el)).toEqual(["small-p1", "small-p3", "waits"]);
    el.querySelector<HTMLButtonElement>(".board-facets button.clear")!.click();
    expect(cards(el)).toEqual(["medium-p2", "small-p1", "small-p3", "waits"]);
    expect(el.querySelector(".board-facets .facet-chip")).toBeNull();
  });

  it("opens with the filters saved for the project", async () => {
    localStorage.setItem("yoke.board.facets.facets", JSON.stringify({ size: "M", priority: null, risk: null }));
    const el = boardView(project, vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : null)) as never, false);
    await vi.waitFor(() => expect(cards(el)).toEqual(["medium-p2", "waits"]));
    expect(el.querySelector<HTMLSelectElement>('select[name="facet-size"]')!.value).toBe("M");
  });

  it("draws risk as one purple-outlined pill, with no per-level colours", () => {
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    expect(css).toMatch(/\.board-view \.risk-pill \{[^}]*border: 1px solid #7c3aed/);
    expect(css).not.toMatch(/risk-pill[^{]*\[data-risk/);
    expect(css).not.toMatch(/task-risk/);
  });
});
