// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdForPress, installPressHold, PRESS_HOLD_MS, resetPressHold } from "./pressHold";

let now = 0;
installPressHold(document);
beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  document.body.innerHTML = `<button id="b">Go</button><div id="d">text</div>`;
});
afterEach(() => {
  resetPressHold();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const fire = (type: string, id: string, x = 10, y = 10) =>
  document.getElementById(id)!.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }));

it("holds a redraw during a click on a button and runs it once, after the click", () => {
  const draw = vi.fn();
  fire("pointerdown", "b");
  expect(holdForPress(draw)).toBe(true);
  expect(holdForPress(draw)).toBe(true);
  fire("pointerup", "b");
  // Not in pointerup itself: the click comes right after it, on the same elements.
  expect(draw).not.toHaveBeenCalled();
  vi.advanceTimersByTime(0);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(holdForPress(draw)).toBe(false);
});

it("doesn't hold for a press on something that isn't clickable", () => {
  fire("pointerdown", "d");
  expect(holdForPress(vi.fn())).toBe(false);
});

it("lets a drag redraw at once", () => {
  const draw = vi.fn();
  fire("pointerdown", "b");
  expect(holdForPress(draw)).toBe(true);
  fire("pointermove", "b", 30, 10);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(holdForPress(draw)).toBe(false);
});

it("never holds redraws for good when a press doesn't end", () => {
  const draw = vi.fn();
  fire("pointerdown", "b");
  expect(holdForPress(draw)).toBe(true);
  now += PRESS_HOLD_MS;
  vi.advanceTimersByTime(PRESS_HOLD_MS);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(holdForPress(draw)).toBe(false);
});

it("a press that has run out holds nothing", () => {
  fire("pointerdown", "b");
  now += PRESS_HOLD_MS + 1;
  expect(holdForPress(vi.fn())).toBe(false);
});

it("render() waits for the click, then draws once", async () => {
  const { onRender, render } = await import("./app");
  const drawn = vi.fn();
  onRender(drawn);
  fire("pointerdown", "b");
  render();
  render();
  expect(drawn).not.toHaveBeenCalled();
  fire("pointerup", "b");
  vi.advanceTimersByTime(0);
  expect(drawn).toHaveBeenCalledTimes(1);
  onRender(() => {});
});
