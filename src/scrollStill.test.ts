// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { whenStill } from "./scrollStill";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

const box = () => document.body.appendChild(document.createElement("div"));

it("does nothing once the page is gone, as after a test file's environment is torn down", () => {
  const then = vi.fn();
  whenStill(box(), () => false, then);
  vi.stubGlobal("document", undefined);
  expect(() => vi.runAllTimers()).not.toThrow();
  expect(then).not.toHaveBeenCalled();
});

it("does nothing when the page goes between its pause and its frame", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
  const then = vi.fn();
  whenStill(box(), () => false, then);
  vi.runAllTimers();
  expect(frames).toHaveLength(1);
  vi.stubGlobal("document", undefined);
  expect(() => frames[0](0)).not.toThrow();
  expect(then).not.toHaveBeenCalled();
});

it("runs what waits on a page that is there, and at once for a box taken off it", () => {
  const then = vi.fn();
  const el = box();
  whenStill(el, () => false, then);
  vi.runAllTimers();
  expect(then).toHaveBeenCalledTimes(1);
  whenStill(el, () => false, then);
  el.remove();
  vi.runAllTimers();
  expect(then).toHaveBeenCalledTimes(2);
});
