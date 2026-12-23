// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { watchEpicPillOverflow } from "./epicPillOverflow";
it("fades only overflowing columns, updates on the frame after a resize, and disconnects", async () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class { constructor(fn: () => void) { resize = fn; } observe() {} disconnect = disconnect; });
  const frames: FrameRequestCallback[] = [], cancelled: number[] = [];
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => cancelled.push(id));
  const root = document.createElement("div");
  root.innerHTML = '<div class="epic-board titled"><div class="status-col"><button class="bead-pill">task-1</button></div></div>';
  const column = root.querySelector<HTMLElement>(".status-col")!;
  let width = 80;
  Object.defineProperties(column, { scrollWidth: { get: () => 120 }, clientWidth: { get: () => width } });
  try {
    const stop = watchEpicPillOverflow(root);
    await Promise.resolve();
    expect(column.hasAttribute("data-overflow")).toBe(true);
    width = 180; resize(); resize();
    expect(column.hasAttribute("data-overflow"), "nothing is measured in the observer").toBe(true);
    expect(frames).toHaveLength(1);
    frames[0](0);
    expect(column.hasAttribute("data-overflow")).toBe(false);
    resize();
    stop(); expect(cancelled).toEqual([2]); expect(disconnect).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

it("works without ResizeObserver", async () => {
  vi.stubGlobal("ResizeObserver", undefined);
  try { expect(() => watchEpicPillOverflow(document.createElement("div"))()).not.toThrow(); }
  finally { vi.unstubAllGlobals(); }
});
