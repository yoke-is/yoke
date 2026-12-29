// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardFilters, boardView, landOnBlocked, leaveBoard, stopBoard } from "./board";
import { lightCounts, type Bead } from "./boardLogic";
import { beads, hostProject, room } from "./boardTestFixtures";

afterEach(() => { stopBoard(); localStorage.clear(); });

const task = (id: string, over: Partial<Bead> = {}): Bead => ({ ...beads[0], id, title: id, ...over });
const waits = { dependencies: [{ depends_on_id: "free", type: "blocks" }] };
const all = [
  task("epic", { issue_type: "epic" }), task("in-epic", { parent: "epic", status: "blocked" }), task("waits", waits),
  task("labelled", { labels: ["stalled"] }), task("needs", { labels: ["needs-you"] }), task("free"),
  task("done", { status: "closed", labels: ["blocked"] }),
];
const cards = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(".lanes .card")].map((c) => c.dataset.beadId).sort();

it.each([["the owner", hostProject, false], ["an invited person", room, true]])("a blocked count opens the list of exactly the tasks it counts, for %s", async (_who, project, guest) => {
  // Saved filters that would hide some of them.
  localStorage.setItem(`yoke.board.facets.${project.id}`, JSON.stringify({ priority: 4 }));
  const draw = () => boardView(project, vi.fn(async (cmd: string) => (cmd === "beads_list" ? all : null)) as never, guest);
  let el = draw();
  await vi.waitFor(() => expect(cards(el)).toEqual(["needs"]));
  leaveBoard();

  landOnBlocked(project.id);
  el = draw();
  await vi.waitFor(() => expect(cards(el)).toEqual(["in-epic", "labelled", "needs", "waits"]));
  expect(cards(el)).toHaveLength(lightCounts(all).blocked);
  expect([...el.querySelectorAll<HTMLElement>(".lane")].map((l) => l.dataset.column)).toEqual(["blocked"]);
  // Filters that change nothing here aren't offered.
  expect(boardFilters(project.id)!.querySelector(".filter-btn")).toBeNull();

  el.querySelector<HTMLButtonElement>(".board-filter .clear")!.click();
  expect(cards(el)).toEqual(["needs"]);
  // On the Board already on screen, too.
  landOnBlocked(project.id);
  expect(cards(draw())).toHaveLength(4);
});
