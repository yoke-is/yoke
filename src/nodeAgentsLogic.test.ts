import { describe, expect, it } from "vitest";
import { nodeLife, stoppable } from "./nodeAgentsLogic";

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
