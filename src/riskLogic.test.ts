import { describe, expect, it } from "vitest";
import { riskOf } from "./riskLogic";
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
