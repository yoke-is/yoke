// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeOnPressOutside } from "./pressOutside";

let ctl: AbortController;
let menu: HTMLElement;
let outside: HTMLElement;
const close = vi.fn();
const tick = () => new Promise((r) => setTimeout(r));
const fire = (el: Element, ev: Event) => el.dispatchEvent(ev);
const down = (el: Element, button = 0) => fire(el, new PointerEvent("pointerdown", { bubbles: true, button }));
const up = (el: Element, button = 0, pointerType = "mouse") => fire(el, new PointerEvent("pointerup", { bubbles: true, button, pointerType }));

beforeEach(() => {
  close.mockReset();
  ctl = new AbortController();
  menu = document.body.appendChild(document.createElement("div"));
  outside = document.body.appendChild(document.createElement("main"));
});
afterEach(() => {
  ctl.abort();
  document.body.replaceChildren();
});
const start = () => closeOnPressOutside((t) => t instanceof Node && menu.contains(t), close, ctl.signal);

it("closes once a click outside is done, not on the press, and not for a click inside", async () => {
  start();
  down(outside);
  await tick();
  expect(close).not.toHaveBeenCalled();
  // A browser sends a mouse's release and its click in one task.
  up(outside);
  fire(outside, new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(close).not.toHaveBeenCalled();
  await tick();
  expect(close).toHaveBeenCalledTimes(1);
  down(menu);
  up(menu);
  fire(menu, new MouseEvent("click", { bubbles: true, detail: 1 }));
  await tick();
  expect(close).toHaveBeenCalledTimes(1);
});

it("ends the press on a context menu that took the release, as WebKit's does", async () => {
  const press = start();
  down(outside, 2);
  expect(press.pressing()).toBe(true);
  fire(outside, new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
  expect(press.pressing()).toBe(false);
  await tick();
  expect(close).toHaveBeenCalledTimes(1);
});

it("leaves the menu open after a press outside that ended without a click, on a key's click or a key's context menu", async () => {
  start();
  for (const [key, end] of [["Enter", new MouseEvent("click", { bubbles: true, detail: 0 })], ["F10", new MouseEvent("contextmenu", { bubbles: true })]] as const) {
    down(outside);
    up(outside);
    fire(outside, new KeyboardEvent("keydown", { bubbles: true, key }));
    fire(outside, end);
    await tick();
    expect(close, `${key} then ${end.type}`).not.toHaveBeenCalled();
  }
  // A script's or assistive technology's click comes with no key at all.
  down(outside);
  up(outside);
  fire(outside, new MouseEvent("click", { bubbles: true, detail: 0 }));
  await tick();
  expect(close, "a click with detail 0").not.toHaveBeenCalled();
});

it("forgets a press the pointer cancelled", async () => {
  const press = start();
  down(outside);
  fire(outside, new PointerEvent("pointercancel", { bubbles: true }));
  expect(press.pressing()).toBe(false);
  fire(outside, new MouseEvent("click", { bubbles: true, detail: 1 }));
  await tick();
  expect(close).not.toHaveBeenCalled();
});

it("stops listening once its signal aborts", async () => {
  start();
  ctl.abort();
  down(outside);
  up(outside);
  fire(outside, new MouseEvent("click", { bubbles: true, detail: 1 }));
  await tick();
  expect(close).not.toHaveBeenCalled();
});

it("still closes after a Shift-click outside: a key pressed during the press leaves it be", async () => {
  start();
  down(outside);
  fire(outside, new KeyboardEvent("keydown", { bubbles: true, key: "Shift" }));
  up(outside);
  fire(outside, new MouseEvent("click", { bubbles: true, detail: 1, shiftKey: true }));
  await tick();
  expect(close).toHaveBeenCalledTimes(1);
});

it("closes after a press outside that is released with no click, as on a disabled control", async () => {
  start();
  down(outside);
  await tick();
  expect(close, "still held").not.toHaveBeenCalled();
  up(outside);
  expect(close, "not on the release itself").not.toHaveBeenCalled();
  await tick();
  expect(close).toHaveBeenCalledTimes(1);
  down(menu);
  up(menu);
  await tick();
  expect(close, "a press inside").toHaveBeenCalledTimes(1);
});

it("waits for a tap's click, which can come after the release, and closes once", () => {
  vi.useFakeTimers();
  try {
    start();
    down(outside);
    up(outside, 0, "touch");
    vi.advanceTimersByTime(300);
    expect(close, "the click may still come").not.toHaveBeenCalled();
    fire(outside, new MouseEvent("click", { bubbles: true, detail: 1 }));
    vi.advanceTimersByTime(1000);
    expect(close).toHaveBeenCalledTimes(1);
    // A tap on a disabled control gets no click.
    down(outside);
    up(outside, 0, "touch");
    vi.advanceTimersByTime(1000);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("doesn't close during a second press that began before a tap's wait was over", () => {
  vi.useFakeTimers();
  try {
    start();
    down(outside);
    up(outside, 0, "touch");
    vi.advanceTimersByTime(100);
    down(outside);
    vi.advanceTimersByTime(1000);
    expect(close).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
