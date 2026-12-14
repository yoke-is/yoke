import { expect, it, vi } from "vitest";
it("distinguishes unread connection status from a confirmed Stop",async()=>{
 vi.resetModules();const signal=await import("./stopSignal");
 expect(signal.connectionsRunning()).toBe(false);expect(signal.connectionPauseReason("loading")).toContain("Checking");
 signal.observeStop(false);expect(signal.connectionsRunning()).toBe(true);
 signal.stopped();expect(signal.connectionPauseReason("attaching")).toBe("Stopped. Resume before attaching.");
});
