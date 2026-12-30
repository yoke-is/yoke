import { describe, expect, it } from "vitest";
import { taskStartReason } from "./taskStartLogic";

const cook = (over = {}) => ({ name: "cook", role: "eng", state: "idle", active: null, ...over });
const status = (...agents: ReturnType<typeof cook>[]) => ({ kitchen_id: "k", agents });

describe("why no agent can take a task now", () => {
  it("does not count the Concierge as an available worker", () => {
    expect(taskStartReason(status(cook({ role: "sous" })))).toBe("This project has no agents yet. Ask the Concierge to add an agent.");
  });

  it("explains busy agents without pretending the request was refused by a scheduler", () => {
    expect(taskStartReason(status(cook({ state: "busy", active: "ticket" })))).toBe("All agents are busy right now. The Concierge can queue the start request.");
    expect(taskStartReason(status(cook({ active: "ticket" })))).toContain("busy");
    expect(taskStartReason(status(cook({ queued: 1 })))).toContain("busy");
  });

  it("says when every worker is blocked or stopped", () => {
    expect(taskStartReason(status(cook({ blocked: { reason: "approval" } })))).toContain("All agents are blocked");
    expect(taskStartReason(status(cook({ state: "stopped" })))).toContain("All agents are stopped");
    expect(taskStartReason(status(cook({ state: "busy" }), cook({ blocked: true })))).toContain("No agent is free");
    // It restarts by itself, so there is nothing it needs.
    const restarting = cook({ state: "blocked", active: "t1", blocked: { kind: "startup", reason: "Kitchen restarts it on the delivery mod, with its conversation, when the turn ends." } });
    expect(taskStartReason(status(restarting))).toContain("All agents are busy");
    expect(taskStartReason(status({ ...restarting, active: null }))).toContain("No agent is free");
  });

  it("allows for a free worker of any backend or role, including projects with blocked peers", () => {
    expect(taskStartReason(status(cook({ backend: "codex" }), cook({ blocked: true })))).toBeNull();
    expect(taskStartReason(status(cook({ role: "reviewer", backend: "claude" })))).toBeNull();
  });

  it("does not claim availability while status is unknown, loading, or failed", () => {
    for (const value of [undefined, "loading", { kind: "unreachable", message: "ssh details" }]) {
      expect(taskStartReason(value)).toBe("Agent availability is unknown. Check the agents panel or ask the Concierge.");
    }
  });

  it("does not call a starting or paused worker free", () => {
    expect(taskStartReason(status(cook({ state: "starting" })))).toContain("No agent is free");
    expect(taskStartReason(status(cook({ state: "paused" })))).toContain("No agent is free");
  });
});
