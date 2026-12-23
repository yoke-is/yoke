import { describe, expect, it } from "vitest";
import { bubbleBox, clampSize, readPrefs, resized } from "./cameraBubbleLogic";

describe("camera bubble sizing", () => {
  it("keeps the size between 96 and 320 px", () => {
    expect(clampSize(40)).toBe(96);
    expect(clampSize(500)).toBe(320);
    expect(clampSize(200.4)).toBe(200);
    expect(clampSize(Number.NaN)).toBe(160);
  });

  it("reads the saved choice, defaulting to on at 160 px", () => {
    expect(readPrefs(null)).toEqual({ size: 160, on: true });
    expect(readPrefs("not json")).toEqual({ size: 160, on: true });
    expect(readPrefs('{"size":240,"on":false}')).toEqual({ size: 240, on: false });
    expect(readPrefs('{"size":9999}')).toEqual({ size: 320, on: true });
  });

  it("sits bottom-left, 16 px in from the area's edges", () => {
    expect(bubbleBox({ left: 100, top: 50, width: 800, height: 600 }, 160)).toEqual({ left: 116, top: 474, size: 160 });
    expect(bubbleBox({ left: 0, top: 0, width: 800, height: 600 }, 320)).toEqual({ left: 16, top: 264, size: 320 });
  });

  it("shrinks to fit an area too small for it", () => {
    expect(bubbleBox({ left: 0, top: 0, width: 900, height: 200 }, 320)).toEqual({ left: 16, top: 16, size: 168 });
    expect(bubbleBox({ left: 0, top: 0, width: 100, height: 100 }, 160)).toEqual({ left: 16, top: 16, size: 68 });
  });

  it("grows when the handle is dragged right or up, and shrinks the other way", () => {
    expect(resized(160, 40, 0)).toBe(200);
    expect(resized(160, 0, -60)).toBe(220);
    expect(resized(160, -30, 10)).toBe(150);
    expect(resized(160, -200, 200)).toBe(96);
  });
});
