import { describe, expect, it } from "vitest";
import { afterCheck, checkDue, failedCheckBase, promptFor, startCheck, updateNote, woke, type UpdateState } from "./updateLogic";

const done = (manual: boolean, outcome: Extract<UpdateState, { phase: "done" }>["outcome"]): UpdateState => ({ phase: "done", manual, outcome });

describe("updateNote", () => {
  it("keeps automatic checks quiet unless an update is ready", () => {
    expect(updateNote({ phase: "checking", manual: false }).text).toBeNull();
    expect(updateNote(done(false, { kind: "up-to-date" })).text).toBeNull();
    expect(updateNote(done(false, { kind: "error", message: "offline" })).text).toBeNull();
    expect(updateNote(done(false, { kind: "ready", version: "0.2.0" }))).toEqual({ text: "v0.2.0 is ready", tone: "ready", restart: true });
  });

  it("answers a click either way", () => {
    expect(updateNote({ phase: "checking", manual: true }).text).toBe("Checking…");
    expect(updateNote(done(true, { kind: "up-to-date" })).text).toBe("Up to date");
    expect(updateNote(done(true, { kind: "error", message: "offline" }))).toEqual({ text: "Couldn't update: offline", tone: "error", restart: false });
    expect(updateNote(done(true, { kind: "ready", version: "0.2.0" })).restart).toBe(true);
  });

  it("says nothing before a check and shows a restart in progress", () => {
    expect(updateNote({ phase: "idle" }).text).toBeNull();
    expect(updateNote({ phase: "restarting" })).toEqual({ text: "Restarting…", tone: "muted", restart: false });
  });
});

describe("startCheck", () => {
  it("does not start a check while restarting into an update", () => {
    expect(startCheck({ phase: "restarting" }, true)).toBeNull();
    expect(startCheck({ phase: "restarting" }, false)).toBeNull();
  });

  it("shows a click, keeps a launch check quiet and leaves a ready update showing", () => {
    expect(startCheck({ phase: "idle" }, true)).toEqual({ phase: "checking", manual: true });
    expect(startCheck({ phase: "idle" }, false)).toEqual({ phase: "checking", manual: false });
    const ready = done(false, { kind: "ready", version: "0.2.0" });
    expect(startCheck(ready, false)).toBe(ready);
    expect(startCheck(ready, true)).toEqual({ phase: "checking", manual: true });
  });
});

describe("afterCheck", () => {
  it("shows a click's answer even when the launch check finishes first", () => {
    expect(afterCheck({ phase: "checking", manual: true }, false, { kind: "up-to-date" })).toEqual(done(true, { kind: "up-to-date" }));
  });

  it("leaves a restart under way alone when a check finishes during it", () => {
    expect(afterCheck({ phase: "restarting" }, false, { kind: "ready", version: "0.3.0" })).toEqual({ phase: "restarting" });
  });

  it("keeps a launch check quiet when nobody clicked", () => {
    expect(afterCheck({ phase: "checking", manual: false }, false, { kind: "up-to-date" })).toEqual(done(false, { kind: "up-to-date" }));
  });
});

describe("checkDue", () => {
  const hour = 3_600_000;
  const minute = 60_000;
  it("checks again once the interval has passed since the last check", () => {
    expect(checkDue(10 * minute, 0, 9 * minute, hour, minute)).toBe(false);
    expect(checkDue(hour, 0, hour - minute, hour, minute)).toBe(true);
  });

  it("checks after a wake, when the timer stalled for several ticks", () => {
    expect(checkDue(30 * minute, 0, 25 * minute, hour, minute)).toBe(true);
    expect(checkDue(30 * minute, 0, 29 * minute, hour, minute)).toBe(false);
    expect(woke(30 * minute, 25 * minute, minute)).toBe(true);
    expect(woke(30 * minute, 29 * minute, minute)).toBe(false);
  });

  it("retries a failed check after a few minutes, not a whole interval", () => {
    const failed = 30 * minute;
    const base = failedCheckBase(failed, hour, 5 * minute, 1);
    expect(checkDue(failed + 4 * minute, base, failed + 3 * minute, hour, minute)).toBe(false);
    expect(checkDue(failed + 5 * minute, base, failed + 4 * minute, hour, minute)).toBe(true);
    expect(failedCheckBase(failed, 15_000, 5 * minute, 1)).toBe(failed);
  });

  it("goes back to the full interval after three failures in a row", () => {
    expect(failedCheckBase(30 * minute, hour, 5 * minute, 3)).toBe(30 * minute - hour + 5 * minute);
    expect(failedCheckBase(30 * minute, hour, 5 * minute, 4)).toBe(30 * minute);
  });
});

describe("promptFor", () => {
  const ready = done(false, { kind: "ready", version: "0.2.0" });
  it("offers a ready update without a click", () => {
    expect(promptFor(ready, null)).toBe("0.2.0");
    expect(promptFor(done(true, { kind: "ready", version: "0.2.0" }), null)).toBe("0.2.0");
  });

  it("stays away after Later for that version, and comes back for a newer one", () => {
    expect(promptFor(ready, "0.2.0")).toBeNull();
    expect(promptFor(done(false, { kind: "ready", version: "0.3.0" }), "0.2.0")).toBe("0.3.0");
  });

  it("shows nothing without a ready update or while restarting", () => {
    expect(promptFor({ phase: "idle" }, null)).toBeNull();
    expect(promptFor({ phase: "checking", manual: false }, null)).toBeNull();
    expect(promptFor(done(false, { kind: "up-to-date" }), null)).toBeNull();
    expect(promptFor({ phase: "restarting" }, null)).toBeNull();
  });
});
