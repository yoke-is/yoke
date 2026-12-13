import { describe, expect, it } from "vitest";
import { instructionsCopy, type AgentInstructions } from "./instructionsLogic";

const got = (own: boolean): AgentInstructions => ({ text: "t", own, applies: "Applies when the agent next starts.", locked: null });

describe("instructions dialog copy", () => {
  it("says whether the text is the agent's own or a copy of the default", () => {
    expect(instructionsCopy("Ada", false, got(true))).toEqual({ title: "Instructions for Ada", lead: "Ada's own instructions.", save: "Save" });
    expect(instructionsCopy("Ada", false, got(false)).lead).toBe("Ada has no instructions of its own yet: this is a copy of the default from Settings.");
  });

  it("names a reset as one", () => {
    expect(instructionsCopy("Ada", true, got(true))).toEqual({
      title: "Reset Ada's instructions",
      lead: "Ada gets the default instructions from Settings in place of its own.",
      save: "Reset to default",
    });
  });
});
