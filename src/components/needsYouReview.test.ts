// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { needsYouReview, needsYouTasks } from "./needsYouReview";
const app = vi.hoisted(() => ({ render: vi.fn(), setView: vi.fn() }));
const board = vi.hoisted(() => ({ landOn: vi.fn(), openBead: vi.fn() }));
const data = vi.hoisted(() => ({ beadNeedsYou: new Map(), beadMarks: new Map() }));
vi.mock("../app", () => app);
vi.mock("../board", () => board);
vi.mock("../chat", () => ({ chat: data }));
afterEach(() => { data.beadNeedsYou.clear(); data.beadMarks.clear(); needsYouReview("p"); vi.clearAllMocks(); document.body.replaceChildren(); });

const buttonText = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text || b.getAttribute("aria-label") === text)!;

it("counts only tasks labelled needs-you, never an epic, in id order", () => {
  data.beadNeedsYou.set("p", new Set(["t-10", "epic", "t-2"]));
  data.beadMarks.set("p", new Map([["t-10", { epic: false }], ["epic", { epic: true }], ["t-2", { epic: false }]]));
  expect(needsYouTasks("p")).toEqual(["t-2", "t-10"]);
  expect(needsYouTasks("other")).toEqual([]);
});

it("shows nothing when no task needs you", () => {
  data.beadNeedsYou.set("p", new Set(["epic"]));
  data.beadMarks.set("p", new Map([["epic", { epic: true }]]));
  expect(needsYouReview("p")).toBeNull();
});

it("goes through the tasks one at a time in the task panel, stopping at each end", () => {
  data.beadNeedsYou.set("p", new Set(["a", "epic", "b"]));
  data.beadMarks.set("p", new Map([["a", { epic: false }], ["epic", { epic: true }], ["b", { epic: false }]]));
  const draw = () => document.body.replaceChildren(needsYouReview("p")!);
  draw();
  expect(document.body.textContent).toBe("2 tasks need you");
  buttonText("2 tasks need you").click(); draw();
  expect(board.landOn).toHaveBeenLastCalledWith("a");
  expect(board.openBead).toHaveBeenLastCalledWith("a");
  expect(app.setView).toHaveBeenCalledWith("board");
  expect(document.body.textContent).toContain("1 of 2");
  expect(buttonText("Previous task").disabled).toBe(true);
  buttonText("Next task").click(); draw();
  expect(board.openBead).toHaveBeenLastCalledWith("b");
  expect(document.body.textContent).toContain("2 of 2");
  expect(buttonText("Next task").disabled).toBe(true);
  buttonText("Previous task").click(); draw();
  expect(board.openBead).toHaveBeenLastCalledWith("a");
  buttonText("Done").click(); draw();
  expect(document.body.textContent).toBe("2 tasks need you");
  data.beadNeedsYou.set("p", new Set(["b"])); draw();
  expect(document.body.textContent).toBe("1 task needs you");
});

it("keeps the full label as the name and tooltip when only the count shows", () => {
  data.beadNeedsYou.set("p", new Set(["a", "b", "c"]));
  data.beadMarks.set("p", new Map([["a", { epic: false }], ["b", { epic: false }], ["c", { epic: false }]]));
  document.body.replaceChildren(needsYouReview("p")!);
  const start = document.querySelector<HTMLButtonElement>(".review-needs-you")!;
  expect([start.querySelector(".needs-count")?.textContent, start.getAttribute("aria-label"), start.title]).toEqual(["3", "3 tasks need you", "3 tasks need you"]);
  data.beadNeedsYou.set("p", new Set(["a"]));
  document.body.replaceChildren(needsYouReview("p")!);
  const one = document.querySelector<HTMLButtonElement>(".review-needs-you")!;
  expect([one.querySelector(".needs-count")?.textContent, one.getAttribute("aria-label"), one.title, one.textContent]).toEqual(["1", "1 task needs you", "1 task needs you", "1 task needs you"]);
});

it("marks the chip with a hand icon so its count doesn't read as the Board tab's badge", () => {
  data.beadNeedsYou.set("p", new Set(["a"]));
  data.beadMarks.set("p", new Map([["a", { epic: false }]]));
  document.body.replaceChildren(needsYouReview("p")!);
  const start = document.querySelector<HTMLButtonElement>(".review-needs-you")!;
  expect(start.firstElementChild?.tagName.toLowerCase()).toBe("svg");
  expect(start.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  expect(start.querySelector(".needs-count")?.textContent).toBe("1");
});

it("puts the stepping controls in their own group, which styles.css lays under the chip, out of the bar's row", () => {
  data.beadNeedsYou.set("p", new Set(["a", "b"]));
  data.beadMarks.set("p", new Map([["a", { epic: false }], ["b", { epic: false }]]));
  document.body.replaceChildren(needsYouReview("p")!);
  document.querySelector<HTMLButtonElement>(".review-needs-you")!.click();
  document.body.replaceChildren(needsYouReview("p")!);
  const stepper = document.querySelector(".needs-you-review > .review-stepper")!;
  expect([...stepper.children].map((c) => c.textContent || c.getAttribute("aria-label"))).toEqual(["1 of 2", "Previous task", "Next task", "Done"]);
  const css = readFileSync("src/styles.css", "utf8");
  expect(css).toMatch(/\.needs-you-review\s*\{[^}]*position:\s*relative/);
  expect(css).toMatch(/\.needs-you-review \.review-stepper\s*\{[^}]*position:\s*absolute[^}]*top:\s*calc\(100%/);
});
