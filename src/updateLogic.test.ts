import { describe, expect, it } from "vitest";
import { afterCheck, startCheck, updateNote, type UpdateState } from "./updateLogic";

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

  it("keeps a launch check quiet when nobody clicked", () => {
    expect(afterCheck({ phase: "checking", manual: false }, false, { kind: "up-to-date" })).toEqual(done(false, { kind: "up-to-date" }));
  });
});
