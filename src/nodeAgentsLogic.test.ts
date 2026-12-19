import { describe, expect, it } from "vitest";
import { nodeLife, stopOutcome, stoppable } from "./nodeAgentsLogic";

describe("nodeLife", () => {
  it("shows only a running agent as running", () => {
    expect(nodeLife("running")).toEqual({ word: "Running", color: "green" });
    for (const life of ["exited", "stopped", "unconfirmed", "starting", "lost"]) expect(nodeLife(life).color).not.toBe("green");
    expect(nodeLife("exited").word).toBe("Ended");
    expect(nodeLife("lost").word).toBe("State unknown");
  });
});

describe("stoppable", () => {
  it("offers Stop while the agent runs or is starting", () => {
    const a = { id: "a1", name: "Atlas", at: 1 };
    expect(stoppable({ ...a, life: "running" })).toBe(true);
    expect(stoppable({ ...a, life: "starting" })).toBe(true);
    for (const life of ["exited", "stopped", "unconfirmed"]) expect(stoppable({ ...a, life })).toBe(false);
  });
});

describe("stopOutcome", () => {
  it("says what each of the node's Stop outcomes means, and never calls an unknown one finished", () => {
    expect(stopOutcome("Atlas", "cancelled")).toBe("Stopped Atlas and everything it started.");
    expect(stopOutcome("Atlas", "already_finished")).toBe("Atlas had already finished.");
    expect(stopOutcome("Atlas", "not_found")).toBe("This Mac's node has no record of Atlas, so this Stop ended nothing.");
    expect(stopOutcome("Atlas", "unconfirmed")).toBe("Atlas may not have started: this Mac's node stopped while starting it, so this Stop ended nothing.");
    for (const o of ["", "later", "not_found", "unconfirmed"]) expect(stopOutcome("Atlas", o)).not.toContain("finished");
    expect(stopOutcome("Atlas", "later")).toBe("This Mac's node didn't say what this Stop did, so Atlas may still run.");
  });
});
