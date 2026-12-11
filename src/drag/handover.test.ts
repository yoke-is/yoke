import { describe, expect, it, vi } from "vitest";
import { handover } from "./handover";

/** A main composer whose letting go can be held open, logging what happens in order. */
function rig() {
  const log: string[] = [];
  let release: (() => void) | null = null;
  const h = handover({
    letGo: () => {
      log.push("letGo");
      return new Promise<void>((r) => (release = () => (log.push("let go"), r())));
    },
    takeBack: () => log.push("takeBack"),
  });
  return { h, log, finishLetGo: () => release?.() };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("lending the mic", () => {
  it("a close while the main composer is still letting go takes it back only after", async () => {
    const { h, log, finishLetGo } = rig();
    const a = {};
    const parked = h.park(a);
    const back = h.unpark(a, async () => void log.push("borrower lets go"));
    await tick();
    expect(log).toEqual(["letGo"]);
    expect(h.parked).toBe(true);
    finishLetGo();
    await parked;
    await back;
    expect(log).toEqual(["letGo", "let go", "borrower lets go", "takeBack"]);
    expect(h.parked).toBe(false);
  });

  it("a second borrower keeps it: the first one's close doesn't bring the main composer back", async () => {
    const { h, log, finishLetGo } = rig();
    const a = {};
    const b = {};
    const first = h.park(a);
    await tick();
    finishLetGo();
    await first;
    const closing = h.unpark(a, async () => void log.push("a lets go"));
    const second = h.park(b);
    await closing;
    await second;
    expect(h.parked).toBe(true);
    expect(log).not.toContain("takeBack");
    await h.unpark(b, async () => void log.push("b lets go"));
    expect(log.slice(-2)).toEqual(["b lets go", "takeBack"]);
  });

  it("a borrower that fails to let go still gives the mic back", async () => {
    const { h, log, finishLetGo } = rig();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = {};
    const parked = h.park(a);
    await tick();
    finishLetGo();
    await parked;
    await h.unpark(a, async () => {
      throw new Error("stop failed");
    });
    expect(h.parked).toBe(false);
    expect(log).toContain("takeBack");
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    // The queue keeps working after a failure.
    const again = h.park({});
    await tick();
    finishLetGo();
    await again;
    expect(h.parked).toBe(true);
  });
});
