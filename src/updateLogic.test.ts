import { describe, expect, it } from "vitest";
import { afterCheck, promptFor, startCheck, updateNote, type UpdateState } from "./updateLogic";

const done = (manual: boolean, outcome: Extract<UpdateState, { phase: "done" }>["outcome"]): UpdateState => ({ phase: "done", manual, outcome });

describe("updateNote", () => {
  it("shows what a background check found, but not its error", () => {
    expect(updateNote(done(false, { kind: "up-to-date" })).text).toBe("Up to date");
    expect(updateNote(done(false, { kind: "error", message: "offline" })).text).toBeNull();
    expect(updateNote(done(false, { kind: "ready", version: "0.2.0" }))).toEqual({ text: "Update ready", tone: "ready", restart: true });
  });

  it("answers a click either way, without the raw error", () => {
    expect(updateNote({ phase: "checking" }).text).toBe("Checking…");
    expect(updateNote(done(true, { kind: "up-to-date" })).text).toBe("Up to date");
    expect(updateNote(done(true, { kind: "error", message: "offline" }))).toEqual({ text: "Couldn't check", tone: "error", restart: false });
    expect(updateNote(done(true, { kind: "ready", version: "0.2.0" })).restart).toBe(true);
  });

  it("says nothing before a check and shows a restart in progress", () => {
    expect(updateNote({ phase: "idle" }).text).toBeNull();
    expect(updateNote({ phase: "restarting" })).toEqual({ text: "Restarting…", tone: "muted", restart: false });
  });
});

describe("startCheck", () => {
  it("does not start a check while restarting into an update", () => {
    expect(startCheck({ phase: "restarting" })).toBeNull();
  });

  it("shows a click's check, even over a ready update", () => {
    expect(startCheck({ phase: "idle" })).toEqual({ phase: "checking" });
    expect(startCheck(done(false, { kind: "ready", version: "0.2.0" }))).toEqual({ phase: "checking" });
  });
});

describe("afterCheck", () => {
  it("shows a click's answer even when a background check reports first", () => {
    expect(afterCheck({ phase: "checking" }, false, { kind: "up-to-date" })).toEqual(done(true, { kind: "up-to-date" }));
  });

  it("leaves a restart under way alone when a check finishes during it", () => {
    expect(afterCheck({ phase: "restarting" }, false, { kind: "ready", version: "0.3.0" })).toEqual({ phase: "restarting" });
  });

  it("keeps a background check quiet when nobody clicked", () => {
    expect(afterCheck({ phase: "idle" }, false, { kind: "up-to-date" })).toEqual(done(false, { kind: "up-to-date" }));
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
    expect(promptFor({ phase: "checking" }, null)).toBeNull();
    expect(promptFor(done(false, { kind: "up-to-date" }), null)).toBeNull();
    expect(promptFor({ phase: "restarting" }, null)).toBeNull();
  });
});
