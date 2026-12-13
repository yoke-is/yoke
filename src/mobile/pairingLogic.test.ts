import { describe, expect, it, vi } from "vitest";
import { scanAndPair, type PairDeps } from "./pairingLogic";

function deps(over: Partial<PairDeps> = {}): PairDeps {
  return {
    checkPermissions: vi.fn(async () => "granted" as const),
    requestPermissions: vi.fn(async () => "granted" as const),
    scan: vi.fn(async () => "yoke://pair/r1#k=K&r=https://yoke.is"),
    pair: vi.fn(async () => ({ relay: "https://yoke.is", mac: "imac" })),
    ...over,
  };
}

describe("pairing by scanning the Mac's code", () => {
  it("hands the scanned code to the core", async () => {
    const d = deps();
    expect(await scanAndPair(d)).toEqual({ kind: "paired", mac: "imac" });
    expect(d.pair).toHaveBeenCalledWith("yoke://pair/r1#k=K&r=https://yoke.is");
    expect(d.requestPermissions).not.toHaveBeenCalled();
  });

  it("asks for the camera first, and stops if it is refused", async () => {
    const d = deps({ checkPermissions: vi.fn(async () => "prompt" as const) });
    expect(await scanAndPair(d)).toEqual({ kind: "paired", mac: "imac" });
    expect(d.requestPermissions).toHaveBeenCalled();
    const no = deps({
      checkPermissions: vi.fn(async () => "denied" as const),
      requestPermissions: vi.fn(async () => "denied" as const),
    });
    const r = await scanAndPair(no);
    expect(r.kind).toBe("error");
    expect(no.scan).not.toHaveBeenCalled();
  });

  it("treats a camera permission call that fails as a refusal", async () => {
    const d = deps({
      checkPermissions: vi.fn(async () => Promise.reject(new Error("plugin missing"))),
      requestPermissions: vi.fn(async () => Promise.reject(new Error("plugin missing"))),
    });
    const r = await scanAndPair(d);
    expect(r.kind).toBe("error");
    expect(d.scan).not.toHaveBeenCalled();
  });

  it("says nothing when the scan is cancelled", async () => {
    expect(await scanAndPair(deps({ scan: vi.fn(async () => Promise.reject("cancelled")) }))).toEqual({
      kind: "cancelled",
    });
  });

  it("shows the core's sentence for a wrong code, and never the scanner's own words", async () => {
    const wrong = deps({ pair: vi.fn(async () => Promise.reject("That isn't a Yoke pairing code.")) });
    expect(await scanAndPair(wrong)).toEqual({ kind: "error", message: "That isn't a Yoke pairing code." });
    const sim = deps({ scan: vi.fn(async () => Promise.reject("No camera available on this device (e.g., iOS Simulator)")) });
    expect(await scanAndPair(sim)).toEqual({ kind: "error", message: "This device has no camera to scan with." });
    const odd = deps({ scan: vi.fn(async () => Promise.reject(new Error("AVFoundation -11800"))) });
    expect(await scanAndPair(odd)).toEqual({ kind: "error", message: "The camera couldn't scan the code. Try again." });
  });
});
