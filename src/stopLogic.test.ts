import { describe, expect, it } from "vitest";
import { failedWhileStopped, isStopKey, stopLine, stopSince, stopTitle } from "./stopLogic";

const key = (over: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({ key: ".", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });

describe("the stop bar", () => {
  it("says everything is stopped only when nothing but terminals still runs", () => {
    expect(stopTitle({ stopped: true, saved: true, running: ["Terminals"] })).toBe("Everything is stopped");
    expect(stopTitle({ stopped: true, saved: true, running: ["Agents and their schedules", "Terminals"] })).toBe("Not everything stopped");
  });

  it("names what still runs", () => {
    expect(stopLine({ stopped: true, saved: true, running: ["Agents and their schedules", "Update downloads", "Terminals"] })).toBe(
      "Nothing new starts. Still running: Agents and their schedules, Update downloads and Terminals.",
    );
    expect(stopLine({ stopped: true, saved: true, running: ["Terminals"] })).toBe("Nothing new starts. Still running: Terminals.");
  });

  it("says when the stop couldn't be saved", () => {
    expect(stopLine({ stopped: true, saved: false, running: ["Terminals"] })).toBe(
      "Nothing new starts. Still running: Terminals. The stop couldn't be saved, so restarting Yoke won't keep it.",
    );
  });

  it("says why when the saved stop couldn't be read", () => {
    expect(stopLine({ stopped: true, saved: true, by: "unreadable", running: ["Terminals"] })).toBe(
      "Yoke couldn't read its saved stop, so it stays stopped. Nothing new starts. Still running: Terminals.",
    );
  });

  it("gives the time it stopped, or nothing without one", () => {
    // The person's own clock: 9:41 AM, or 09:41 on a 24-hour one.
    expect(stopSince(new Date(2026, 11, 13, 9, 41).getTime())).toMatch(/^since 0?9:41/);
    expect(stopSince(undefined)).toBe("");
  });
});

describe("the stop key", () => {
  it("is ⌘. and nothing else", () => {
    expect(isStopKey(key({ metaKey: true }))).toBe(true);
    expect(isStopKey(key({}))).toBe(false);
    expect(isStopKey(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isStopKey(key({ ctrlKey: true }))).toBe(false);
    expect(isStopKey(key({ metaKey: true, key: "," }))).toBe(false);
  });
});

describe("failedWhileStopped", () => {
  it("names Resume for a stopped refusal, and keeps the usual text otherwise", () => {
    const msg = "Everything is stopped. Resume to sign in an account.";
    expect(failedWhileStopped({ kind: "stopped", message: msg }, "Couldn't send: try again")).toBe(msg);
    expect(failedWhileStopped({ kind: "failed", message: "x" }, "Couldn't send: try again")).toBe("Couldn't send: try again");
    expect(failedWhileStopped("bare string", "Couldn't send")).toBe("Couldn't send");
    expect(failedWhileStopped(null, "Couldn't send")).toBe("Couldn't send");
    expect(failedWhileStopped(undefined, "Couldn't send")).toBe("Couldn't send");
  });
});
