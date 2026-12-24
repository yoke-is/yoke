import { describe, expect, it } from "vitest";
import { limitToSave, savedLine } from "./requestCapLogic";

describe("limitToSave", () => {
  it("takes a whole number from 1 to 10,000, and an empty box as no limit", () => {
    expect(limitToSave(" 2 ")).toEqual({ value: 2 });
    expect(limitToSave("10000")).toEqual({ value: 10000 });
    expect(limitToSave("  ")).toEqual({ value: null });
  });
  it("refuses anything else", () => {
    for (const t of ["0", "10001", "2.5", "-3", "ten", "1e2"]) {
      expect(limitToSave(t)).toEqual({ error: "Pick a number from 1 to 10000, or leave it empty for no limit." });
    }
  });
});

it("says what a change saved", () => {
  expect(savedLine("Team leads", 5)).toBe("Saved: 5 a day for Team leads.");
  expect(savedLine("everyone together", null)).toBe("Saved: no limit for everyone together.");
});
