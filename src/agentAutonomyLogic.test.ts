import { describe, expect, it } from "vitest";
import { autonomyLine, needsResponsible, requestsLine, settingFor, type AutonomyView } from "./agentAutonomyLogic";

const view = (chosen: AutonomyView["chosen"]): AutonomyView => ({ level: chosen ?? "teammate", chosen, follows: "teammate", approves: [], version: 0 });

describe("agent autonomy", () => {
  it("says that below YOLO others' requests wait, except from the people let through", () => {
    expect(requestsLine("senior", "Dragon", [])).toBe("Other people's requests to Dragon wait for your Approve in your Inbox.");
    expect(requestsLine("intern", "Dragon", [{ id: "m1", name: "Megan" }])).toContain("Requests from Megan go ahead.");
    expect(requestsLine("yolo", "Dragon", [])).toContain("You stay responsible");
  });

  it("names the level and whether it comes from Settings", () => {
    expect(autonomyLine({ level: "yolo", inherited: true })).toBe("Autonomy: YOLO, from Settings");
    expect(autonomyLine({ level: "teammate", inherited: false })).toBe("Autonomy: Teammate, set for this agent");
  });

  it("asks for the owner's tick only when turning YOLO on", () => {
    expect(needsResponsible(view(null), "yolo")).toBe(true);
    expect(needsResponsible(view("yolo"), "yolo")).toBe(false);
    expect(needsResponsible(view(null), "senior")).toBe(false);
  });

  it("saves following Settings as no level", () => {
    expect(settingFor("", [])).toEqual({});
    expect(settingFor("intern", [{ id: "m1", name: "Megan" }])).toEqual({ level: "intern", approves: [{ id: "m1", name: "Megan" }] });
  });
});
