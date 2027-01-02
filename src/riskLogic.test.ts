import { describe, expect, it } from "vitest";
import { readRiskLine, riskLineText, riskOf } from "./riskLogic";
import type { Bead } from "./boardLogic";
const bead = (id: string, labels: string[] = [], over: Partial<Bead> = {}): Bead => ({ id, labels, title: id, description: "", status: "open", issue_type: "task", parent: null, dependencies: [], priority: 2, assignee: null, created_at: null, updated_at: null, closed_at: null, ...over });
describe("risk labels and rollups", () => {
  it("recognizes the four exact labels and conservatively takes the highest", () => {
    for (const [code, name] of [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["very-high", "Very high"]]) {
      expect(riskOf(bead("t", [`risk:${code}`]))?.name).toBe(name);
    }
    expect(riskOf(bead("t", ["risk:unknown", "risk:HIGH"]))).toBeNull();
    expect(riskOf(bead("t", ["risk:low", "risk:high"]))?.name).toBe("High");
  });
  it("rolls up open descendants only, ignoring stale epic labels, with cycle protection", () => {
    const epic = bead("e", ["risk:very-high"], { issue_type: "epic" });
    const nested = bead("n", [], { issue_type: "epic", parent: "e" });
    const task = bead("t", ["risk:high"], { parent: "n" });
    const closed = bead("c", ["risk:very-high"], { parent: "e", status: "closed" });
    const all = [epic, nested, task, closed];
    expect(riskOf(epic, all)?.name).toBe("High");
    expect(riskOf(epic, [epic, closed])).toBeNull();
    expect(riskOf({ ...epic, parent: "n" }, all)?.name).toBe("High");
  });
});

describe("where agents ask first", () => {
  const line = { asks_at: "very-high", asks_to_deploy: false, low: "a", medium: "b", high: "c", very_high: "d" } as const;
  it("names deployments only where agents ask before each one, and no level where they ask at all of them", () => {
    expect(riskLineText(line, "you")).toBe("Agents go ahead with work rated below Very high, and ask you first from Very high up. They always ask before anything that can't be undone.");
    expect(riskLineText({ ...line, asks_at: "low", asks_to_deploy: true }, "you")).toBe("Agents ask you before starting work at any level. They always ask before a deployment, whatever its risk, and before anything that can't be undone.");
  });
  it("takes nothing that isn't a whole line", () => {
    expect(readRiskLine(line)).toEqual(line);
    for (const sent of [null, "high", {}, { ...line, asks_at: "severe" }, { ...line, low: undefined }, { ...line, asks_to_deploy: undefined }]) expect(readRiskLine(sent)).toBeNull();
  });
});
