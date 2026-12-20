import { describe, expect, it } from "vitest";
import { followsReading } from "./followAlongLogic";

describe("followsReading", () => {
  const view = { top: 100, bottom: 900 };

  it("follows while any part of what was being read is in view", () => {
    expect(followsReading({ top: 300, bottom: 400 }, view)).toBe(true);
    // Partly above, partly below, or taller than the view.
    expect(followsReading({ top: 50, bottom: 150 }, view)).toBe(true);
    expect(followsReading({ top: 850, bottom: 1200 }, view)).toBe(true);
    expect(followsReading({ top: -500, bottom: 2000 }, view)).toBe(true);
  });

  it("stays put once the reader has scrolled it out of view, above or below", () => {
    // The reading is further down: the reader scrolled up to something earlier.
    expect(followsReading({ top: 1500, bottom: 1600 }, view)).toBe(false);
    // The reading is further up: the reader scrolled down past it.
    expect(followsReading({ top: -300, bottom: 40 }, view)).toBe(false);
  });

  it("counts touching the view's edge as in view, so a box with no size yet doesn't stop the reading", () => {
    expect(followsReading({ top: 900, bottom: 950 }, view)).toBe(true);
    expect(followsReading({ top: 0, bottom: 100 }, view)).toBe(true);
    expect(followsReading({ top: 0, bottom: 0 }, { top: 0, bottom: 0 })).toBe(true);
  });
});
