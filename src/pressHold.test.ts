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
/** A press, and the task after it, when its hold begins. */
const press = (id: string) => {
  fire("pointerdown", id);
  vi.advanceTimersByTime(0);
};

it("holds a redraw during a click on a button and runs it once, after the click", () => {
  const draw = vi.fn();
  press("b");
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
  press("d");
  expect(holdForPress(vi.fn())).toBe(false);
});

it("lets a drag redraw at once", () => {
  const draw = vi.fn();
  press("b");
  expect(holdForPress(draw)).toBe(true);
  fire("pointermove", "b", 30, 10);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(holdForPress(draw)).toBe(false);
});

it("never holds redraws for good when a press doesn't end", () => {
  const draw = vi.fn();
  press("b");
  expect(holdForPress(draw)).toBe(true);
  now += PRESS_HOLD_MS;
  vi.advanceTimersByTime(PRESS_HOLD_MS);
  expect(draw).toHaveBeenCalledTimes(1);
  expect(holdForPress(draw)).toBe(false);
});

it("a press that has run out holds nothing", () => {
  press("b");
  now += PRESS_HOLD_MS + 1;
  expect(holdForPress(vi.fn())).toBe(false);
});

it("render() waits for the click, then draws once", async () => {
  const { onRender, render } = await import("./app");
  const drawn = vi.fn();
  onRender(drawn);
  press("b");
  render();
  render();
  expect(drawn).not.toHaveBeenCalled();
  fire("pointerup", "b");
  vi.advanceTimersByTime(0);
  expect(drawn).toHaveBeenCalledTimes(1);
  onRender(() => {});
});

it("doesn't hold what the press itself redraws, or a push-to-talk button's", () => {
  const draw = vi.fn();
  let duringPress: boolean | undefined;
  document.getElementById("b")!.addEventListener("pointerdown", () => (duringPress = holdForPress(draw)), { once: true });
  press("b");
  expect(duringPress).toBe(false);
  resetPressHold();
  document.body.innerHTML = `<button id="ptt" data-no-press-hold>Talk</button>`;
  press("ptt");
  expect(holdForPress(draw)).toBe(false);
});

it("a click handler's own render draws at once, with the new page there to focus", async () => {
  const { onRender, render } = await import("./app");
  let drawn = 0;
  onRender(() => {
    drawn++;
    document.body.innerHTML = `<button id="b">Go</button><input id="next">`;
  });
  press("b");
  render();
  expect(drawn).toBe(0);
  let found: Element | null = null;
  document.getElementById("b")!.addEventListener("click", () => {
    render();
    found = document.getElementById("next");
  }, { once: true });
  fire("pointerup", "b");
  document.getElementById("b")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(found).not.toBeNull();
  expect(drawn).toBe(1);
  // What waited was drawn by the handler's render: nothing more after.
  vi.advanceTimersByTime(0);
  expect(drawn).toBe(1);
  onRender(() => {});
});

it("holds a redraw that comes right after the press is handled, before any timer", () => {
  fire("pointerdown", "b");
  // A frame or a due poll can run here, before the press's next task.
  expect(holdForPress(vi.fn())).toBe(true);
});

it("a click on something else doesn't end the hold", () => {
  press("b");
  document.getElementById("d")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(holdForPress(vi.fn())).toBe(true);
});
