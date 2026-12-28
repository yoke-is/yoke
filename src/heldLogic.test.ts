import { describe, expect, it } from "vitest";
import { approveLabel, approveTip, denyTip, heldSince, heldTo, hireNote, needsHost } from "./heldLogic";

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

describe("an Owner's request for a new agent held for Approve", () => {
  const ask = (backend: string) => ({ member: "m1", id: "a1", text: "Add an agent called eng2", hire: { name: "eng2", backend } });
  it("names the runtime it asked for", () => {
    expect(heldTo(ask("codex"))).toBe("add a Codex agent eng2");
    expect(heldTo(ask("claude"))).toBe("add a Claude agent eng2");
    expect(approveTip(ask("codex"))).toBe("Start eng2 on your Mac and your agent login now");
    expect(denyTip(ask("codex"), "Sam")).toBe("Don't add it; Sam is told you declined it");
  });
});

describe("a new agent whose start failed", () => {
  const hire = { name: "eng2", backend: "codex", start: { state: "failed" as const, error: "It hasn't answered for 5 minutes" } };
  const held = { member: "m1", id: "a1", text: "Add an agent called eng2", hire };
  it("offers Retry, says why, and tells its asker why on Deny", () => {
    expect([approveLabel(held), hireNote(held), needsHost(held)]).toEqual(["Retry", "Failed: It hasn't answered for 5 minutes.", true]);
    expect(approveTip(held)).toBe("Try to start eng2 again");
    expect(denyTip(held, "Sam")).toBe("Stop trying to add it; Sam is told why it didn't start");
  });
  it("a message kept for its agent's day still reads as waiting for Approve", () => {
    const capped = { member: "m1", id: "c1", text: "hi", capped: "full", approved: { state: "approved_by", name: "Omar" } };
    expect([approveLabel(capped), hireNote(capped), needsHost(capped)]).toEqual(["Approve", null, true]);
  });
});
