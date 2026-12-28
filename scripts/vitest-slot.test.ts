import { describe, expect, it } from "vitest";
import { loadNote, loadedTimeout, timeoutNote } from "./vitest-slot.mjs";

describe("the load note at the end of a test run", () => {
  it("names the load and what to do when it ran past the core count", () => {
    expect(loadNote([12, 116.4], 16)).toBe(
      "Machine load reached 116 on 16 cores during this run: a timing test that failed may only be slow. Rerun the failing files alone before trusting the failure. If your branch changes code such a test uses, passing alone doesn't clear it: compare with main in one command, so that both runs share a slot and the same load: scripts/slot.sh -- bash -c 'npx vitest run FILE >LOGS/here 2>&1 & (cd MAIN_CHECKOUT && npx vitest run FILE) >LOGS/main 2>&1; wait $!' (it exits as this branch's run did)",
    );
  });

  it("says nothing while the load stayed within the cores", () => {
    expect(loadNote([3, 15.9], 16)).toBeNull();
  });
});

describe("the per-test timeout on a loaded Mac", () => {
  it("stays at vitest's default while the load is within the cores", () => {
    expect(loadedTimeout(3, 18)).toBe(5000);
    expect(loadedTimeout(18, 18)).toBe(5000);
    expect(timeoutNote(5000, 18)).toBeNull();
    expect(timeoutNote(undefined, 18)).toBeNull();
  });

  it("grows with each time the load passes the cores, up to a minute", () => {
    expect(loadedTimeout(40, 18)).toBe(15000);
    expect(loadedTimeout(435, 18)).toBe(60000);
  });

  it("says when it raised the timeout and why", () => {
    expect(timeoutNote(60000, 18)).toBe(
      "This Mac's load is past its 18 cores, so each test may take up to 60 s instead of 5 s.",
    );
  });
});
