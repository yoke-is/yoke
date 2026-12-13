import { describe, expect, it } from "vitest";
import { sessionsLine } from "./sessionsLogic";

const tick = { lines: 0, sent: 0, found: 0, sent_today: 12, day_cap: 600, errors: [] as string[] };

describe("sessionsLine", () => {
  it("counts delivery reservations today against the cap", () => {
    expect(sessionsLine(tick)).toBe("12 of 600 reads reserved today.");
  });
  it("says when the cap is reached and names the first failure", () => {
    expect(sessionsLine({ ...tick, sent_today: 600, errors: ["eng1: timeout", "eng2: timeout"] })).toBe(
      "600 of 600 reads reserved today. The rest wait until tomorrow (UTC). The last round hit 2 problems: eng1: timeout",
    );
  });
  it("reports discarded lines even after the failing round", () => {
    expect(sessionsLine({ ...tick, dropped: 59 })).toContain("59 lines were discarded; those lines will not be sent again.");
  });
  it("claims no cap when the round couldn't learn it", () => {
    expect(sessionsLine({ ...tick, sent_today: 0, day_cap: 0, errors: ["kitchen didn't answer"] })).toBe("The last round hit a problem: kitchen didn't answer");
  });
});
