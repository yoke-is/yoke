import { expect, it } from "vitest";
import { blockedFor, noteBlockStarts } from "./blockedFor";

const MIN = 60_000;
const HOUR = 60 * MIN;

it("says how long a task has been blocked, or that the start isn't known", () => {
  const now = 1000 * HOUR;
  noteBlockStarts("p", { version: "v", blocked_since: { a: now - 3 * HOUR - 5 * MIN, b: null, c: now - 20 * MIN, d: now - 7 * 24 * HOUR, e: now } });
  expect(["a", "b", "c", "d", "e", "free"].map((id) => blockedFor("p", id, now))).toEqual([
    "Blocked for 3 h", "Blocked, start time not known", "Blocked for 20 min", "Blocked for 7 d", "Blocked for under a minute", null,
  ]);
  expect(blockedFor("q", "a", now)).toBeNull();
  noteBlockStarts("p", [{ id: "a" }]);
  expect(blockedFor("p", "a", now)).toBeNull();
});
