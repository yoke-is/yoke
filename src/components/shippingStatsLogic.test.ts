import { describe, expect, it } from "vitest";
import { closing, dayKey, level, shippedBy, shippedWork, weeksEnding, sessionsByDay } from "./shippingStatsLogic";

const task = (id: string, close_reason: string | null, closed_at: string | null = "2026-12-14T10:00:00", extra = {}) =>
  ({ id, status: "closed", issue_type: "task", closed_at, close_reason, ...extra });

describe("shippedWork", () => {
  it("counts a closed task whose closing cites a merge, release or live deploy", () => {
    for (const reason of [
      "Merged in #379 (c38c9287)",
      "Closed on merge: yoke-is/yoke#378 merged as 2ff32da13e",
      "Live on yoke.is via yoke-site#132 (1b417d75)",
      "v0.1.21 published, live checks passed",
      "CSS refresh landed and current main deployed",
      "Shipped in #450 (7460044b); #428 superseded",
      "PR #1045 merged into main as bd11ee1b on 2026-12-16",
      "own app PR352 merged into main01a0ffba64",
      "Merged yoke-site#193 (2c737709); the picture names folded into the existing cards' copy",
    ]) expect(shippedWork(task("a", reason)), reason).toBe(true);
  });

  it("leaves out closings that shipped nothing", () => {
    for (const reason of [
      null,
      "Closed",
      "Lesson recorded in bd memory review-round-trip",
      "duplicate of yoke-ity6n; the fix is #864, now in the merge queue",
      "Duplicate of yoke-7qes; Sparkle PR32 already merged the capacity changes",
      "Superseded by yoke-kvgl.1; request controls in #410",
      "PR #266 open with tests, CI green; not merged per ticket.",
      "Specific clamp concern belongs to unmerged PR #304",
      "Build-process lesson merged into existing split-work-around-owned-files memory",
      "Ticket 6a28f748: its triage lesson merged into bd memory roborev-branch-hygiene.",
      "Fix is in #12, not yet merged",
      "PR #40 wasn't merged; the branch was closed",
      "Hasn't been deployed: waiting on credits",
      "Won't do, not deployed",
      "Obsolete: already merged upstream in #12",
      "Code is ready but not released",
      "Merged into the per-agent voice and speed bead (yoke-0stj.27)",
      "Ticket 6a28f748: stacked-child queueing merged into stacked-pr-squash-conflicts. No code change.",
      "Folded into the Speak switch (yoke-0stj.15)",
      "Folded into needs-you yoke-x98o",
      "Ticket 6a28f748: semantic-conflict lesson merged into bd memory rebase-read-merged-neighbour.",
      "Regression already landed per the bead; general rule in bd memory regression-scenario-must-distinguish.",
      "Lesson recorded as bd memory gate-edges; both gated beads already released",
    ]) expect(shippedWork(task("a", reason)), String(reason)).toBe(false);
  });

  it("needs the task closed, dated and not an epic", () => {
    expect(shippedWork(task("a", "Merged in #1", "2026-12-14T10:00:00", { status: "open" }))).toBe(false);
    expect(shippedWork(task("a", "Merged in #1", null))).toBe(false);
    expect(shippedWork(task("a", "Merged in #1", "2026-12-14T10:00:00", { issue_type: "epic" }))).toBe(false);
  });
});

describe("closing", () => {
  it("calls a closing quiet only when it names no merge and doesn't say the task was given up", () => {
    for (const reason of ["Closed", "", null, "Done", "Lesson recorded", "Babysat the PR through review"]) expect(closing(task("a", reason)), String(reason)).toBe("quiet");
    for (const reason of [
      "Closed as duplicate of x", "Closed: won't do", "Cancelled", "Rejected by the owner", "Abandoned", "Invalid",
      "Cannot reproduce", "Already done in x", "No longer needed", "superseded by x",
      "Merged into memory foo", "Not merged: the PR was closed", "Won’t do", "Can’t reproduce",
      "Wasn’t deployed", "Hasn’t been merged yet",
      // Matching anywhere trades these for the given-up ones: they leave a day unmarked, never a false mark.
      "Removed duplicate rows",
    ]) expect(closing(task("a", reason)), reason).toBeNull();
    expect(closing(task("a", "Merged in #1"))).toBe("shipped");
  });

  it("needs the task closed, dated and not an epic", () => {
    expect(closing({ ...task("a", "Closed"), status: "open" })).toBeNull();
    expect(closing(task("a", "Closed", null))).toBeNull();
    expect(closing({ ...task("a", "Closed"), issue_type: "epic" })).toBeNull();
  });
});

describe("weeksEnding", () => {
  it("lays out whole Sunday-to-Saturday weeks ending with the week of today", () => {
    const weeks = weeksEnding(new Date(2026, 11, 16), 3); // a Wednesday
    expect(weeks).toHaveLength(3);
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    expect(weeks[0][0]).toBe("2026-11-29");
    expect(weeks[2][3]).toBe("2026-12-16");
    expect(weeks[2][6]).toBe("2026-12-19");
  });
});

describe("shippedBy", () => {
  const now = new Date(2026, 11, 16, 12);
  const days = weeksEnding(now, 53).flat();

  it("counts each person's shipped tasks by the local day they closed, busiest person first", () => {
    const beads = [
      task("a", "Merged in #1", "2026-12-14T10:00:00"),
      task("b", "Merged in #2", "2026-12-14T11:00:00"),
      task("c", "Merged in #3", "2026-12-15T09:00:00"),
      task("d", "Merged in #4", "2026-12-15T09:00:00"),
      task("e", "Lesson recorded", "2026-12-15T09:00:00"),
    ];
    const who: Record<string, string> = { a: "Ana", b: "Ana", c: "Ana", d: "Sam", e: "Sam" };
    const people = shippedBy(beads, (b) => who[b.id], days, ["Ana", "Sam", "Lee"]);
    expect(people.map((p) => [p.name, p.total])).toEqual([["Ana", 3], ["Sam", 1], ["Lee", 0]]);
    expect(people[0].days.get(dayKey(new Date("2026-12-14T10:00:00")))).toBe(2);
    expect(people[0].busiest).toBe(2);
  });

  it("keeps tasks closed without naming a merge apart from shipped ones, by day, and leaves dropped ones out", () => {
    const beads = [
      task("a", "Merged in #1", "2026-12-09T10:00:00"),
      task("b", "Closed", "2026-12-09T11:00:00"),
      task("c", "Closed", "2026-12-11T11:00:00"),
      task("d", "", "2026-12-11T12:00:00"),
      task("e", "duplicate of x", "2026-12-11T12:00:00"),
      task("f", "Not merged yet: the PR was closed", "2026-12-11T12:00:00"),
      { ...task("g", "Closed", "2026-12-11T12:00:00"), issue_type: "epic" },
    ];
    const [ana] = shippedBy(beads, () => "Ana", days, ["Ana"]);
    expect(ana.total).toBe(1);
    expect(ana.closedTotal).toBe(3);
    expect(ana.closed.get("2026-12-09")).toBe(1);
    expect(ana.closed.get("2026-12-11")).toBe(2);
    expect(ana.busiest).toBe(1);
  });

  it("keeps work closed before the first day shown out of the counts", () => {
    const beads = [task("a", "Merged in #1", "2024-01-02T10:00:00")];
    expect(shippedBy(beads, () => "Ana", days, ["Ana"])[0].total).toBe(0);
  });
});

describe("level", () => {
  it("shades none, then four steps up to the person's busiest day", () => {
    expect(level(0, 8)).toBe(0);
    expect(level(1, 8)).toBe(1);
    expect(level(3, 8)).toBe(2);
    expect(level(5, 8)).toBe(3);
    expect(level(8, 8)).toBe(4);
    expect(level(1, 1)).toBe(4);
  });
});

describe("sessionsByDay", () => {
  it("counts each session on the local day it started, within the days shown", () => {
    const at = (y: number, m: number, d: number, h: number) => new Date(y, m, d, h).toISOString();
    const got = sessionsByDay([
      [at(2026, 11, 14, 9), 4],
      [at(2026, 11, 14, 23), 1],
      [at(2026, 11, 15, 0), 2],
      [at(2025, 0, 1, 9), 3],
      ["not a time", 1],
    ], ["2026-12-14", "2026-12-15"]);
    expect([...got.days]).toEqual([["2026-12-14", 2], ["2026-12-15", 1]]);
    expect(got.total).toBe(3);
  });
});
