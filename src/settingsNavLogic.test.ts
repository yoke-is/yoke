import { describe, expect, it } from "vitest";
import { scrollToShow } from "./settingsNavLogic";

describe("scrollToShow", () => {
  it("leaves a row that is already in view", () => {
    expect(scrollToShow(40, 60, 0, 300)).toBeNull();
    expect(scrollToShow(300, 320, 100, 220)).toBeNull();
  });
  it("leaves a row that exactly fills the view's edges", () => {
    expect(scrollToShow(100, 120, 100, 300)).toBeNull();
    expect(scrollToShow(380, 400, 100, 300)).toBeNull();
  });
  it("scrolls up to a row above the view", () => {
    expect(scrollToShow(40, 60, 100, 300)).toBe(40);
  });
  it("scrolls down just far enough for a row below the view", () => {
    expect(scrollToShow(480, 500, 0, 300)).toBe(200);
  });
  it("shows the top of a row taller than the view", () => {
    expect(scrollToShow(480, 900, 0, 300)).toBe(480);
  });
  it("rounds a fractional row toward showing all of it", () => {
    expect(scrollToShow(465.6, 479.98, 0, 444)).toBe(36);
    expect(scrollToShow(40.6, 55, 100, 300)).toBe(40);
  });
});
