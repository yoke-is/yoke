// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextFrameUnlessScrolled, whenStill } from "./scrollStill";

let frames: (() => void)[] = [];
beforeEach(() => {
  frames = [];
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) => frames.push(draw));
  document.body.innerHTML = "<div></div>";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Wait on the page's one box; `then` is what waits. */
const wait = () => {
  const then = vi.fn();
  whenStill(document.body.firstElementChild!, () => false, then);
  return then;
};
// As a test file's environment is torn down: what was scheduled still runs, with no page to look at.
const tearDown = () => vi.stubGlobal("document", undefined);

it("runs what waits at the frame after the pause", () => {
  const then = wait();
  vi.runOnlyPendingTimers();
  expect(then).not.toHaveBeenCalled();
  frames[0]();
  expect(then).toHaveBeenCalledTimes(1);
});

it("does nothing once the page is gone while it paused", () => {
  const then = wait();
  expect(vi.getTimerCount()).toBe(1);
  tearDown();
  expect(() => vi.runOnlyPendingTimers()).not.toThrow();
  expect(vi.getTimerCount()).toBe(0);
  expect(frames).toEqual([]);
  expect(then).not.toHaveBeenCalled();
});

it("does nothing once the page is gone while it waited for the frame", () => {
  const then = wait();
  vi.runOnlyPendingTimers();
  tearDown();
  expect(() => frames[0]()).not.toThrow();
  expect(vi.getTimerCount()).toBe(0);
  expect(then).not.toHaveBeenCalled();
});

it("goes on at the next frame, once, unless the reader scrolled before it", () => {
  const el = document.body.firstElementChild as HTMLElement;
  const then = vi.fn();
  nextFrameUnlessScrolled(el, then);
  expect(then).not.toHaveBeenCalled();
  frames.pop()!();
  expect(then).toHaveBeenCalledOnce();
  nextFrameUnlessScrolled(el, then);
  el.dispatchEvent(new Event("wheel"));
  frames.pop()!();
  expect(then).toHaveBeenCalledOnce();
});
