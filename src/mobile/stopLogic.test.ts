import { describe, expect, it } from "vitest";
import { afterLink, afterState, stopView, type Stop } from "./stopLogic";
import type { Link } from "./shellLogic";

const connected: Link = { kind: "connected", mac: "imac" };
const queued: Stop = { kind: "sent", id: "c1", phase: "queued" };
const leaving: Stop = { kind: "sent", id: "c1", phase: "leaving" };
const out: Stop = { kind: "sent", id: "c1", phase: "sent" };
const acked = (status: string) => ({ state: "acked" as const, ack: { status } });

describe("the phone's Stop", () => {
  it("is offered only when paired and signed in as the Mac's owner", () => {
    for (const kind of ["connected", "away", "connecting", "offline"] as const) {
      expect(stopView({ kind: "idle" }, { kind, mac: "imac" })!.actions).toEqual([{ label: "Stop", does: "ask" }]);
    }
    for (const link of [
      { kind: "unpaired" },
      { kind: "signed_out", mac: "imac" },
      { kind: "mismatch", mac: "imac" },
      { kind: "removed", mac: "imac" },
      { kind: "retired", mac: "imac" },
    ] as Link[]) {
      expect(stopView({ kind: "idle" }, link)).toBeNull();
    }
  });

  it("asks first, saying what stops and that only the Mac resumes", () => {
    const v = stopView({ kind: "confirm" }, connected)!;
    expect(v.line).toBe("Stop every agent, schedule and connection on imac? Only the Mac can start them again.");
    expect(v.actions.map((a) => a.does)).toEqual(["send", "cancel"]);
    expect(stopView({ kind: "sending" }, connected)!.actions).toEqual([]);
  });

  it("can be taken back only while it is still on the phone", () => {
    const q = stopView(queued, { kind: "offline", mac: "imac" })!;
    expect(q.line).toBe("Stop is queued. It goes to imac once this phone reaches it.");
    expect(q.actions).toEqual([{ label: "Don't send", does: "withdraw" }]);
    const o = stopView(out, connected)!;
    expect(o.line).toBe("Stop sent. imac stops as soon as it reads it.");
    expect(o.actions).toEqual([]);
    expect(afterState(queued, "c1", { state: "sent" })).toEqual(out);
    // Being written: no withdrawing, and not yet called sent.
    expect(afterState(queued, "c1", { state: "leaving" })).toEqual(leaving);
    expect(stopView(leaving, connected)).toEqual({ line: "Stop is on its way to imac.", actions: [], danger: false });
    // A read from before it left, answered after the event that says it did.
    expect(afterState(out, "c1", { state: "queued" })).toBe(out);
    expect(afterState(out, "c1", { state: "leaving" })).toBe(out);
  });

  it("says the Mac got the stop, never that it stopped, once the Mac acks this stop", () => {
    expect(afterState(out, "other", acked("done"))).toBe(out);
    expect(afterState({ kind: "idle" }, "c1", acked("done"))).toEqual({ kind: "idle" });
    expect(afterState(out, "c1", acked("done"))).toEqual({ kind: "received" });
    expect(afterState(out, "c1", acked("already_handled"))).toEqual({ kind: "received" });
    expect(stopView({ kind: "received" }, connected)!.line).toBe(
      "imac got the stop and is stopping everything. Check on the Mac that it all stopped; only the Mac can start it again.",
    );
  });

  it("goes back to Stop when the core no longer knows the command", () => {
    expect(afterState(queued, "c1", null)).toEqual({ kind: "idle" });
  });

  it("says plainly when the Mac didn't stop, without its raw error", () => {
    const r = afterState(out, "c1", { state: "acked", ack: { status: "refused", error: "not a command: x" } });
    expect(r).toEqual({ kind: "not_stopped" });
    const v = stopView(r, connected)!;
    expect(v.line).toBe("imac didn't stop. Try again, or stop it on the Mac.");
    expect(v.danger).toBe(true);
    expect(afterState(out, "c1", acked("failed"))).toEqual({ kind: "not_stopped" });
  });

  it("drops an old outcome once the phone can't stop that Mac, but keeps one on its way", () => {
    const unpaired: Link = { kind: "unpaired" };
    expect(afterLink({ kind: "received" }, unpaired)).toEqual({ kind: "idle" });
    expect(afterLink({ kind: "confirm" }, unpaired)).toEqual({ kind: "idle" });
    expect(afterLink({ kind: "received" }, connected)).toEqual({ kind: "received" });
    expect(afterLink(out, { kind: "signed_out", mac: "imac" })).toBe(out);
  });
});
