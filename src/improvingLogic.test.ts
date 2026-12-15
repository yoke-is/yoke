import { describe, expect, it } from "vitest";
import { improvingMessage } from "./improvingLogic";

const site = { name: "Site" };

describe("improvingMessage", () => {
  it("asks for the improver and its check when turned on, without shell commands", () => {
    const m = improvingMessage(site, true);
    expect(m).toContain("Keep improving is now on for Site");
    expect(m).toContain("agent named improver in this swarm");
    expect(m).toContain("a check every 10 minutes that wakes it whenever a lesson is ready and it's idle");
    expect(m).not.toContain("hourly");
    expect(m).not.toContain("```");
    expect(m).not.toMatch(/schedule (add|rm)/);
  });

  it("asks to remove both when turned off, keeping the lessons", () => {
    const m = improvingMessage(site, false);
    expect(m).toContain("Keep improving is now off for Site");
    expect(m).toContain("Remove the improver's check, the schedule named improve,");
    expect(m).toContain("Leave the lessons already filed");
    expect(m).not.toMatch(/schedule (add|rm)/);
  });

  it("uses no runtime words in either message", () => {
    for (const on of [true, false])
      expect(improvingMessage(site, on)).not.toMatch(/\b(kitchens?|cooks?|sous|retros?|tickets?|beads?)\b/i);
  });
});
