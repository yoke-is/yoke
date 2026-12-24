import { describe, expect, it } from "vitest";
import { offerActions, offerLine, ownerAgentGroups, ownerAgentLine, removeOwnerAgentQuestion, sortedOffers, type OwnerOffer } from "./ownerAgentsLogic";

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

  it("never say an agent is working or idle, and say which wait for the owner's Approve", () => {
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

describe("This Mac's own offered agents", () => {
  const o = (name: string, state: OwnerOffer["state"], error?: string, withdraw?: boolean): OwnerOffer => ({ name, runtime: "claude", state, error, withdraw });

  it("list those in the project or on their way first, each by name", () => {
    expect(sortedOffers([o("zed", "withdrawn"), o("probe", "approved"), o("ada", "declined"), o("scout", "waiting")]).map((x) => x.name)).toEqual(["probe", "scout", "ada", "zed"]);
    // Still in the project: one whose Withdraw waits for the host, or that the host refused.
    expect(sortedOffers([o("bee", "removed"), o("cat", "withdrawing"), o("ant", "refused", "No", false), o("dog", "refused", "No", true)]).map((x) => x.name)).toEqual(["cat", "dog", "ant", "bee"]);
  });

  it("say where each stands, never that it is working or idle", () => {
    expect([o("a", "asking"), o("a", "waiting"), o("a", "approved"), o("a", "declined"), o("a", "withdrawing"), o("a", "withdrawn"), o("a", "removed")].map(offerLine)).toEqual([
      "Offering it to the owner…",
      "Waiting for the owner's Approve",
      "In this project. Yoke can't see what it's doing yet.",
      "The owner declined it",
      "Withdrawing it: waiting for the owner's Yoke to take it out",
      "You withdrew it from this project",
      "The owner removed it from this project",
    ]);
    expect(offerLine(o("a", "refused", "The owner's Yoke is stopped; offer the agent again after Resume."))).toBe("The owner's Yoke is stopped; offer the agent again after Resume.");
    expect(offerLine(o("a", "refused"))).toBe("The owner's Yoke didn't take it");
  });

  it("offer Withdraw while it's in or on its way, and Offer again once it's out", () => {
    const acts = (s: OwnerOffer["state"]) => offerActions(o("a", s));
    expect(acts("waiting")).toEqual({ withdraw: true, offerAgain: false });
    expect(acts("approved")).toEqual({ withdraw: true, offerAgain: false });
    expect(acts("asking")).toEqual({ withdraw: true, offerAgain: false });
    expect(acts("declined")).toEqual({ withdraw: false, offerAgain: true });
    expect(acts("withdrawn")).toEqual({ withdraw: false, offerAgain: true });
    expect(acts("refused")).toEqual({ withdraw: true, offerAgain: true });
    // Nothing to press while a Withdraw waits for the host; once it refused one, Withdraw tries again.
    expect(acts("withdrawing")).toEqual({ withdraw: false, offerAgain: false });
    expect(offerActions(o("a", "refused", "Withdraw didn't go through: try again", true))).toEqual({ withdraw: true, offerAgain: false });
    // The host's Remove leaves Offer again.
    expect(acts("removed")).toEqual({ withdraw: false, offerAgain: true });
  });
});
