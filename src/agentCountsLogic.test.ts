import { describe, expect, it } from "vitest";
import { addCounts, countMarks, countParts, countsLabel } from "./agentCountsLogic";

describe("agent counts", () => {
  it("counts each colour", () => {
    expect(countMarks(["green", "gray", "green", "red"])).toEqual({ green: 2, gray: 1, amber: 0, red: 1, stopped: 0 });
    expect(addCounts(countMarks(["green", "gray"], 1), countMarks(["red", "gray"]))).toEqual({ green: 1, gray: 2, amber: 0, red: 1, stopped: 1 });
  });

  it("always shows working and idle once there is an agent, waiting and need you only when one is", () => {
    expect(countParts(countMarks(["green", "green"]))).toEqual([
      { color: "green", n: 2, word: "working" },
      { color: "gray", n: 0, word: "idle" },
    ]);
    expect(countParts(countMarks(["gray", "amber", "red"])).map((p) => p.color)).toEqual(["green", "gray", "amber", "red"]);
    expect(countParts(countMarks([]))).toEqual([]);
  });

  it("says the counts in words", () => {
    expect(countsLabel(countMarks(["green", "gray", "gray"]))).toBe("1 working, 2 idle");
    expect(countsLabel(countMarks(["red"]))).toBe("0 working, 0 idle, 1 needs you");
    expect(countsLabel(countMarks(["red", "red", "amber"]))).toBe("0 working, 0 idle, 1 waiting, 2 need you");
    expect(countsLabel(countMarks([]))).toBe("");
  });

  it("counts agents whose state isn't known apart, never as idle", () => {
    const two = { ...countMarks([]), unknown: 2 };
    expect(countsLabel(two)).toBe("2 unknown");
    expect(countsLabel(addCounts(countMarks(["green", "gray"]), two))).toBe("1 working, 1 idle, 2 unknown");
    expect(countsLabel(addCounts(two, two))).toBe("4 unknown");
  });

  it("calls the gray count stopped, never idle, when its agents are stopped", () => {
    expect(countsLabel(countMarks(["gray", "gray"], 2))).toBe("0 working, 2 stopped");
    expect(countsLabel(countMarks(["green", "gray", "gray"], 1))).toBe("1 working, 2 idle or stopped");
    expect(countsLabel(countMarks(["gray"], 0))).toBe("0 working, 1 idle");
  });
});
