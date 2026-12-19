import { describe, expect, it } from "vitest";
import { countMarks, countParts, countsLabel, markOf } from "./agentCountsLogic";

describe("agent counts", () => {
  it("reads a row's mark colour from its class, and nothing else", () => {
    expect(markOf("agent busy ok mark-green")).toBe("green");
    expect(markOf("agent idle idle mark-gray remote-cook")).toBe("gray");
    expect(markOf("agent mark-red")).toBe("red");
    expect(markOf("agent agent-child")).toBeNull();
    expect(markOf("agent mark-greenish")).toBeNull();
  });

  it("counts each colour", () => {
    expect(countMarks(["green", "gray", "green", null, "red"])).toEqual({ green: 2, gray: 1, amber: 0, red: 1, stopped: 0 });
  });

  it("always shows working and idle once there is an agent, waiting and need you only when one is", () => {
    expect(countParts(countMarks(["green", "green"]))).toEqual([
      { color: "green", n: 2, word: "working" },
      { color: "gray", n: 0, word: "idle" },
    ]);
    expect(countParts(countMarks(["gray", "amber", "red"])).map((p) => p.color)).toEqual(["green", "gray", "amber", "red"]);
    expect(countParts(countMarks([]))).toEqual([]);
    expect(countParts(countMarks([null]))).toEqual([]);
  });

  it("says the counts in words", () => {
    expect(countsLabel(countMarks(["green", "gray", "gray"]))).toBe("1 working, 2 idle");
    expect(countsLabel(countMarks(["red"]))).toBe("0 working, 0 idle, 1 needs you");
    expect(countsLabel(countMarks(["red", "red", "amber"]))).toBe("0 working, 0 idle, 1 waiting, 2 need you");
    expect(countsLabel(countMarks([]))).toBe("");
  });

  it("calls the gray count stopped, never idle, when its agents are stopped", () => {
    expect(countsLabel(countMarks(["gray", "gray"], 2))).toBe("0 working, 2 stopped");
    expect(countsLabel(countMarks(["green", "gray", "gray"], 1))).toBe("1 working, 2 idle or stopped");
    expect(countsLabel(countMarks(["gray"], 0))).toBe("0 working, 1 idle");
  });
});
