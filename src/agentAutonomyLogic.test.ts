import { describe, expect, it } from "vitest";
import { needsResponsible, requestsLine, settingFor, type AutonomyView } from "./agentAutonomyLogic";

const view = (chosen: AutonomyView["chosen"]): AutonomyView => ({ level: chosen ?? "teammate", chosen, follows: "teammate", approves: [], version: 0 });

describe("agent autonomy", () => {
  it("says that below YOLO others' requests wait, except from the people let through", () => {
    expect(requestsLine("senior", "yolo", "Dragon", [])).toBe("Other people's requests to Dragon wait for your Approve in your Inbox.");
    expect(requestsLine("intern", "teammate", "Dragon", [{ id: "m1", name: "Megan" }])).toContain("Requests from Megan go ahead.");
    expect(requestsLine("yolo", "yolo", "Dragon", [])).toBe("Dragon runs Admins' requests without asking you. Team leads' and Collaborators' wait for your Approve in your Inbox. In a project someone else runs, messages to it can start without your Approve. You stay responsible for what it runs.");
    expect(requestsLine("yolo", "yolo", "Dragon", [{ id: "m1", name: "Megan" }])).toContain("Requests from Megan go ahead.");
    // Its own YOLO never goes above the owner's level, but starts messages in a project someone else runs.
    expect(requestsLine("yolo", "senior", "Dragon", [])).toBe("Other people's requests to Dragon wait for your Approve in your Inbox while Settings is below YOLO. In a project someone else runs, messages to it can start without your Approve.");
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
