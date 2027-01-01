// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { buildCleanupSection } from "./buildCleanup";
import { cleanupStatus, runLine, type CleanupRun } from "./buildCleanupLogic";

const NOW = 1_800_000_000_000;
const run = (over: Partial<CleanupRun> = {}): CleanupRun => ({
  at: NOW / 1000 - 3 * 3600, project: "App", host: "local", outcome: "done",
  cleared: [{ worktree: "/a/one", folder: "node_modules" }, { worktree: "/a/two", folder: "src-tauri/target" }],
  free_before: 15_240_000_000, free_after: 23_100_000_000, unconfirmed: null, ...over,
});

describe("what a cleanup did", () => {
  it("gives the disk's own free space, not the folders' size", () => {
    expect(runLine(run(), NOW)).toBe("App on this Mac, 3 h ago: cleared 2 folders. Free disk went from 15.2 GB to 23.1 GB.");
    expect(runLine(run({ host: "studio.local", free_after: null }), NOW)).toBe("App on studio.local, 3 h ago: cleared 2 folders.");
  });
  it("never reads as done when it wasn't", () => {
    const one = [run().cleared[0]];
    expect(runLine(run({ cleared: [] }), NOW)).toBe("App on this Mac, 3 h ago: nothing to clear.");
    expect(runLine(run({ cleared: [], left_alone: true }), NOW)).toBe("App on this Mac, 3 h ago: nothing to clear. A checkout was left alone: a project whose tasks aren't in Beads uses it.");
    expect(runLine(run({ cleared: [], outcome: "failed" }), NOW)).toBe("App on this Mac, 3 h ago: couldn't check everything. Yoke tries again later.");
    expect(runLine(run({ cleared: one, outcome: "stopped" }), NOW)).toContain("cleared 1 folder, then stopped.");
    expect(runLine(run({ cleared: one, outcome: "failed", unconfirmed: "/a/two" }), NOW))
      .toBe("App on this Mac, 3 h ago: cleared 1 folder, but couldn't check everything. Yoke tries again later. Free disk went from 15.2 GB to 23.1 GB. Yoke couldn't confirm the removal in two.");
  });
  it("says why nothing is cleared", () => {
    expect(cleanupStatus({ pause: "autonomy", folders: 1, running: false, runs: [run()] })).toBe("Off: Autonomy asks before high-risk actions.");
    expect(cleanupStatus({ pause: "stopped", folders: 1, running: false, runs: [] })).toContain("everything is stopped");
    expect(cleanupStatus({ pause: "unreadable_autonomy", folders: 1, running: false, runs: [] })).toContain("can't be read");
    expect(cleanupStatus({ pause: null, folders: 1, running: false, runs: [] })).toBe("On, once a day. It hasn't run yet.");
    expect(cleanupStatus({ pause: null, folders: 1, running: false, runs: [run()] })).toBe("On, once a day.");
  });
  it("doesn't promise a first run when no folder qualifies", () => {
    const none = { pause: null, folders: 0, running: false, runs: [] };
    expect(cleanupStatus(none)).toBe("On, once a day. It checks folders whose projects all keep their tasks in Beads, and there are none yet.");
    expect(cleanupStatus({ ...none, running: true })).toBe("On, once a day. It is running now.");
    expect(cleanupStatus({ ...none, pause: "stopped" })).toBe("Paused while everything is stopped.");
  });
  it("names a project whose folder is left alone", () => {
    const on = { pause: null, folders: 1, running: false, runs: [run()] };
    expect(cleanupStatus({ ...on, left_out: ["App"] })).toBe("On, once a day. Left alone: App. A project whose tasks aren't in Beads uses the same folder.");
    expect(cleanupStatus({ ...on, left_out: ["App", "Garden"] })).toBe("On, once a day. Left alone: App, Garden. A project whose tasks aren't in Beads uses the same folder.");
    expect(cleanupStatus({ ...on, left_out: [] })).toBe("On, once a day.");
  });
  it("says a run is under way, the first one too", () => {
    for (const runs of [[], [run()]]) expect(cleanupStatus({ pause: null, folders: 1, running: true, runs })).toBe("On, once a day. It is running now.");
  });
  it("says a run is still ending once it is paused", () => {
    expect(cleanupStatus({ pause: "stopped", folders: 1, running: true, runs: [] })).toBe("Paused while everything is stopped. The run under way is still ending.");
    expect(cleanupStatus({ pause: "autonomy", folders: 1, running: true, runs: [] })).toBe("Off: Autonomy asks before high-risk actions. The run under way is still ending.");
  });
  it("doesn't count what a Stop left alone", () => {
    expect(runLine(run({ cleared: [], outcome: "stopped" }), NOW)).toBe("App on this Mac, 3 h ago: stopped before it cleared a folder.");
    // As when Yoke quit during its first removal.
    expect(runLine(run({ cleared: [], outcome: "stopped", unconfirmed: "/a/two" }), NOW))
      .toBe("App on this Mac, 3 h ago: stopped before it cleared a folder. Yoke couldn't confirm the removal in two.");
  });
});

describe("Settings → Disk space", () => {
  it("shows every run, and earlier ones while it is off", async () => {
    const box = buildCleanupSection(vi.fn(async () => ({ pause: "autonomy", folders: 1, running: false, runs: [run(), run({ host: "studio.local" })] })) as never);
    await vi.waitFor(() => expect(box.querySelectorAll(".cleanup-runs li")).toHaveLength(2));
    expect(box.querySelector("[role=status]")!.textContent).toContain("Off");
  });
  it("says so when the log can't be read", async () => {
    const box = buildCleanupSection(vi.fn(async () => { throw new Error("x"); }) as never);
    await vi.waitFor(() => expect(box.querySelector("[role=status]")!.textContent).toBe("Yoke couldn't read what it cleared."));
    expect(box.querySelector<HTMLElement>(".cleanup-runs")!.hidden).toBe(true);
  });
});
