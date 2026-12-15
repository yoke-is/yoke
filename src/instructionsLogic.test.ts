import { describe, expect, it } from "vitest";
import { instructionsCopy, type AgentInstructions } from "./instructionsLogic";

const got = (own: boolean): AgentInstructions => ({ text: "t", own, applies: "Applies when the agent next starts.", locked: null });

describe("instructions dialog copy", () => {
  it("says whether the text is the agent's own or a copy of the default", () => {
    expect(instructionsCopy("Ada", false, got(true))).toEqual({ title: "Instructions for Ada", lead: "Ada's own instructions.", save: "Save" });
    expect(instructionsCopy("Ada", false, got(false)).lead).toBe("No custom instructions; copy of Settings defaults.");
  });

  it("names a reset as one", () => {
    expect(instructionsCopy("Ada", true, got(true))).toEqual({
      title: "Reset Ada's instructions",
      lead: "Replaces Ada's instructions with Settings defaults.",
      save: "Reset",
    });
  });
});
