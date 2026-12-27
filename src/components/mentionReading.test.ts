// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_MS, watchMentionsRead } from "./mentionReading";

/** A stand-in for the browser's IntersectionObserver: `show(el, ratio)` reports `el` on screen. */
type Show = (el: Element, ratio: number, rect?: { view: number; height: number }) => void;
let show: Show;
let observed: Element[] = [];

class FakeObserver {
  constructor(private cb: IntersectionObserverCallback) {
    show = (el, ratio, rect) => this.cb([{ target: el, isIntersecting: ratio > 0, intersectionRatio: ratio, rootBounds: rect ? { height: rect.view } : null, intersectionRect: { height: rect?.height ?? 0 } } as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
  observe(el: Element) {
    observed.push(el);
  }
  disconnect() {
    observed = [];
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => {
  watchMentionsRead(null, [], () => false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const item = (key: string, open = vi.fn()) => ({ key, el: document.createElement("div"), open });

describe("a mention counts as read", () => {
  it("once its message has been on screen a moment while the chat is in front", () => {
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => true);
    expect(observed).toEqual([m.el]);
    show(m.el, 1);
    vi.advanceTimersByTime(READ_MS - 1);
    expect(m.open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(m.open).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(READ_MS * 3);
    expect(m.open).toHaveBeenCalledTimes(1);
  });

  it("not when it is scrolled past before then, or only peeks in at the edge", () => {
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => true);
    show(m.el, 1);
    vi.advanceTimersByTime(READ_MS / 2);
    show(m.el, 0);
    vi.advanceTimersByTime(READ_MS * 2);
    show(m.el, 0.2);
    vi.advanceTimersByTime(READ_MS * 2);
    expect(m.open).not.toHaveBeenCalled();
  });

  it("when a message taller than the chat fills most of it", () => {
    const m = item("p|long");
    watchMentionsRead(null, [m], () => true);
    show(m.el, 0.3, { view: 600, height: 500 });
    vi.advanceTimersByTime(READ_MS);
    expect(m.open).toHaveBeenCalledTimes(1);
  });

  it("only from when Yoke is back in front, with no clock running while it is away", () => {
    let front = true;
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => front);
    show(m.el, 1);
    front = false;
    vi.advanceTimersByTime(READ_MS * 5);
    expect(m.open).not.toHaveBeenCalled();
    // Only the slow look for Yoke's return is left.
    expect(vi.getTimerCount()).toBe(1);
    front = true;
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(READ_MS - 1);
    expect(m.open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(m.open).toHaveBeenCalledTimes(1);
  });

  it("once Yoke is back in front with no event saying so, as with focus still in a page frame", () => {
    let front = true;
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => front);
    show(m.el, 1);
    vi.advanceTimersByTime(500);
    // Away from a page frame: the window hears no blur, and its clock stops when it next looks.
    front = false;
    vi.advanceTimersByTime(3000);
    expect(m.open).not.toHaveBeenCalled();
    // Back, still in the frame: no focus event either. The next look, at 4000, starts the clock.
    front = true;
    vi.advanceTimersByTime(1499);
    expect(m.open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(m.open).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops looking for Yoke's return once the chat is gone", () => {
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => false);
    show(m.el, 1);
    expect(vi.getTimerCount()).toBe(1);
    watchMentionsRead(null, [], () => false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counting none of a short look away", () => {
    let front = true;
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => front);
    show(m.el, 1);
    vi.advanceTimersByTime(READ_MS - 100);
    front = false;
    window.dispatchEvent(new Event("blur"));
    front = true;
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(READ_MS - 1);
    expect(m.open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(m.open).toHaveBeenCalledTimes(1);
  });

  it("from a blur that keeps Yoke in front, as focus moving into a page frame in the window does", () => {
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => true);
    show(m.el, 1);
    vi.advanceTimersByTime(READ_MS / 2);
    // No focus event follows: the window still has focus, inside the frame.
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(999);
    expect(m.open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(m.open).toHaveBeenCalledTimes(1);
  });

  it("each once, when opening one draws the chat again before the next is opened", () => {
    const opened: string[] = [];
    const later = item("p|m2", vi.fn(() => opened.push("m2")));
    const first = item("p|m1", vi.fn(() => {
      opened.push("m1");
      // The chat draws again without m1, with a new element for m2.
      const again = item("p|m2", vi.fn(() => opened.push("m2")));
      watchMentionsRead(null, [again], () => true);
      show(again.el, 1);
    }));
    watchMentionsRead(null, [first, later], () => true);
    show(first.el, 1);
    show(later.el, 1);
    vi.advanceTimersByTime(READ_MS * 3);
    expect(opened).toEqual(["m1", "m2"]);
  });

  it("through the chat drawing it again, which replaces its element", () => {
    const first = item("p|m1");
    watchMentionsRead(null, [first], () => true);
    show(first.el, 1);
    vi.advanceTimersByTime(READ_MS / 2);
    const again = item("p|m1");
    watchMentionsRead(null, [again], () => true);
    show(again.el, 1);
    vi.advanceTimersByTime(READ_MS / 2);
    expect([first.open.mock.calls.length, again.open.mock.calls.length]).toEqual([0, 1]);
  });

  it("not once the chat is gone", () => {
    const m = item("p|m1");
    watchMentionsRead(null, [m], () => true);
    show(m.el, 1);
    watchMentionsRead(null, [], () => false);
    vi.advanceTimersByTime(READ_MS * 2);
    expect(m.open).not.toHaveBeenCalled();
    expect(observed).toEqual([]);
  });
});

it("watches each message in what it scrolls in", () => {
  const roots: unknown[] = [];
  vi.stubGlobal("IntersectionObserver", class extends FakeObserver {
    constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super(cb);
      roots.push(options?.root);
    }
  });
  const [chat, panel] = [document.createElement("div"), document.createElement("div")];
  watchMentionsRead(chat, [item("p|m1"), { ...item("p|m2"), root: panel }, item("p|m3")], () => true);
  expect(roots.map((r) => r === chat ? "chat" : r === panel ? "panel" : r)).toEqual(["chat", "panel"]);
  expect(observed).toHaveLength(3);
});
