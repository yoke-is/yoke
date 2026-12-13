import { describe, expect, it } from "vitest";
import { safeUpdateMoment, UPDATE_IDLE_MS, type UpdateSafety } from "./updateSafetyLogic";
const quiet: UpdateSafety = { draft: false, recording: false, dialog: false, replying: false, editing: false, focused: true };
describe("safe update moment", () => {
  it("waits for thirty seconds, then permits the first quiet moment", () => {
    expect(safeUpdateMoment(quiet, UPDATE_IDLE_MS - 1)).toBe(false);
    expect(safeUpdateMoment(quiet, UPDATE_IDLE_MS)).toBe(true);
  });
  it.each(["draft", "recording", "dialog", "replying", "editing"] as const)("waits while %s is active, however long the person was idle", key => {
    expect(safeUpdateMoment({ ...quiet, [key]: true }, UPDATE_IDLE_MS * 10)).toBe(false);
    expect(safeUpdateMoment(quiet, UPDATE_IDLE_MS * 10)).toBe(true);
  });
  it("waits while another app or a native dialog has focus", () => {
    expect(safeUpdateMoment({ ...quiet, focused: false }, UPDATE_IDLE_MS * 10)).toBe(false);
  });
});
