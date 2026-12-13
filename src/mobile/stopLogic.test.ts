import { describe, expect, it } from "vitest";
import { afterAck, stopView, type Stop } from "./stopLogic";
import type { Link } from "./shellLogic";

const connected: Link = { kind: "connected", mac: "imac" };
const sent: Stop = { kind: "sent", id: "c1" };

describe("the phone's Stop", () => {
  it("is offered only when paired and signed in as the Mac's owner", () => {
    for (const kind of ["connected", "connecting", "offline"] as const) {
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
  });

  it("says queued, not sent, while the phone can't reach the Mac", () => {
    expect(stopView(sent, connected)!.line).toBe("Stop sent to imac. Waiting for it to answer.");
    expect(stopView(sent, { kind: "offline", mac: "imac" })!.line).toBe(
      "Stop is queued. It goes to imac once this phone reaches it.",
    );
    expect(stopView(sent, connected)!.actions).toEqual([]);
  });

  it("says stopped only once the Mac acks this stop", () => {
    expect(afterAck(sent, { id: "other", ack: { status: "done" } })).toBe(sent);
    expect(afterAck({ kind: "idle" }, { id: "c1", ack: { status: "done" } })).toEqual({ kind: "idle" });
    expect(afterAck(sent, { id: "c1", ack: { status: "done" } })).toEqual({ kind: "stopped" });
    expect(afterAck(sent, { id: "c1", ack: { status: "already_handled" } })).toEqual({ kind: "stopped" });
    expect(stopView({ kind: "stopped" }, connected)!.line).toBe("imac stopped everything. Start it again on the Mac.");
  });

  it("says plainly when the Mac didn't stop, without its raw error", () => {
    const r = afterAck(sent, { id: "c1", ack: { status: "refused", error: "not a command this Mac takes: x" } });
    expect(r).toEqual({ kind: "not_stopped" });
    const v = stopView(r, connected)!;
    expect(v.line).toBe("imac didn't stop. Try again, or stop it on the Mac.");
    expect(v.danger).toBe(true);
    expect(afterAck(sent, { id: "c1", ack: { status: "failed", error: "x" } })).toEqual({ kind: "not_stopped" });
  });
});
