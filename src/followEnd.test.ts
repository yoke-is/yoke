// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { followEnd } from "./followEnd";
import { READER_MS } from "./scrollStill";

let frames = new Map<number, () => void>();
beforeEach(() => {
  frames = new Map();
  let id = 0;
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) => (frames.set(++id, draw), id));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Let `ms` pass, drawing a frame every 10 of them. */
function pass(ms: number) {
  for (let at = 0; at < ms; at += 10) {
    vi.advanceTimersByTime(10);
    const due = [...frames.values()];
    frames.clear();
    for (const draw of due) draw();
  }
}

/** A list 100 tall over 1000 of content, read at its end (900). */
function atEnd() {
  document.body.innerHTML = "<div></div>";
  const list = document.body.firstElementChild as HTMLElement;
  let height = 1000;
  Object.defineProperty(list, "clientHeight", { get: () => 100 });
  Object.defineProperty(list, "scrollHeight", { get: () => height });
  list.scrollTop = 900;
  const settled = vi.fn();
  const end = followEnd(list, settled);
  /** `more` comes in below; says whether the list is about to follow it. */
  const grow = (more: number) => {
    const changed = end.changing();
    height += more;
    return changed();
  };
  return { list, end, settled, grow };
}

it("goes to the new end once the list is still, and says so before and after", () => {
  const { list, settled, grow } = atEnd();
  expect(grow(200)).toBe(true);
  expect(list.scrollTop, "a scroll the page hasn't heard of may be under way").toBe(900);
  pass(50);
  expect(list.scrollTop).toBe(1100);
  expect(settled).toHaveBeenCalledOnce();
});

it("keeps the scroll steps the page hasn't heard of as it goes to the new end", () => {
  const { list, grow } = atEnd();
  let real = 900;
  let heard = real;
  Object.defineProperty(list, "scrollTop", { get: () => heard, set: (to: number) => { real = to; } });
  list.scrollBy = ((by: ScrollToOptions) => { real += by.top!; }) as typeof list.scrollBy;
  grow(200);
  real -= 60;
  pass(50);
  heard = real;
  expect(list.scrollTop, "60 up from the new end").toBe(1040);
});

it("writes no position while the reader scrolls, and leaves one who went up where they are", () => {
  for (const [to, then] of [[890, 1100], [700, 700]]) {
    const { list, settled, grow } = atEnd();
    list.dispatchEvent(new Event("wheel"));
    grow(200);
    list.scrollTop = to;
    pass(READER_MS - 50);
    expect(list.scrollTop).toBe(to);
    expect(settled).not.toHaveBeenCalled();
    pass(100);
    expect(list.scrollTop).toBe(then);
    expect(settled).toHaveBeenCalledOnce();
  }
});

it("goes by the newest end when more comes in during the wait", () => {
  const { list, settled, grow } = atEnd();
  list.dispatchEvent(new Event("wheel"));
  grow(200);
  // On to the end as it is now, where the next one finds them.
  list.scrollTop = 1100;
  expect(grow(200)).toBe(true);
  pass(READER_MS + 50);
  expect(list.scrollTop).toBe(1300);
  expect(settled).toHaveBeenCalledOnce();
});

it("keeps the end a wait is for when more comes in before the reader has reached the new one", () => {
  const { list, grow } = atEnd();
  grow(200);
  expect(grow(200), "no longer at the end").toBe(false);
  pass(50);
  expect(list.scrollTop).toBe(1300);
});

it("leaves the list alone when nothing came in, or once told to stay", () => {
  const { list, end, settled, grow } = atEnd();
  expect(grow(0)).toBe(false);
  grow(200);
  end.stay();
  pass(50);
  expect(list.scrollTop).toBe(900);
  expect(settled).not.toHaveBeenCalled();
});
