import { describe, expect, it } from "vitest";
import { instructionsToSave, shownInstructions, type LevelInstructions } from "./autonomyLogic";

const levels: LevelInstructions[] = [
  { level: "yolo", text: "Just act.", default: "- Autonomy is YOLO. Act.", custom: true },
  { level: "teammate", text: "- Autonomy is Teammate. Act.", default: "- Autonomy is Teammate. Act.", custom: false },
];

describe("autonomy instructions", () => {
  it("shows an unsaved edit for its level, else the saved text", () => {
    expect(shownInstructions(levels, { teammate: "draft" }, "teammate")).toBe("draft");
    expect(shownInstructions(levels, { teammate: "draft" }, "yolo")).toBe("Just act.");
    expect(shownInstructions([], {}, "intern")).toBe("");
  });
  it("saves only a real change: own wording, or back to the default", () => {
    expect(instructionsToSave(levels, {}, "yolo")).toBeNull();
    expect(instructionsToSave(levels, { yolo: " Just act. " }, "yolo")).toBeNull();
    expect(instructionsToSave(levels, { yolo: "Ship it." }, "yolo")).toBe("Ship it.");
    // Matching the default, or clearing it, goes back to the generated text.
    expect(instructionsToSave(levels, { yolo: "- Autonomy is YOLO. Act.\n" }, "yolo")).toBe("");
    expect(instructionsToSave(levels, { yolo: "  " }, "yolo")).toBe("");
    // A level still on its default has nothing to reset.
    expect(instructionsToSave(levels, { teammate: "- Autonomy is Teammate. Act." }, "teammate")).toBeNull();
    expect(instructionsToSave(levels, { teammate: "Ask more." }, "teammate")).toBe("Ask more.");
  });
});
