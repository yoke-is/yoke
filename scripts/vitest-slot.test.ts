import { describe, expect, it } from "vitest";
import { loadNote } from "./vitest-slot.mjs";

describe("the load note at the end of a test run", () => {
  it("names the load and what to do when it ran past the core count", () => {
    expect(loadNote([12, 116.4], 16)).toBe(
      "Machine load reached 116 on 16 cores during this run: a timing test that failed may only be slow. Rerun the failing files alone before trusting the failure.",
    );
  });

  it("says nothing while the load stayed within the cores", () => {
    expect(loadNote([3, 15.9], 16)).toBeNull();
  });
});
