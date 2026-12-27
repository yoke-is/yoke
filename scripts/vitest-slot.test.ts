import { describe, expect, it } from "vitest";
import { loadNote, loadedTimeout, slowTests, timeoutNote } from "./vitest-slot.mjs";

describe("the load note at the end of a test run", () => {
  it("names the load and what to do when it ran past the core count", () => {
    expect(loadNote([12, 116.4], 16)).toBe(
      "Machine load reached 116 on 16 cores during this run: a timing test that failed may only be slow. Rerun the failing files alone before trusting the failure. If your branch changes code such a test uses, passing alone doesn't clear it: compare with the same run on main.",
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

describe("the tests CI would have stopped", () => {
  const ran = (name: string, duration: number, timeout = 15000, state = "pass") => ({ type: "test", name, timeout, result: { state, duration } });
  const files = [{ name: "src/a.test.ts", tasks: [
    ran("quick", 4900),
    ran("waits", 8200),
    ran("fails", 9000, 15000, "fail"),
    ran("asks for longer", 9000, 60000),
    { type: "test", name: "skipped", timeout: 15000 },
    { type: "suite", name: "a group", tasks: [ran("waits too", 5100)] },
  ] }];

  it("are those that passed past vitest's default without a timeout of their own", () => {
    expect(slowTests(files, 15000)).toEqual([
      { file: "src/a.test.ts", name: "waits", ms: 8200 },
      { file: "src/a.test.ts", name: "a group > waits too", ms: 5100 },
    ]);
  });

  it("are none when the run kept vitest's default", () => {
    expect(slowTests(files, 5000)).toEqual([]);
    expect(slowTests(files, undefined)).toEqual([]);
  });
});
