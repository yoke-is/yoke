import { describe, expect, it } from "vitest";
import { approveTip, denyTip, heldSince, heldTo } from "./heldLogic";

describe("heldSince", () => {
  const held = { member: "m1", id: "c1", text: "hi" };
  const now = 1_800_000_000_000;
  it("says how long ago it was held", () => {
    expect(heldSince({ ...held, held_at: now - 30_000 }, now)).toBe("held just now");
    expect(heldSince({ ...held, held_at: now - 5 * 60_000 }, now)).toBe("held 5 min ago");
    expect(heldSince({ ...held, held_at: now - 3 * 3_600_000 }, now)).toBe("held 3 h ago");
  });
  it("says nothing for one an older Yoke held without a time", () => {
    expect(heldSince(held, now)).toBeNull();
  });
  it("reads a time a little ahead of this clock as just now", () => {
    expect(heldSince({ ...held, held_at: now + 5_000 }, now)).toBe("held just now");
  });
});

describe("an Owner's own agent held for Approve", () => {
  const held = { member: "m1", id: "c1", text: "Let scout, a Gemini agent on their Mac, join", offer: { name: "scout", runtime: "gemini" } };
  it("reads as letting their agent join, not as a message or a new agent", () => {
    expect(heldTo(held)).toBe("let their agent scout join");
    expect(approveTip(held)).toBe("Let scout join; it runs on their Mac, and isn't asked about again");
    expect(denyTip(held, "Sam")).toBe("Don't let it join; Sam is told you declined it");
  });
});
