import { describe, expect, it } from "vitest";
import { ownerAgentGroups, ownerAgentLine, removeOwnerAgentQuestion } from "./ownerAgentsLogic";

describe("Owners' agents", () => {
  it("are grouped under each person, people by name, approved agents before waiting ones", () => {
    const groups = ownerAgentGroups([
      { member: "m2", owner: "Sam", name: "probe", runtime: "codex", waiting: true },
      { member: "m1", owner: "Kim", name: "scout", runtime: "gemini" },
      { member: "m2", owner: "Sam", name: "zed", runtime: "claude" },
      { member: "m3", owner: " ", name: "nova", runtime: "grok" },
    ]);
    expect(groups.map((g) => [g.name, g.agents.map((a) => a.name)])).toEqual([
      ["Kim", ["scout"]],
      ["Sam", ["zed", "probe"]],
      ["Someone who joined", ["nova"]],
    ]);
  });

  it("never say an agent is working or idle, and say which wait for the host's Approve", () => {
    expect(ownerAgentLine({ member: "m1", owner: "Sam", name: "scout", runtime: "gemini" })).toBe("On Sam's Mac. Yoke can't see what it's doing yet.");
    expect(ownerAgentLine({ member: "m1", owner: "Sam", name: "probe", runtime: "codex", waiting: true })).toBe("Waiting for your Approve in Share");
  });

  it("ask before Remove, saying only the person who offered the agent can bring it back", () => {
    expect(removeOwnerAgentQuestion({ member: "m2", owner: "Sam Ortiz", name: "finch", runtime: "claude" }, "Garden")).toEqual({
      title: "Remove finch from Garden?",
      detail: "finch runs on Sam Ortiz's Mac. Only Sam Ortiz can bring it back to this project. You can't add it again yourself.",
      yes: "Remove",
    });
    expect(removeOwnerAgentQuestion({ member: "m3", owner: " ", name: "nova", runtime: "grok" }, "Garden").detail).toBe(
      "nova runs on the Mac of the person who offered it. Only they can bring it back to this project. You can't add it again yourself.",
    );
  });
});
