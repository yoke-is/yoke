import { afterEach, expect, it, vi } from "vitest";
import { needsYouTasks } from "./needsYouTasks";
const data = vi.hoisted(() => ({ beadNeedsYou: new Map(), beadMarks: new Map() }));
vi.mock("../chat", () => ({ chat: data }));
vi.mock("../app", () => ({ render: vi.fn(), setView: vi.fn() }));
vi.mock("../board", () => ({ landOn: vi.fn(), openBead: vi.fn() }));
afterEach(() => { data.beadNeedsYou.clear(); data.beadMarks.clear(); });

it("counts only tasks labelled needs-you, never an epic, in id order", () => {
  data.beadNeedsYou.set("p", new Set(["t-10", "epic", "t-2"]));
  data.beadMarks.set("p", new Map([["t-10", { epic: false }], ["epic", { epic: true }], ["t-2", { epic: false }]]));
  expect(needsYouTasks("p")).toEqual(["t-2", "t-10"]);
  expect(needsYouTasks("other")).toEqual([]);
});
