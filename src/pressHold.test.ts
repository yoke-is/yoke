// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdForPress, holdWhileSelecting, installPressHold, PRESS_HOLD_MS, resetPressHold, SELECT_HOLD_MS } from "./pressHold";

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

it("holds a redraw of its own for each view that asks, and drawing one leaves the other waiting", () => {
  const app = vi.fn();
  const older = vi.fn();
  const list = vi.fn();
  press("b");
  expect(holdForPress(app)).toBe(true);
  expect(holdForPress(older, "list")).toBe(true);
  expect(holdForPress(list, "list")).toBe(true);
  fire("click", "b");
  // The click's own handler draws the list now, which leaves the app's redraw to come.
  expect(holdForPress(list, "list")).toBe(false);
  fire("pointerup", "b");
  vi.advanceTimersByTime(0);
  expect([app.mock.calls.length, older.mock.calls.length, list.mock.calls.length]).toEqual([1, 0, 0]);

  press("b");
  holdForPress(app);
  holdForPress(list, "list");
  fire("pointerup", "b");
  vi.advanceTimersByTime(0);
  expect([app.mock.calls.length, list.mock.calls.length]).toEqual([2, 1]);
});

it("runs every held redraw when one of them throws", () => {
  const list = vi.fn();
  const report = vi.fn();
  vi.stubGlobal("reportError", report);
  try {
    press("b");
    holdForPress(() => { throw new Error("no draw"); });
    holdForPress(list, "list");
    fire("pointermove", "b", 30, 10);
    expect(list).toHaveBeenCalledTimes(1);
    expect(report.mock.calls.map(([e]) => (e as Error).message)).toEqual(["no draw"]);
  } finally {
    vi.unstubAllGlobals();
  }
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

describe("a press selecting text", () => {
  /** The text-selection handler's mousedown sees a press on text. */
  const select = () => {
    fire("pointerdown", "d");
    holdWhileSelecting();
  };

  it("holds redraws however far the drag goes, and runs the last one after the release", () => {
    const first = vi.fn();
    const last = vi.fn();
    select();
    expect(holdForPress(first)).toBe(true);
    fire("pointermove", "d", 300, 10);
    expect(first).not.toHaveBeenCalled();
    expect(holdForPress(last)).toBe(true);
    now += PRESS_HOLD_MS * 3;
    vi.advanceTimersByTime(PRESS_HOLD_MS * 3);
    expect(last).not.toHaveBeenCalled();
    fire("pointerup", "d", 300, 10);
    vi.advanceTimersByTime(0);
    expect(first).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledTimes(1);
    expect(holdForPress(vi.fn())).toBe(false);
  });

  it("never holds redraws for good when the release is lost", () => {
    const draw = vi.fn();
    select();
    expect(holdForPress(draw)).toBe(true);
    now += SELECT_HOLD_MS;
    vi.advanceTimersByTime(SELECT_HOLD_MS);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(holdForPress(vi.fn())).toBe(false);
  });

  it("ends when the window loses focus mid-drag", () => {
    const draw = vi.fn();
    select();
    expect(holdForPress(draw)).toBe(true);
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(0);
    expect(draw).toHaveBeenCalledTimes(1);
  });
});
