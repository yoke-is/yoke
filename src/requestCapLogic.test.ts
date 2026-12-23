import { describe, expect, it } from "vitest";
import { capLine, limitToSave } from "./requestCapLogic";

describe("limitToSave", () => {
  it("takes a whole number from 1 to 10,000", () => {
    expect(limitToSave(" 2 ", false)).toEqual({ per_day: 2 });
    expect(limitToSave("10000", false)).toEqual({ per_day: 10000 });
  });
  it("refuses anything else", () => {
    for (const t of ["0", "10001", "2.5", "-3", "ten"]) {
      expect(limitToSave(t, false)).toEqual({ error: "Pick a number from 1 to 10000, or No limit." });
    }
  });
  it("waits for a number when No limit is unticked with the box empty", () => {
    expect(limitToSave("  ", false)).toEqual({ wait: true });
  });
  it("saves No limit, whatever the field says", () => {
    expect(limitToSave("abc", true)).toEqual({ per_day: null });
  });
});

describe("capLine", () => {
  it("says what applies now", () => {
    expect(capLine({ per_day: 50, changes: 1, can_undo: true })).toBe(
      "Each of this project's agents on your own Claude or Codex sign-in, or run by Hermes, takes 50 requests a day from other people. Past that, a request waits, saying why, until the next day or until you raise or turn off this limit.",
    );
    expect(capLine({ per_day: 1, changes: 1, can_undo: true })).toContain("takes 1 request a day");
    expect(capLine({ per_day: null, changes: 0, can_undo: false })).toBe(
      "No limit: this project's agents take any number of requests from other people.",
    );
  });
});
