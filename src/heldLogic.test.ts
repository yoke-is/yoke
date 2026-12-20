import { describe, expect, it } from "vitest";
import { heldSince } from "./heldLogic";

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
