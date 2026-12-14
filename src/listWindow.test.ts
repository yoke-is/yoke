import { expect, it } from "vitest";
import { drewAllAfterPress, earlierLabel, listWindow, showEarlier, windowStart } from "./listWindow";

const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `r${from + i}`);

it("draws the newest page and follows new rows while at the bottom", () => {
  const w = listWindow(10);
  expect(windowStart(w, ids(25))).toBe(15);
  expect(windowStart(w, ids(28))).toBe(18);
  expect(windowStart(w, ids(4))).toBe(0);
});

it("grows a page at a time and holds still while scrolled up", () => {
  const w = listWindow(10);
  windowStart(w, ids(25));
  showEarlier(w);
  expect(windowStart(w, ids(25))).toBe(5);
  expect(earlierLabel(w, 5)).toBe("Show 5 earlier (5 more)");
  // New rows below don't push the oldest drawn row out while the reader is up there.
  expect(windowStart(w, ids(30))).toBe(5);
  // Back at the bottom, the window shrinks to one page and follows again.
  w.atBottom = true;
  expect(windowStart(w, ids(32))).toBe(22);
});

it("reaches back to a row that must be shown", () => {
  const w = listWindow(10);
  expect(windowStart(w, ids(100), ["r40", "r3", "missing"])).toBe(3);
  expect(w.shown).toBe(97);
  w.atBottom = false;
  expect(windowStart(w, ids(100), ["missing"])).toBe(3);
});

it("starts over when the oldest drawn row is gone", () => {
  const w = listWindow(10);
  windowStart(w, ids(25));
  w.atBottom = false;
  expect(windowStart(w, ids(40, 100))).toBe(30);
});

it("keeps a jump's reach even at the bottom", () => {
  const w = listWindow(10);
  expect(windowStart(w, ids(100), ["r3"])).toBe(3);
});

it("says once, after the press that drew every row, that focus needs a new home", () => {
  const w = listWindow(10);
  expect(drewAllAfterPress(w, 0)).toBe(false);
  showEarlier(w);
  expect(drewAllAfterPress(w, 5)).toBe(false);
  showEarlier(w);
  expect(drewAllAfterPress(w, 0)).toBe(true);
  expect(drewAllAfterPress(w, 0)).toBe(false);
});
