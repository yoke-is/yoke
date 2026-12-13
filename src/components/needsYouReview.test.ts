// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { needsYouReview } from "./needsYouReview";
const app = vi.hoisted(() => ({ render: vi.fn(), setView: vi.fn() }));
const board = vi.hoisted(() => ({ landOn: vi.fn(), openBead: vi.fn() }));
const data = vi.hoisted(() => ({ beadNeedsYou: new Map(), beadMarks: new Map() }));
vi.mock("../app", () => app);
vi.mock("../board", () => board);
vi.mock("../chat", () => ({ chat: data }));
afterEach(() => { data.beadNeedsYou.clear(); data.beadMarks.clear(); needsYouReview("p"); vi.clearAllMocks(); document.body.replaceChildren(); });
it("reviews only human-labelled tasks, opens each drawer and respects endpoints", () => {
  data.beadNeedsYou.set("p", new Set(["a", "epic", "b"]));
  data.beadMarks.set("p", new Map([["a", { epic: false }], ["epic", { epic: true }], ["b", { epic: false }]]));
  const draw = () => document.body.replaceChildren(needsYouReview("p")!);
  const click = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!.click();
  draw(); expect(document.body.textContent).toBe("2 tasks need you");
  click("2 tasks need you"); draw();
  expect(board.landOn).toHaveBeenLastCalledWith("a");
  expect(board.openBead).toHaveBeenLastCalledWith("a");
  expect(app.setView).toHaveBeenCalledWith("board");
  expect([...document.querySelectorAll('button')].find(b => b.textContent === "Previous task")!.disabled).toBe(true);
  click("Next task"); draw(); expect(board.openBead).toHaveBeenLastCalledWith("b");
  expect(document.body.textContent).toContain("2 of 2");
  expect([...document.querySelectorAll('button')].find(b => b.textContent === "Next task")!.disabled).toBe(true);
  click("Previous task"); draw(); expect(board.openBead).toHaveBeenLastCalledWith("a");
  data.beadNeedsYou.set("p", new Set(["b"])); draw(); expect(document.body.textContent).toBe("1 task needs you");
});
