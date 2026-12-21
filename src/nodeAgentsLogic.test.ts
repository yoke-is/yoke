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
  it("offers Stop while the agent runs, is starting, or may have started", () => {
    const a = { id: "a1", name: "Atlas", at: 1 };
    for (const life of ["running", "starting"]) expect(stoppable({ ...a, life })).toBe(true);
    expect(stoppable({ ...a, life: "unconfirmed", tag: "a1.t1" })).toBe(true);
    // Saved before each spawn had a tag of its own: Stop can't find what it left.
    expect(stoppable({ ...a, life: "unconfirmed" })).toBe(false);
    for (const life of ["exited", "stopped"]) expect(stoppable({ ...a, life })).toBe(false);
  });
});

describe("stopOutcome", () => {
  it("says what each of the node's Stop outcomes means, and never says nothing runs when it may", () => {
    expect(stopOutcome("Atlas", "cancelled")).toBe("Stopped Atlas and everything it started.");
    expect(stopOutcome("Atlas", "already_finished")).toBe("Atlas wasn't running.");
    expect(stopOutcome("Atlas", "not_found")).toBe("This Mac's node has no record of Atlas, so this Stop ended nothing and Atlas may still run.");
    expect(stopOutcome("Atlas", "unconfirmed")).toBe("This Mac's node lost track of Atlas while starting it, so this Stop ended nothing and Atlas may still run.");
    expect(stopOutcome("Atlas", "later")).toBe("This Mac's node didn't say what this Stop did, so Atlas may still run.");
  });
});
