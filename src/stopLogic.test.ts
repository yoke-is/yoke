import { describe, expect, it } from "vitest";
import { afterResume, canResume, failedWhen, canRetry, failedWhileStopped, isStopKey, kitchenLine, kitchensUnchecked, nodeUnconfirmed, stopLine, stopNote, stopSince, stopTitle, type KitchenStop, type StopState } from "./stopLogic";

const key = (over: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({ key: ".", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });

describe("the stop bar", () => {
  it("reports a Resume's failed reopens and the kitchens it left suspended, apart", () => {
    const base = { stopped: false, saved: true, global_key: true, running: ["Terminals"] };
    expect(afterResume(base)).toEqual([]);
    expect(afterResume({ ...base, not_reopened: ["api on studio: timed out"], left_suspended: ["a on local", "b on local"] })).toEqual([
      "Resumed, but couldn't reopen: api on studio: timed out",
      "No project uses a on local, b on local any more, so they stay suspended.",
    ]);
  });

  it("says a Mac couldn't be reached in plain words, not ssh's", () => {
    const base = { stopped: false, saved: true, global_key: true, running: ["Terminals"] };
    expect(afterResume({ ...base, not_reopened: ["yoke on imac: can't reach imac: ssh: Could not resolve hostname imac.local: nodename nor servname provided", "api on studio: timed out"] })).toEqual([
      "Resumed, but couldn't reopen: yoke on imac: Yoke couldn't reach imac; api on studio: timed out",
    ]);
  });

  it("dates a saved failed reopen, so one from an earlier run doesn't read as current", () => {
    const base = { stopped: false, saved: true, global_key: true, running: ["Terminals"], not_reopened: ["api on studio: timed out"] };
    const now = new Date(2026, 11, 14, 9, 30).getTime();
    const at = new Date(2026, 11, 13, 15, 6).getTime();
    const time = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(afterResume({ ...base, not_reopened_at: at }, now)).toEqual([`Resumed, but couldn't reopen (yesterday at ${time}): api on studio: timed out`]);
  });

  it("names a failure's day by the calendar", () => {
    const now = new Date(2026, 11, 14, 0, 30).getTime();
    const t = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const late = new Date(2026, 11, 13, 23, 50);
    expect(failedWhen(late.getTime(), now)).toBe(`yesterday at ${t(late)}`);
    const early = new Date(2026, 11, 14, 0, 5);
    expect(failedWhen(early.getTime(), now)).toBe(`today at ${t(early)}`);
    const older = new Date(2026, 11, 10, 15, 6);
    expect(failedWhen(older.getTime(), now)).toBe(`${older.toLocaleDateString([], { month: "short", day: "numeric" })} at ${t(older)}`);
    const lastYear = new Date(2025, 11, 10, 15, 6);
    expect(failedWhen(lastYear.getTime(), now)).toContain("2025");
  });

  it("says everything is stopped only when nothing but terminals still runs", () => {
    expect(stopTitle({ stopped: true, saved: true, global_key: true, running: ["Terminals"] })).toBe("Everything is stopped");
    expect(stopTitle({ stopped: true, saved: true, global_key: true, running: ["Agents and their schedules", "Terminals"] })).toBe("Not everything stopped");
  });

  it("names what still runs", () => {
    expect(stopLine({ stopped: true, saved: true, global_key: true, running: ["Agents and their schedules", "Update downloads", "Terminals"] })).toBe(
      "Nothing new starts. Still running: Agents and their schedules, Update downloads and Terminals.",
    );
    expect(stopLine({ stopped: true, saved: true, global_key: true, running: ["Terminals"] })).toBe("Nothing new starts. Still running: Terminals.");
  });

  it("says when the stop couldn't be saved", () => {
    expect(stopLine({ stopped: true, saved: false, global_key: true, running: ["Terminals"] })).toBe(
      "Nothing new starts. Still running: Terminals. The stop couldn't be saved, so restarting Yoke won't keep it.",
    );
  });

  it("says why when the saved stop couldn't be read", () => {
    expect(stopLine({ stopped: true, saved: true, global_key: true, by: "unreadable", running: ["Terminals"] })).toBe(
      "Yoke couldn't read its saved stop, so it stays stopped. Nothing new starts. Still running: Terminals.",
    );
  });

  it("gives the time it stopped, or nothing without one", () => {
    // The person's own clock: 9:41 AM, or 09:41 on a 24-hour one.
    expect(stopSince(new Date(2026, 11, 13, 9, 41).getTime())).toMatch(/^since 0?9:41/);
    expect(stopSince(undefined)).toBe("");
  });
});

describe("the bar's kitchens", () => {
  const base = { stopped: true, saved: true, global_key: true, running: ["Terminals"] };
  const k = (over: Partial<KitchenStop>): KitchenStop => ({ host: "local", name: "yoke", result: "suspended", before: "running", ...over });

  it("says everything is stopped only once every kitchen is suspended", () => {
    expect(stopTitle({ ...base, kitchens: [k({}), k({ name: "site", before: "suspended" })] })).toBe("Everything is stopped");
    for (const result of ["pending", "running", "unreachable"] as const) {
      expect(stopTitle({ ...base, kitchens: [k({}), k({ name: "site", result })] })).toBe("Not everything stopped");
    }
  });

  it("never says everything is stopped before the kitchens were checked", () => {
    expect(stopTitle({ ...base, settled: false, checked: false, kitchens: [] })).toBe("Not everything stopped");
    expect(stopTitle({ ...base, settled: true, checked: false, kitchens: [] })).toBe("Not everything stopped");
    expect(stopTitle({ ...base, settled: true, checked: true, kitchens: [] })).toBe("Everything is stopped");
    expect(stopTitle({ ...base, settled: true, checked: true, kitchens: [], kitchens_problem: "Couldn't read the projects" })).toBe("Not everything stopped");
    expect(kitchensUnchecked({ ...base, settled: false, checked: false })).toBeNull();
    expect(kitchensUnchecked({ ...base, settled: true, checked: false })).toBe("Agents may still run: their swarms haven't been stopped yet.");
    expect(kitchensUnchecked({ ...base, settled: true, checked: false, kitchens_problem: "Couldn't read the projects" })).toBe("Agents may still run: Couldn't read the projects");
    expect(kitchensUnchecked({ ...base, settled: true, checked: true })).toBeNull();
  });

  it("names this Mac's node while it hasn't confirmed Stop, and clears once it does", () => {
    const all = { ...base, settled: true, checked: true, kitchens: [k({})] };
    expect(stopTitle({ ...all, node_unconfirmed: true })).toBe("Not everything stopped");
    expect(nodeUnconfirmed({ ...all, node_unconfirmed: true })).toBe("Agents on this Mac's node may still run: it hasn't confirmed Stop yet. Yoke keeps asking.");
    expect(stopTitle({ ...all, node_unconfirmed: false })).toBe("Everything is stopped");
    expect(nodeUnconfirmed({ ...all, node_unconfirmed: false })).toBeNull();
    expect(nodeUnconfirmed(all)).toBeNull();
    expect(nodeUnconfirmed({ ...all, stopped: false, node_unconfirmed: true })).toBeNull();
  });

  it("gives each kitchen a line, naming the host when it isn't this Mac", () => {
    expect(kitchenLine(k({}))).toBe("yoke: suspended");
    expect(kitchenLine(k({ before: "suspended" }))).toBe("yoke: was already suspended, and stays so on Resume");
    expect(kitchenLine(k({ before: "suspended", problem: "not found on local" }))).toBe("yoke: was already suspended, and stays so on Resume (not found on local)");
    expect(kitchenLine(k({ result: "pending" }))).toBe("yoke: stopping…");
    expect(kitchenLine(k({ result: "running", problem: "busy" }))).toBe("yoke: still running (busy)");
    expect(kitchenLine(k({ host: "studio", result: "unreachable", before: undefined }))).toBe("yoke on studio: couldn't be reached");
  });

  it("offers Retry only for a kitchen the stop didn't suspend", () => {
    expect(canRetry(k({ result: "running" }))).toBe(true);
    expect(canRetry(k({ result: "unreachable" }))).toBe(true);
    expect(canRetry(k({}))).toBe(false);
    expect(canRetry(k({ result: "pending" }))).toBe(false);
  });

  it("holds Resume until every kitchen has answered", () => {
    expect(canResume({ ...base, settled: false })).toBe(false);
    expect(canResume({ ...base, settled: true })).toBe(true);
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

describe("stopNote", () => {
  const s = { stopped: false, running: ["Terminals"], saved: true, global_key: true };
  it("says how to stop and that terminals keep running", () => {
    const [first, ...rest] = stopNote(s);
    expect(first).toMatch(/^⌃⌥⌘\. stops everything Yoke runs/);
    expect(first).toContain("Your own terminals keep running.");
    expect(first).toContain("Emergency Stop… (⌘⇧.) in the Yoke menu asks you to confirm first; Stop Everything there stops immediately.");
    expect(first).not.toContain("toolbar");
    expect(rest).toEqual([]);
  });

  it("says when macOS refused the key, and never claims it works from anywhere then", () => {
    const lines = stopNote({ ...s, global_key: false });
    expect(lines[0]).toMatch(/^⌃⌥⌘\. stops everything Yoke runs while Yoke is in front\./);
    expect(lines.join(" ")).not.toContain("from anywhere");
    expect(lines[1]).toMatch(/^macOS didn't give Yoke ⌃⌥⌘\. for the whole Mac/);
  });

  it("is still true about the bar for a stop the menu made", () => {
    expect(stopLine({ ...s, stopped: true, by: "menu" })).toBe("Nothing new starts. Still running: Terminals.");
  });

  it("doesn't claim the key failed before the state is known", () => {
    expect(stopNote(null)).toHaveLength(1);
  });
});

it("never shows Kitchen's own error on the stop bar", () => {
  const base = { stopped: true, running: [], saved: true, global_key: true } as unknown as StopState;
  const raw = "command failed: kitchen suspend on imac: ERR_KITCHEN supervisor unavailable";
  expect(afterResume({ ...base, not_reopened: [`chef on imac: ${raw}`] })).toEqual(["Resumed, but couldn't reopen: chef on imac: its agents couldn't start again"]);
  expect(kitchenLine({ host: "imac", name: "chef", result: "suspended", problem: raw })).toBe("chef on imac: suspended");
  expect(kitchensUnchecked({ ...base, settled: true, checked: false, kitchens_problem: raw })).toBe("Agents may still run: Yoke couldn't check every project");
});
