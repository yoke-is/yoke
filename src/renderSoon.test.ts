// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { onRender, render } from "./app";
import { SOON, SOON_BATCH } from "./renderSoon";

const frames = vi.hoisted(() => {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.set(++next, cb), next));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return frames;
});
const frame = () => {
  const due = [...frames.values()];
  frames.clear();
  for (const cb of due) cb(0);
};
afterEach(() => {
  vi.useRealTimers();
  frame();
  // A draw on the real clock, so no test inherits another's batch window or pending read.
  onRender(() => {});
  render();
});

it("tells the dev-only trace hook about every render, and whether it was a SOON one", () => {
  const why = vi.fn();
  (globalThis as { __renderWhy?: (soon: boolean) => void }).__renderWhy = why;
  try {
    render();
    render(SOON);
  } finally {
    delete (globalThis as { __renderWhy?: unknown }).__renderWhy;
  }
  expect(why.mock.calls).toEqual([[false], [true]]);
});

it("draws a burst of background reads once, at the next frame", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const draws = vi.fn();
  render();
  vi.advanceTimersByTime(SOON_BATCH.ms + 1);
  onRender(draws);
  for (let i = 0; i < 10; i++) render(SOON);
  expect(draws).not.toHaveBeenCalled();
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
});

it("draws at once without SOON, and that draw stands in for a pending one", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn();
    onRender(draws);
    render(SOON);
    render();
    expect(draws).toHaveBeenCalledTimes(1);
    frame();
    expect(draws).toHaveBeenCalledTimes(1);
    render(SOON);
    vi.advanceTimersByTime(SOON_BATCH.ms);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("takes only SOON itself as a request to wait: a value passed by .then(render) draws at once", () => {
  const draws = vi.fn();
  onRender(draws);
  render({ soon: true });
  expect(draws).toHaveBeenCalledTimes(1);
});

it("draws background reads that land soon after a draw once, when the batch window ends", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn();
    onRender(draws);
    render(); // the thread arrives
    expect(draws).toHaveBeenCalledTimes(1);
    // Reads land 150 and 250 ms later, in different frames.
    vi.advanceTimersByTime(150);
    render(SOON);
    frame();
    vi.advanceTimersByTime(100);
    render(SOON);
    frame();
    expect(draws).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SOON_BATCH.ms);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
    // A read long after the last draw waits only for the next frame.
    vi.advanceTimersByTime(SOON_BATCH.ms + 1);
    render(SOON);
    frame();
    expect(draws).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("draws a pending background read at once when anything else draws first", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn();
    onRender(draws);
    render();
    render(SOON);
    render();
    expect(draws).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(SOON_BATCH.ms * 2);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
