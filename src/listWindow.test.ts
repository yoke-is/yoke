import { expect, it } from "vitest";
import { drewAllAfterPress, earlierLabel, fillPage, laterLabel, listWindow, showAround, showEarlier, showLater, windowEnd, windowStart } from "./listWindow";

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

it("draws the list's first row again when it is put back, for a reader who scrolled up", () => {
  const w = listWindow(10);
  windowStart(w, ids(4));
  w.atBottom = false;
  expect(windowStart(w, ids(3, 1))).toBe(0);
  expect(windowStart(w, ids(3, 1))).toBe(0);
  expect(windowStart(w, ids(4))).toBe(0);
  // Older rows arriving above are still left out.
  expect(windowStart(w, ["older", ...ids(4)])).toBe(1);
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

it("shows a row far from the end with a page of its own, and grows it downward", () => {
  const w = listWindow(10);
  windowStart(w, ids(100));
  showAround(w, ids(100), "r40");
  expect([windowStart(w, ids(100)), windowEnd(w, ids(100))]).toEqual([35, 45]);
  // Rows arriving at the end don't move it.
  expect([windowStart(w, ids(103)), windowEnd(w, ids(103))]).toEqual([35, 45]);
  showLater(w, ids(103));
  expect(windowEnd(w, ids(103))).toBe(55);
  expect(laterLabel(w, 103 - 55)).toBe("Show 10 later (48 more)");
  // Back at the bottom (sending a message, scrolling to the end of the whole list), it follows the newest again.
  w.atBottom = true;
  expect([windowStart(w, ids(103)), windowEnd(w, ids(103))]).toEqual([93, 103]);
});

it("leaves a row already drawn, or in the newest page, to the plain window", () => {
  const w = listWindow(10);
  windowStart(w, ids(100));
  showAround(w, ids(100), "r95");
  expect([w.last, w.atBottom]).toEqual([null, true]);
  showAround(w, ids(100), "r92");
  expect([windowStart(w, ids(100)), windowEnd(w, ids(100))]).toEqual([90, 100]);
  showAround(w, ids(100), "r3");
  showAround(w, ids(100), "r6");
  expect([windowStart(w, ids(100)), windowEnd(w, ids(100))]).toEqual([0, 10]);
  // The last page down reaches the end and stops being bounded.
  showAround(w, ids(100), "r86");
  expect([windowStart(w, ids(100)), windowEnd(w, ids(100)), w.last]).toEqual([81, 91, "r90"]);
  showLater(w, ids(100));
  expect([windowEnd(w, ids(100)), w.last]).toEqual([100, null]);
});

it("moves to a row the window has scrolled past, even in the newest page", () => {
  const w = listWindow(10);
  windowStart(w, ids(100));
  w.atBottom = false;
  w.first = "r98";
  showAround(w, ids(100), "r93");
  expect([windowStart(w, ids(100)), windowEnd(w, ids(100))]).toEqual([88, 98]);
});

it("opens with fewer rows than a page, and fills the page for a reader who left the newest row", () => {
  const w = listWindow(10, 3);
  expect(windowStart(w, ids(25))).toBe(22);
  expect(fillPage(w)).toBe(false);
  w.atBottom = false;
  expect(fillPage(w)).toBe(true);
  expect(windowStart(w, ids(25))).toBe(15);
  expect(fillPage(w)).toBe(false);
  showEarlier(w);
  expect(windowStart(w, ids(25))).toBe(5);
  w.atBottom = true;
  expect(windowStart(w, ids(25))).toBe(22);
  // One moved to an old row has a page of its own already.
  showAround(w, ids(100), "r40");
  expect([windowStart(w, ids(100)), windowEnd(w, ids(100))]).toEqual([35, 45]);
  expect(fillPage(w)).toBe(false);
});
