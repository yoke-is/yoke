import { describe, expect, it } from "vitest";
import { afterLink, afterState, afterWait, stopView, type CommandState, type Stop, type StopReport } from "./stopLogic";
import type { Link } from "./shellLogic";

const connected: Link = { kind: "connected", mac: "imac" };
const queued: Stop = { kind: "sent", id: "c1", phase: "queued" };
const leaving: Stop = { kind: "sent", id: "c1", phase: "leaving" };
const out: Stop = { kind: "sent", id: "c1", phase: "sent" };
const acked = (status: string) => ({ state: "acked" as const, ack: { status } });
const received: Stop = { kind: "received", id: "c1" };
const report = (r: Partial<StopReport>): CommandState => ({
  state: "acked",
  ack: { status: "done" },
  report: { settled: true, checked: true, stopping: [], not_stopped: [], ...r },
});
const line = (s: Stop) => stopView(s, connected)!.line;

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
      { kind: "deleted", mac: "imac" },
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
    expect(afterState(out, "c1", acked("done"))).toEqual(received);
    expect(afterState(out, "c1", acked("already_handled"))).toEqual(received);
    expect(line(received)).toBe("imac got the stop and is stopping every swarm…");
  });

  it("says stopped only when the Mac's report says every swarm stopped", () => {
    expect(afterState(received, "c1", report({}))).toEqual({ kind: "stopped" });
    expect(line({ kind: "stopped" })).toBe("imac stopped every swarm. Only the Mac can start them again.");
    // A page that missed the first ack reads the report straight away.
    expect(afterState(out, "c1", report({}))).toEqual({ kind: "stopped" });
    // Another stop's report, or a plain repeat of the ack, changes nothing.
    expect(afterState(received, "c2", report({}))).toBe(received);
    expect(afterState(received, "c1", acked("done"))).toBe(received);
    // The core forgot it (many commands later): keep what the Mac last said.
    expect(afterState(received, "c1", null)).toBe(received);
  });

  it("names the swarms that didn't stop, as a danger", () => {
    const one = afterState(received, "c1", report({ not_stopped: [{ name: "b", host: "box" }] }));
    expect(one).toEqual({ kind: "partly", swarms: [{ name: "b", host: "box" }] });
    expect(stopView(one, connected)).toMatchObject({ line: "imac couldn't stop b on box. Stop it on the Mac.", danger: true });
    const three = afterState(
      received,
      "c1",
      report({ settled: false, not_stopped: [{ name: "a", host: null }, { name: "b", host: "box" }, { name: "c", host: null }] }),
    );
    expect(line(three)).toBe("imac couldn't stop a on imac, b on box and c on imac. Stop them on the Mac.");
    expect(line({ kind: "partly", swarms: [{ name: "a", host: null }, { name: "c", host: null }] })).toBe(
      "imac couldn't stop a and c. Stop them on the Mac.",
    );
  });

  it("says which swarms are still stopping when the pass hadn't settled, and when it couldn't check", () => {
    const slow = afterState(received, "c1", report({ settled: false, stopping: [{ name: "c", host: "slow" }] }));
    expect(stopView(slow, connected)).toMatchObject({ line: "imac is still stopping c on slow. Check on the Mac that it stops.", danger: false });
    expect(line(afterState(received, "c1", report({ settled: false })))).toBe("imac is still stopping its swarms. Check on the Mac that they stop.");
    const blind = afterState(received, "c1", report({ checked: false }));
    expect(blind).toEqual({ kind: "unchecked" });
    expect(line(blind)).toBe("imac got the stop but couldn't check its swarms. Check on the Mac that they stopped.");
  });

  it("names what else the stop waits for after what it says of the swarms, and never blames them for it", () => {
    const finishing = ["a pull request's move to the front of the merge queue"];
    const waits = "When it answered, Stop was still waiting for a pull request's move to the front of the merge queue to end. Check on the Mac.";
    const says = (r: Parameters<typeof report>[0]) => line(afterState(received, "c1", report({ finishing, ...r })));
    expect(says({})).toBe(`imac stopped every swarm. Only the Mac can start them again. ${waits}`);
    expect(says({ not_stopped: [{ name: "b", host: "box" }] })).toBe(`imac couldn't stop b on box. Stop it on the Mac. ${waits}`);
    expect(says({ settled: false, stopping: [{ name: "c", host: null }] })).toBe(`imac is still stopping c. Check on the Mac that it stops. ${waits}`);
    expect(says({ checked: false })).toBe(`imac got the stop but couldn't check its swarms. Check on the Mac that they stopped. ${waits}`);
    expect(says({ finishing: [] })).toBe("imac stopped every swarm. Only the Mac can start them again.");
  });

  it("stops waiting for a report that doesn't come", () => {
    const late = afterWait(received, "c1");
    expect(late).toEqual({ ...received, late: true });
    expect(line(late)).toBe("imac got the stop but hasn't said whether every swarm stopped. Check on the Mac; only the Mac can start them again.");
    expect(afterWait(received, "c2")).toBe(received);
    expect(afterWait({ kind: "stopped" }, "c1")).toEqual({ kind: "stopped" });
    // A report after the wait still lands.
    expect(afterState(late, "c1", report({}))).toEqual({ kind: "stopped" });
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
    expect(afterLink(received, unpaired)).toEqual({ kind: "idle" });
    expect(afterLink({ kind: "confirm" }, unpaired)).toEqual({ kind: "idle" });
    expect(afterLink(received, connected)).toBe(received);
    expect(afterLink(out, { kind: "signed_out", mac: "imac" })).toBe(out);
  });
});
