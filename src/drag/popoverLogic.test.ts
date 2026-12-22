import { describe, expect, it } from "vitest";
import { placePopover } from "./popoverLogic";

const vw = 1280;
const vh = 800;
/** The popover's whole height stays on screen: the composer at its foot can be reached. */
const onScreen = (p: ReturnType<typeof placePopover>, need: number, h = vh) => {
  const height = Math.min(need, p.maxHeight);
  const top = p.top ?? h - p.bottom! - height;
  expect(top).toBeGreaterThanOrEqual(8);
  expect(top + height).toBeLessThanOrEqual(h - 8);
  expect(height).toBe(Math.min(need, h - 16));
};

describe("placing the selection popover", () => {
  it("goes below a selection when it fits there, and grows down to the screen's foot", () => {
    const p = placePopover({ left: 100, top: 100, right: 300, bottom: 140 }, vw, vh, 300);
    expect(p).toEqual({ left: 100, width: 520, top: 148, maxHeight: vh - 148 - 8 });
    onScreen(p, 300);
  });

  it("goes above a selection near the foot of the screen when it fits there", () => {
    const p = placePopover({ left: 100, top: 600, right: 300, bottom: 760 }, vw, vh, 300);
    expect(p).toEqual({ left: 100, width: 520, bottom: vh - 600 + 8, maxHeight: 600 - 16 });
    onScreen(p, 300);
  });

  it("stays whole on screen when neither side has room, over the selection if it must", () => {
    for (const sel of [
      { left: 100, top: 250, right: 300, bottom: 600 },
      { left: 100, top: 300, right: 300, bottom: 780 },
      { left: 100, top: 0, right: 300, bottom: 800 },
    ]) onScreen(placePopover(sel, vw, vh, 420), 420);
  });

  it("fits a short window, giving the popover all of it", () => {
    const p = placePopover({ left: 0, top: 100, right: 50, bottom: 200 }, vw, 300, 420);
    onScreen(p, 420, 300);
  });

  it("keeps a selection on a narrow screen inside its width", () => {
    const p = placePopover({ left: 300, top: 100, right: 380, bottom: 140 }, 390, 844, 300);
    expect(p.width).toBe(390 - 16);
    expect(p.left).toBe(8);
  });
});
