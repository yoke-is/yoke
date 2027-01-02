import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { NEEDS_YOU_COLOR, STATUS_COLOR, beadMark, laneSummary, epicColumn, statusColumn, blockedWhy, summarizeEpic, beadIdsIn, pillDot, pillWords, buildBoard, plainLabels, citedMessages, columnOf, startRefusal, sameBeads, epicLine, epicRankOrder, isNoBeads, lightCounts, moveTo, priorityCode, priorityLabel, rankWrites, readBeadsAnswer, sizeOf, undoRankWrites, unblockPlan, epicDrop, epicStopQuestion, epicStartTicket, epicStopTicket, epicWithdrawTicket, sameTasks, APPROVED, WITHDRAWN, type Bead, type Column } from "./boardLogic";

function bead(id: string, over: Partial<Bead> = {}): Bead {
  return {
    id,
    title: id,
    description: "",
    status: "open",
    issue_type: "task",
    priority: 2,
    assignee: null,
    labels: [],
    parent: null,
    dependencies: [],
    created_at: null,
    updated_at: null,
    closed_at: null,
    ...over,
  };
}

const blocks = (id: string) => ({ depends_on_id: id, type: "blocks" });

describe("columnOf", () => {
  const blocker = bead("y-1");
  const closedBlocker = bead("y-2", { status: "closed" });
  const byId = new Map([blocker, closedBlocker].map((b) => [b.id, b]));

  it("puts each status in its column, least done to most done", () => {
    expect(columnOf(bead("a"), byId)).toBe("backlog");
    expect(columnOf(bead("a", { status: "in_progress", assignee: "eng1" }), byId)).toBe("in_progress");
    expect(columnOf(bead("a", { status: "closed" }), byId)).toBe("done");
    expect(columnOf(bead("a", { status: "deferred" }), byId)).toBe("backlog");
  });

  it("never shows In progress with nobody Responsible: such a task waits in Backlog", () => {
    expect(columnOf(bead("a", { status: "in_progress" }), byId)).toBe("backlog");
    expect(columnOf(bead("a", { status: "in_progress", assignee: "  " }), byId)).toBe("backlog");
    expect(startRefusal(bead("a"))).toContain("Nobody is Responsible");
    expect(startRefusal(bead("a", { assignee: "eng1" }))).toBeNull();
    // An epic's own status comes from its tasks.
    expect(startRefusal(bead("e", { issue_type: "epic" }))).toBeNull();
  });

  it("is blocked by an open blocker, a blocked/stalled label or blocked status", () => {
    expect(columnOf(bead("a", { dependencies: [blocks("y-1")] }), byId)).toBe("blocked");
    expect(columnOf(bead("a", { status: "in_progress", assignee: "eng1", dependencies: [blocks("y-1")] }), byId)).toBe("blocked");
    expect(columnOf(bead("a", { labels: ["stalled"] }), byId)).toBe("blocked");
    expect(columnOf(bead("a", { labels: ["blocked"] }), byId)).toBe("blocked");
    expect(columnOf(bead("a", { status: "blocked" }), byId)).toBe("blocked");
  });

  it("ignores closed blockers, unknown blockers and non-blocking deps", () => {
    expect(columnOf(bead("a", { dependencies: [blocks("y-2")] }), byId)).toBe("backlog");
    expect(columnOf(bead("a", { dependencies: [blocks("gone-9")] }), byId)).toBe("backlog");
    expect(columnOf(bead("a", { dependencies: [{ depends_on_id: "y-1", type: "parent-child" }] }), byId)).toBe("backlog");
  });

  it("puts closed work in Done even if it was labelled blocked", () => {
    expect(columnOf(bead("a", { status: "closed", labels: ["blocked"] }), byId)).toBe("done");
  });
});

describe("buildBoard", () => {
  const beads = [
    bead("e-1", { issue_type: "epic", title: "Voice" }),
    bead("e-1.1", { parent: "e-1", status: "closed" }),
    bead("e-1.2", { parent: "e-1", status: "in_progress", assignee: "eng1" }),
    bead("e-1.3", { parent: "e-1", labels: ["stalled"] }),
    bead("e-1.4", { parent: "e-1" }),
    bead("e-2", { issue_type: "epic", status: "closed" }),
    bead("t-9"),
  ];

  it("shows open epics with n of m, and each epic in the column its tasks put it in", () => {
    const m = buildBoard(beads);
    expect(m.epics.map((e) => e.epic.id)).toEqual(["e-1"]);
    const e = m.epics[0];
    expect([e.done, e.total, e.blocked, e.working]).toEqual([1, 4, 1, 1]);
    expect(e.line).toBe("1 of 4 done, 1 blocked");
    expect(m.columns.backlog.map((b) => b.id).sort()).toEqual(["e-1.4", "t-9"]);
    // A stalled task holds its epic in Blocked, above the tasks there.
    expect(m.columns.blocked.map((b) => b.id)).toEqual(["e-1", "e-1.3"]);
    expect(m.columns.in_progress.map((b) => b.id)).toEqual(["e-1.2"]);
    // A closed epic has no place in the lanes, as on the left.
    expect(m.columns.done.map((b) => b.id)).toEqual(["e-1.1"]);
  });

  it("lists open epics at the top of a lane in rank order, and keeps closed ones out of Done", () => {
    const m = buildBoard(
      [
        bead("t-1", { priority: 0 }),
        bead("e-b", { issue_type: "epic", rank: 2 }),
        bead("e-a", { issue_type: "epic", rank: 1 }),
        // Ranked last, but it holds an open P0, so it leads its lane.
        bead("e-p0", { issue_type: "epic", rank: 3 }),
        bead("e-p0.1", { parent: "e-p0", priority: 0, labels: ["blocked"] }),
        bead("e-blocked", { issue_type: "epic", rank: 4 }),
        bead("e-blocked.1", { parent: "e-blocked", labels: ["blocked"] }),
        bead("e-finished", { issue_type: "epic" }),
        bead("e-finished.1", { parent: "e-finished", status: "closed", closed_at: "2026-12-01T00:00:00Z" }),
        bead("e-old", { issue_type: "epic", status: "closed", closed_at: "2026-12-11T00:00:00Z" }),
        bead("t-new", { status: "closed", closed_at: "2026-12-10T00:00:00Z" }),
      ],
    );
    expect(m.columns.backlog.map((b) => b.id)).toEqual(["e-a", "e-b", "t-1"]);
    expect(m.columns.blocked.map((b) => b.id)).toEqual(["e-p0", "e-blocked", "e-p0.1", "e-blocked.1"]);
    expect(m.columns.done.map((b) => b.id)).toEqual(["e-finished", "t-new", "e-finished.1"]);
    // A closed epic is in no lane and has no rank.
    expect(m.epics.map((e) => e.epic.id)).toEqual(["e-p0", "e-a", "e-b", "e-blocked", "e-finished"]);
  });

  it("draws an epic's strip as a mini board: a bar per task, naming it, grouped by column in board order", () => {
    const strip = (kids: Partial<Bead>[]) =>
      buildBoard([bead("e", { issue_type: "epic" }), ...kids.map((k, i) => bead(`e.${i}`, { parent: "e", ...k }))]).epics[0].strip;
    const ids = (kids: Partial<Bead>[]) => strip(kids).map((g) => [g.column, g.tasks.map((t) => t.id)]);
    expect(ids([{ status: "closed" }, {}, { status: "in_progress", assignee: "eng1" }, { labels: ["blocked"] }, { status: "closed" }])).toEqual([
      ["backlog", ["e.1"]],
      ["blocked", ["e.3"]],
      ["in_progress", ["e.2"]],
      ["done", ["e.0", "e.4"]],
    ]);
    // A column with no tasks keeps its place, so the board renders a placeholder there.
    expect(strip([{ status: "closed" }]).map((g) => g.tasks.length)).toEqual([0, 0, 0, 1]);
    // Each bar knows its task, so clicking it can open that task.
    expect(strip([{ title: "Wire it" }])[0].tasks).toEqual([{ id: "e.0", title: "Wire it" }]);
  });

  it("colours each status: backlog gray, blocked amber, in progress green, done black; red is for needs you", () => {
    expect(NEEDS_YOU_COLOR).toBe("var(--bad, #a61b1b)");
    expect(STATUS_COLOR).toEqual({
      backlog: "var(--idle, #807e77)",
      blocked: "var(--warn-mark, #b05e00)",
      in_progress: "var(--ok, #2a8f52)",
      done: "var(--ink, #15140f)",
    });
  });

  it("orders by priority, then oldest first", () => {
    const m = buildBoard(
      [
        bead("a", { priority: 3, created_at: "2026-12-11T10:00:00Z", updated_at: "2026-12-01T00:00:00Z" }),
        bead("b", { priority: 1, created_at: "2026-12-11T11:00:00Z" }),
        bead("c", { priority: 3, created_at: "2026-12-11T09:00:00Z", updated_at: "2026-12-12T00:00:00Z" }),
        bead("d", { priority: 3, created_at: null }),
        bead("e", { priority: null, created_at: "2026-12-01T00:00:00Z" }),
      ],
    );
    expect(m.columns.backlog.map((b) => b.id)).toEqual(["b", "c", "a", "d", "e"]);
  });
});

describe("epic rank", () => {
  const epic = (id: string, over: Partial<Bead> = {}) => bead(id, { issue_type: "epic", ...over });

  it("orders epics by rank, then unranked ones by priority and age", () => {
    const beads = [
      epic("u-old", { priority: 2, created_at: "2026-01-01" }),
      epic("r-2", { rank: 2, priority: 3 }),
      epic("u-p0", { priority: 0, created_at: "2026-06-01" }),
      epic("r-1", { rank: 1, priority: 4 }),
      epic("r-5", { rank: 5 }),
    ];
    expect(buildBoard(beads).epics.map((e) => e.epic.id)).toEqual(["r-1", "r-2", "r-5", "u-p0", "u-old"]);
  });

  it("shows an epic holding an open P0 first, marked, without changing its place in the rank", () => {
    const beads = [
      epic("r-1", { rank: 1 }),
      epic("r-2", { rank: 2 }),
      epic("r-3", { rank: 3 }),
      bead("t-urgent", { parent: "r-3", priority: 0 }),
      bead("t-done-p0", { parent: "r-2", priority: 0, status: "closed" }),
    ];
    const m = buildBoard(beads);
    expect(m.epics.map((e) => `${e.epic.id}${e.p0 ? " P0" : ""}`)).toEqual(["r-3 P0", "r-1", "r-2"]);
    expect(epicRankOrder(beads)).toEqual(["r-1", "r-2", "r-3"]);
  });

  it("orders epics as the Concierge's work order does (preamble.rs fixture)", () => {
    const beads = [
      epic("e-a", { priority: 2, rank: 2 }),
      epic("e-b", { priority: 3, rank: 1 }),
      epic("e-p3", { priority: 3, created_at: "2026-01-01T00:00:00Z" }),
      epic("e-p1", { priority: 1, created_at: "2026-06-01T00:00:00Z" }),
    ];
    expect(epicRankOrder(beads)).toEqual(["e-b", "e-a", "e-p1", "e-p3"]);
  });

  it("moves one id to a new place, the others keeping their order", () => {
    expect(moveTo(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveTo(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveTo(["a", "b", "c"], "b", 9)).toEqual(["a", "c", "b"]);
    expect(moveTo(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveTo(["a", "b"], "z", 0)).toEqual(["a", "b"]);
  });

  it("writes 1..N down the new order, only where the stored rank differs", () => {
    const now = new Map<string, number | null>([["a", 1], ["b", 3], ["c", null], ["d", 4]]);
    expect(rankWrites(["b", "a", "c", "d"], now)).toEqual([
      { id: "b", rank: 1 },
      { id: "a", rank: 2 },
      { id: "c", rank: 3 },
    ]);
    expect(rankWrites(["a", "b"], new Map([["a", 1], ["b", 2]]))).toEqual([]);
  });

  it("undoes by writing back each changed epic's old rank, or clearing it", () => {
    const before = new Map<string, number | null>([["a", 1], ["b", 3], ["c", null]]);
    expect(undoRankWrites([{ id: "b", rank: 1 }, { id: "c", rank: 3 }], before)).toEqual([
      { id: "b", rank: 3 },
      { id: "c", rank: null },
    ]);
  });
});

describe("priority and size", () => {
  it("names each priority", () => {
    expect([0, 1, 2, 3, 4].map(priorityLabel)).toEqual(["P0 Urgent", "P1 High", "P2 Medium", "P3 Low", "P4 Someday"]);
    expect([null, 5, -1].map(priorityLabel)).toEqual([null, null, null]);
    expect([0, 1, 2, 3, 4].map(priorityCode)).toEqual(["P0", "P1", "P2", "P3", "P4"]);
    expect([null, 5, -1].map(priorityCode)).toEqual([null, null, null]);
  });

  it("reads the size from a size: label as its short code, and nothing without one", () => {
    expect(sizeOf(bead("a", { labels: ["ui", "size:M"] }))).toEqual({ code: "M", meaning: "up to a week" });
    expect(sizeOf(bead("a", { labels: ["size:xl"] }))?.code).toBe("XL");
    expect(sizeOf(bead("a", { labels: ["size:huge", "sized"] }))).toBeNull();
    expect(sizeOf(bead("a"))).toBeNull();
  });
});

describe("a task waiting on its person", () => {
  it("says it needs you rather than blocked, naming any task it also waits on", () => {
    const blocker = bead("y-1");
    const byId = new Map([[blocker.id, blocker]]);
    expect(blockedWhy(bead("y-2", { labels: ["needs-you"] }), byId)).toBe("Needs you");
    expect(blockedWhy(bead("y-3", { labels: ["blocked", "needs-you"] }), byId)).toBe("Needs you");
    expect(blockedWhy(bead("y-4", { labels: ["needs-you"], dependencies: [blocks("y-1")] }), byId)).toBe("Needs you; waiting on y-1");
    expect(blockedWhy(bead("y-5", { labels: ["blocked"] }), byId)).toBe("Marked blocked");
  });

  it("is counted on its epic's line as needing you, not as blocked", () => {
    const epic = bead("e", { issue_type: "epic" });
    const kids = [bead("e.1", { parent: "e", labels: ["needs-you"] }), bead("e.2", { parent: "e", labels: ["blocked"] }), bead("e.3", { parent: "e", status: "closed" })];
    const all = [epic, ...kids];
    const s = summarizeEpic(epic, all, new Map(all.map((b) => [b.id, b])));
    expect([s.blocked, s.needsYou]).toEqual([1, 1]);
    expect(s.line).toBe("1 of 3 done, 1 blocked, 1 needs you");
    // Its person must act: that outranks a wait.
    expect(beadMark(epic, all, new Map(all.map((b) => [b.id, b]))).words).toBe("Epic, needs you");
    expect(s.strip.find((g) => g.column === "blocked")!.tasks).toEqual([{ id: "e.1", title: "e.1", needsYou: true }, { id: "e.2", title: "e.2" }]);
  });
});

describe("epicLine", () => {
  it("reads naturally", () => {
    expect(epicLine({ total: 0, done: 0, working: 0, blocked: 0 })).toBe("No tasks yet");
    expect(epicLine({ total: 3, done: 0, working: 0, blocked: 0 })).toBe("Not started");
    expect(epicLine({ total: 3, done: 0, working: 0, blocked: 1 })).toBe("Not started, 1 blocked");
    expect(epicLine({ total: 4, done: 1, working: 0, blocked: 0 })).toBe("1 of 4 done");
    expect(epicLine({ total: 4, done: 0, working: 1, blocked: 0 })).toBe("0 of 4 done");
    expect(epicLine({ total: 4, done: 4, working: 0, blocked: 0 })).toBe("All 4 done");
    expect(epicLine({ total: 3, done: 0, working: 0, blocked: 0, needsYou: 2 })).toBe("Not started, 2 need you");
    expect(epicLine({ total: 3, done: 1, working: 0, blocked: 1, needsYou: 1 })).toBe("1 of 3 done, 1 blocked, 1 needs you");
  });
});

describe("citedMessages", () => {
  it("maps each chat message id a bead's description cites to the beads that cite it", () => {
    const a = "01M9MAJBPEPKKS6V7RJBGMYF46";
    const b = "01M9KKYA542DYAGQNWESGE13D7";
    const cited = citedMessages([
      bead("yoke-715", { description: `Marlow (Yoke msg ${a}): show how. Yoke msg ${a} again.` }),
      bead("yoke-tqi", { description: `Source: Marlow's Yoke message ${a} and ${b}.` }),
      bead("yoke-plain", { description: "Chief capture capture-dcesa882qma2bohfsin0, no message" }),
      bead("yoke-none", { description: null as unknown as string }),
    ]);
    expect([...cited]).toEqual([
      [a, ["yoke-715", "yoke-tqi"]],
      [b, ["yoke-tqi"]],
    ]);
  });

  it("keeps the whole id of a message read from the project's server", () => {
    const id = "01M9MAJBPEPKKS6V7RJBGMYF46";
    const cited = citedMessages([bead("yoke-1", { description: `From Andi, msg-s-${id}, then msg-${id} and msg-s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f.` })]);
    expect([...cited]).toEqual([[`s-${id}`, ["yoke-1"]], [id, ["yoke-1"]], ["s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f", ["yoke-1"]]]);
  });
});

describe("helpers", () => {
  it("finds known bead ids in reply text", () => {
    const known = ["yoke-7k2.4", "yoke-7k2.5", "yoke-abc"];
    expect(beadIdsIn("Speech is in progress, yoke-7k2.4, and yoke-7k2.5 is blocked. yoke-7k2.4 again.", known)).toEqual([
      "yoke-7k2.4",
      "yoke-7k2.5",
    ]);
    expect(beadIdsIn("filed yoke-abc.", known)).toEqual(["yoke-abc"]);
    expect(beadIdsIn("nothing like yoke-zzz here", known)).toEqual([]);
  });

  it("recognises bd's missing-database error", () => {
    expect(isNoBeads("command failed: bd list: Error: no beads database found")).toBe(true);
    expect(isNoBeads("can't reach imac")).toBe(false);
  });
});

describe("lightCounts", () => {
  it("counts blocked and in-progress tasks as the board shows them, and open beads that need the person", () => {
    const beads = [
      bead("a", { status: "in_progress", assignee: "eng1" }),
      bead("b", { status: "in_progress", assignee: "eng1", dependencies: [blocks("c")] }),
      bead("c"),
      bead("e", { issue_type: "epic", status: "in_progress", assignee: "eng1", labels: ["needs-you"] }),
      bead("f", { labels: ["needs-you"] }),
      bead("g", { status: "closed", labels: ["needs-you"] }),
    ];
    // b waits on c, so it is blocked, not in progress; the epic isn't a task; g is closed.
    expect(lightCounts(beads)).toEqual({ blocked: 2, inProgress: 1, needsYou: 2 });
    expect(lightCounts([])).toEqual({ blocked: 0, inProgress: 0, needsYou: 0 });
  });
});

describe("a bead pill's dot", () => {
  it("takes the four status colours: red blocked, amber needs you, green in progress, gray not started", () => {
    expect(pillDot("blocked")).toBe(STATUS_COLOR.blocked);
    expect(pillDot("in_progress")).toBe(STATUS_COLOR.in_progress);
    expect(pillDot("backlog")).toBe(STATUS_COLOR.backlog);
    // A task waiting on its person sits in Blocked, amber like the project light; a done bead needs no one.
    expect(pillDot("blocked", true)).toBe(NEEDS_YOU_COLOR);
    expect(pillDot("done", true)).toBe(STATUS_COLOR.done);
  });

  it("says so in words", () => {
    expect(pillWords("blocked", true)).toBe("Blocked, needs you");
    expect(pillWords("blocked")).toBe("Blocked");
    expect(pillWords("done", true)).toBe("Done");
    expect(pillWords("backlog")).toBe("Backlog");
  });
});

describe("a bead's mark", () => {
  const mark = (b: Bead, kids: Bead[] = []) => {
    const all = [b, ...kids];
    const m = beadMark(b, all, new Map(all.map((x) => [x.id, x])));
    return [m.epic, m.color, m.words];
  };
  const epic = bead("e", { issue_type: "epic" });
  const kid = (id: string, over: Partial<Bead> = {}) => bead(id, { parent: "e", ...over });

  it("is a task's dot in its own status colour", () => {
    expect(mark(bead("t", { status: "in_progress", assignee: "eng1" }))).toEqual([false, STATUS_COLOR.in_progress, "In progress"]);
    expect(mark(bead("t", { labels: ["needs-you"] }))).toEqual([false, NEEDS_YOU_COLOR, "Blocked, needs you"]);
  });

  it("is an epic's icon coloured by it and its tasks: needs you red > blocked amber > green > gray, done apart", () => {
    expect(mark(epic)).toEqual([true, STATUS_COLOR.backlog, "Epic, not started"]);
    expect(mark(epic, [kid("a")])).toEqual([true, STATUS_COLOR.backlog, "Epic, not started"]);
    expect(mark(epic, [kid("a", { status: "in_progress", assignee: "eng1" }), kid("b")])).toEqual([true, STATUS_COLOR.in_progress, "Epic, on track"]);
    expect(mark(epic, [kid("a", { status: "closed" }), kid("b")])).toEqual([true, STATUS_COLOR.in_progress, "Epic, on track"]);
    // Its tasks say how it's going: marked In progress with none started, it hasn't started.
    expect(mark({ ...epic, status: "in_progress", assignee: "eng1" })).toEqual([true, STATUS_COLOR.backlog, "Epic, not started"]);
    expect(mark(epic, [kid("a", { status: "in_progress", assignee: "eng1" }), kid("b", { labels: ["needs-you"] })])).toEqual([true, NEEDS_YOU_COLOR, "Epic, needs you"]);
    expect(mark({ ...epic, labels: ["needs-you"] })).toEqual([true, NEEDS_YOU_COLOR, "Epic, needs you"]);
    // A closed task's label waits on no one.
    expect(mark(epic, [kid("a", { status: "closed", labels: ["needs-you"] }), kid("b")])).toEqual([true, STATUS_COLOR.in_progress, "Epic, on track"]);
    expect(mark(epic, [kid("a", { status: "blocked" }), kid("b", { labels: ["needs-you"] })])).toEqual([true, NEEDS_YOU_COLOR, "Epic, needs you"]);
    expect(mark({ ...epic, status: "blocked" })).toEqual([true, STATUS_COLOR.blocked, "Epic, blocked"]);
    expect(mark({ ...epic, labels: ["needs-you"] }, [kid("a", { status: "blocked" })])).toEqual([true, NEEDS_YOU_COLOR, "Epic, needs you"]);
    // Every task done: done, even if the epic itself still reads blocked.
    expect(mark({ ...epic, status: "blocked" }, [kid("a", { status: "closed" })])).toEqual([true, STATUS_COLOR.done, "Epic, done"]);
    expect(mark(epic, [kid("a", { status: "closed" })])).toEqual([true, STATUS_COLOR.done, "Epic, done"]);
    expect(mark({ ...epic, labels: ["needs-you"] }, [kid("a", { status: "closed" })])).toEqual([true, NEEDS_YOU_COLOR, "Epic, needs you"]);
    expect(mark({ ...epic, status: "closed" }, [kid("a", { status: "blocked" })])).toEqual([true, STATUS_COLOR.done, "Epic, done"]);
  });
});

describe("an epic's status", () => {
  const epic = bead("e", { issue_type: "epic" });
  const kid = (id: string, over: Partial<Bead> = {}) => bead(id, { parent: "e", ...over });
  const status = (e: Bead, kids: Bead[] = []) => {
    const all = [e, ...kids];
    return epicColumn(e, all, new Map(all.map((x) => [x.id, x])));
  };

  it("is In progress while any task is, though the epic itself was never started", () => {
    const working = ["a", "b", "c", "d"].map((id) => kid(id, { status: "in_progress", assignee: "eng1" }));
    expect(status(epic, working)).toBe("in_progress");
    expect(status(epic, [kid("a", { status: "in_progress", assignee: "eng1" }), kid("b")])).toBe("in_progress");
    expect(status(epic, [kid("a", { status: "closed" }), kid("b")])).toBe("in_progress");
  });

  it("is Blocked when any task is, whatever the others are doing: Blocked wins", () => {
    expect(status(epic, [kid("a", { status: "in_progress", assignee: "eng1" }), kid("b", { status: "blocked" })])).toBe("blocked");
    expect(status(epic, [kid("a", { status: "in_progress", assignee: "eng1" }), kid("b", { labels: ["needs-you"] })])).toBe("blocked");
    expect(status(epic, [kid("a", { status: "closed" }), kid("b", { dependencies: [{ depends_on_id: "x", type: "blocks" }] }), bead("x")])).toBe("blocked");
    expect(status({ ...epic, status: "blocked" }, [kid("a", { status: "in_progress", assignee: "eng1" })])).toBe("blocked");
    expect(status({ ...epic, status: "in_progress", assignee: "eng1" }, [kid("a", { labels: ["blocked"] })])).toBe("blocked");
  });

  it("is Done only when it's closed or every task is done", () => {
    expect(status(epic, [kid("a", { status: "closed" }), kid("b", { status: "closed" })])).toBe("done");
    expect(status(epic, [kid("a", { status: "closed" }), kid("b", { status: "in_progress", assignee: "eng1" })])).toBe("in_progress");
    expect(status({ ...epic, status: "blocked" }, [kid("a", { status: "closed" })])).toBe("done");
    expect(status({ ...epic, status: "closed" }, [kid("a", { status: "blocked" })])).toBe("done");
    // Still open and waiting on its person (say, to approve closing it): that isn't hidden.
    expect(status({ ...epic, labels: ["needs-you"] }, [kid("a", { status: "closed" })])).toBe("blocked");
  });

  it("is Backlog when it has no tasks or none has started, even if the epic itself was marked In progress", () => {
    expect(status(epic, [kid("a"), kid("b")])).toBe("backlog");
    expect(status(epic)).toBe("backlog");
    expect(status({ ...epic, status: "in_progress", assignee: "eng1" })).toBe("backlog");
    expect(status({ ...epic, status: "in_progress", assignee: "eng1" }, [kid("a"), kid("b")])).toBe("backlog");
    // Its own hold still shows: an epic waiting on its person is Blocked.
    expect(status({ ...epic, labels: ["needs-you"] })).toBe("blocked");
  });

  it("is In progress, not Backlog, once some tasks are done and the rest not started", () => {
    const nine = Array.from({ length: 9 }, (_, i) => kid(`d${i}`, { status: "closed" }));
    expect(status(epic, [...nine, kid("last")])).toBe("in_progress");
  });

  it("is what statusColumn gives an epic; a task keeps its own column", () => {
    const all = [epic, kid("a", { status: "in_progress", assignee: "eng1" })];
    const byId = new Map(all.map((x) => [x.id, x]));
    expect(statusColumn(epic, all, byId)).toBe("in_progress");
    expect(statusColumn(all[1], all, byId)).toBe("in_progress");
    expect(statusColumn(bead("t"), all, byId)).toBe("backlog");
  });
});

describe("unblockPlan", () => {
  const c = (text: string, author = "ops") => ({ author, text, created_at: "2026-12-13T05:00:00Z" });
  it("speaks for a task held for one reading, and says when its card couldn't be read", () => {
    const t = bead("t", { status: "open", labels: ["one-reading"] });
    const byId = new Map([["t", t]]);
    expect(unblockPlan(t, byId, [c("Unblock: approve the staging deploy.")], true, { card: true })).toMatchObject({
      approve: false, how: "Answer the card in the chat.", proposal: "The Concierge's card in the chat shows both asks and its proposed reading.",
    });
    expect(unblockPlan(t, byId, [])).toMatchObject({
      approve: false, proposal: "The Concierge posts both asks and its proposed reading in the project's chat.", how: "Answer it in the project's chat.",
    });
    expect(unblockPlan(t, byId, [], true, { card: false })).toMatchObject({
      proposal: "The agent's question couldn't be read.", how: "Ask the Concierge to post both asks and its proposed reading again.",
    });
    // Where there are no agents, nobody posts a card or can be asked for one.
    for (const [reading, how] of [[undefined, "Agree on one reading in the project's chat."], [{ card: false }, "Agree on one reading in the project's chat."], [{ card: true }, "Answer the card in the chat."]] as const) {
      const plan = unblockPlan(t, byId, [], true, reading, true)!;
      expect(plan).toMatchObject({ approve: false, how, blocker: "Two people asked for different things here, so it is held until one reading is agreed." });
      expect(JSON.stringify(plan)).not.toMatch(/Concierge|agent/);
    }
  });
  it("has nothing to say about a task that isn't blocked and doesn't need you", () => {
    const t = bead("t", { status: "in_progress", assignee: "eng1" });
    expect(unblockPlan(t, new Map([["t", t]]), [])).toBeNull();
    const closed = bead("c", { status: "closed", labels: ["needs-you"] });
    expect(unblockPlan(closed, new Map([["c", closed]]), [])).toBeNull();
  });
  it("speaks for an open task that only needs you, and offers Approve when asked", () => {
    const t = bead("t", { status: "open", labels: ["needs-you"] });
    expect(unblockPlan(t, new Map([["t", t]]), [c("Unblock: approve the staging deploy.")])).toEqual({
      blocked: true, why: "Blocked", how: "approve the staging deploy.", blockers: [], approve: true,
    });
    expect(unblockPlan(t, new Map([["t", t]]), [])!.how).toBe("No unblock instructions yet. Ask the Concierge in Comments.");
    expect(unblockPlan(t, new Map([["t", t]]), [], true, undefined, true)!.how).toBe("No unblock instructions yet.");
    expect(unblockPlan(t, new Map([["t", t]]), [], false)!.how).toBe("Comments stay on the project owner's Mac. Ask the project owner.");
  });
  it("names open blockers and says to finish them first", () => {
    const a = bead("a", { status: "open" });
    const t = bead("t", { dependencies: [{ depends_on_id: "a", type: "blocks" }] });
    const plan = unblockPlan(t, new Map([["a", a], ["t", t]]), [])!;
    expect(plan).toEqual({ blocked: true, why: "Waiting on a", how: "Finish a, or remove an obsolete dependency.", blockers: ["a"], approve: false });
  });
  it("takes the latest Unblock: comment and whether it asks for approval", () => {
    const t = bead("t", { status: "blocked", labels: ["needs-you"] });
    const plan = unblockPlan(t, new Map([["t", t]]), [
      c("Unblock: old advice"),
      c("Tried it, failed.\nUnblock: approve the staging deploy.\n\nThanks, details below."),
      c("Still waiting."),
    ])!;
    expect(plan).toEqual({ blocked: true, why: "Blocked", how: "approve the staging deploy.\n\nThanks, details below.", blockers: [], approve: true });
  });
  it("gives an approval all its words, past blank lines, before and after it is approved", () => {
    const t = bead("t", { status: "blocked" });
    const how = (text: string, ...later: string[]) => unblockPlan(t, new Map([["t", t]]), [c(text), ...later.map((x) => c(x))])!.how;
    expect(how("Unblock: approve the plan.\r\n\r\nIt deletes the old builds.\r\n\r\nIt can't be undone.\r\n")).toBe("approve the plan.\n\nIt deletes the old builds.\n\nIt can't be undone.");
    expect(how("Unblock: approve the plan.\n\nIt costs $900.", APPROVED)).toBe("approve the plan.\n\nIt costs $900.");
    expect(how("Unblock:\nThe blocker: No address.\nProposed fix: Buy one.\nWhat you can do: Approve it.\n\nIt costs $900.")).toBe("Approve it.\n\nIt costs $900.");
    expect(how("Unblock: approve the look.\n\n![The page](data:image/png;base64,iVBORw0KGgo=)\nIt ships today.")).toBe("approve the look.\n\n![The page]\nIt ships today.");
  });
  it("offers Approve only for instructions that start with approve, until someone approves", () => {
    const t = bead("t", { status: "blocked" });
    const byId = new Map([["t", t]]);
    for (const text of ["Unblock: wait for Pat's PR to be approved", "Unblock: don't approve until CI is green"]) {
      expect(unblockPlan(t, byId, [c(text)])!.approve).toBe(false);
    }
    expect(unblockPlan(t, byId, [c("Unblock: approve the deploy"), c(APPROVED, "Marlow")])!.approve).toBe(false);
    // An approval taken back waits for an answer again; one given after that counts.
    expect(unblockPlan(t, byId, [c("Unblock: approve the deploy"), c(APPROVED), c(WITHDRAWN)])).toMatchObject({ approve: true });
    expect(unblockPlan(t, byId, [c("Unblock: approve the deploy"), c(APPROVED), c(WITHDRAWN), c(APPROVED)])).toMatchObject({ approve: false, approved: true });
    expect(unblockPlan(t, byId, [c("Unblock: Approve? No, wait for CI")])!.approve).toBe(false);
    // Someone else's approval isn't the person's.
    expect(unblockPlan(t, byId, [c("Unblock: approve the deploy"), c("Approved by legal last week, but this still needs you.")])!.approve).toBe(true);
  });
  it("reads the three Needs-you fields and checks approval only in the requested action", () => {
    const t = bead("t", { labels: ["needs-you"] });
    const byId = new Map([["t", t]]);
    const text = "Unblock:\nThe blocker: The certificate expired.\nProposed fix: Approve a new certificate.\nWhat you can do: Send the new certificate.";
    expect(unblockPlan(t, byId, [c(text)])).toMatchObject({
      blocker: "The certificate expired.", proposal: "Approve a new certificate.", how: "Send the new certificate.", approve: false,
    });
    const approval = c(text.replace("Send the new certificate.", "Approve the certificate change."));
    expect(unblockPlan(t, byId, [approval])?.approve).toBe(true);
    expect(unblockPlan(t, byId, [approval, c(APPROVED)])).toMatchObject({ how: "Approve the certificate change.", approve: false });
  });
  it("offers the move to the live server as a button when that is what the person can do", () => {
    const t = bead("t", { labels: ["needs-you"] });
    const byId = new Map([["t", t]]);
    const note = "Unblock:\nThe blocker: The project you share is still saved on the old staging server.\nProposed fix: Move the project to the live server.\nWhat you can do: in Yoke, open the project's menu and choose Move to the\nlive server, then share the project again.";
    expect(unblockPlan(t, byId, [c(note)])?.appAction).toBe("move-live");
    expect(unblockPlan(t, byId, [c("Unblock: move it to the live server.")])?.appAction).toBe("move-live");
    // The button's words since it said what moves, and an agent's own for the same ask.
    for (const text of ["Unblock: open Share and choose Move sharing to the live server.", "Unblock: move sharing to Yoke's live server.", "Unblock: Move the project’s sharing to Yoke’s live server.", "Unblock: move its sharing to the live server."]) {
      expect(unblockPlan(t, byId, [c(text)])?.appAction).toBe("move-live");
    }
    expect(unblockPlan(t, byId, [c("Unblock: don't move sharing to Yoke's live server yet.")])?.appAction).toBeUndefined();
    // An ask held off or turned around gets no button: the move can't be undone.
    for (const text of ["Unblock: don't move it to the live server until Alex confirms.", "Unblock: Move the project to the live server only after Alex confirms, not before.", "Unblock: Don’t move it to the live server yet."]) {
      expect(unblockPlan(t, byId, [c(text)])?.appAction).toBeUndefined();
    }
    // Only the action counts: a blocker or fix that mentions the move doesn't make it the ask.
    expect(unblockPlan(t, byId, [c(note.replace(/What you can do:[\s\S]*/, "What you can do: Send Alex a new invite."))])?.appAction).toBeUndefined();
    expect(unblockPlan(t, byId, [c("Unblock: approve the staging deploy.")])?.appAction).toBeUndefined();
  });
  it("reads a structured note on a blocked task without the Needs-you label too, instead of showing its labels raw", () => {
    const t = bead("t", { status: "blocked" });
    const note = "The blocker: Staging is out of date.\nProposed fix: Deploy the new build.\nWhat you can do: Approve the deploy.";
    expect(unblockPlan(t, new Map([[t.id, t]]), [c(`Unblock:\n${note}`)])).toMatchObject({
      blocker: "Staging is out of date.", proposal: "Deploy the new build.", how: "Approve the deploy.", approve: true,
    });
  });
  it("reads instructions on the next line, across lines up to a blank one, and with Windows line ends", () => {
    const t = bead("t", { status: "blocked" });
    const byId = new Map([["t", t]]);
    expect(unblockPlan(t, byId, [c("Unblock:\nask Pat for the key")])!.how).toBe("ask Pat for the key");
    expect(unblockPlan(t, byId, [c("Unblock: ask Pat for the key\nthen rerun the deploy\n\nunrelated")])!.how).toBe("ask Pat for the key\nthen rerun the deploy");
    expect(unblockPlan(t, byId, [c("Unblock: ask Pat\r\nthen deploy\r\n\r\nunrelated")])!.how).toBe("ask Pat\nthen deploy");
  });
  it("tells a guest, who sees no comments, to ask the host", () => {
    const t = bead("t", { status: "blocked" });
    expect(unblockPlan(t, new Map([["t", t]]), [], false)!.how).toBe("Comments stay on the project owner's Mac. Ask the project owner.");
    const a = bead("a");
    const waiting = bead("w", { dependencies: [blocks("a")] });
    expect(unblockPlan(waiting, new Map([["a", a], ["w", waiting]]), [], false)!.how).toBe("Finish a, or remove an obsolete dependency.");
  });
  it("says when no one has explained it yet, and reads a lower-case unblock: too", () => {
    const t = bead("t", { labels: ["stalled"] });
    expect(unblockPlan(t, new Map([["t", t]]), [])!.how).toBe("No unblock instructions yet. Ask the Concierge in Comments.");
    expect(unblockPlan(t, new Map([["t", t]]), [c("unblock: waiting on the vendor's reply")])).toEqual({ blocked: true, why: "Stalled", how: "waiting on the vendor's reply", blockers: [], approve: false });
  });
});

describe("the label filter", () => {
  const beads = [
    bead("e-1", { issue_type: "epic", labels: ["ui"] }),
    bead("e-1.1", { parent: "e-1", labels: ["ui", "size:S"] }),
    bead("e-1.2", { parent: "e-1", labels: ["site"] }),
    bead("t-3", { labels: ["ui"], status: "closed" }),
    bead("t-4"),
  ];
  const ids = (m: ReturnType<typeof buildBoard>) => Object.values(m.columns).flat().map((b) => b.id).sort();

  it("keeps only the tasks and epics with that label in the lanes, done ones too, and every epic on the left", () => {
    const m = buildBoard(beads, "ui");
    expect(ids(m)).toEqual(["e-1", "e-1.1", "t-3"]);
    expect(m.epics.map((e) => e.epic.id)).toEqual(["e-1"]);
  });

  it("keeps an open epic without the label out of the lanes, though its labelled tasks stay", () => {
    const m = buildBoard(beads, "site");
    expect(ids(m)).toEqual(["e-1.2"]);
  });

  it("keeps everything with no label", () => {
    expect(ids(buildBoard(beads))).toEqual(["e-1", "e-1.1", "e-1.2", "t-3", "t-4"]);
  });
});

describe("laneSummary", () => {
  const epic = (id: string) => bead(id, { issue_type: "epic" });
  it("counts tasks, names epics apart with units, and caps tasks only", () => {
    expect(laneSummary([bead("a"), bead("b")])).toEqual({ shown: [bead("a"), bead("b")], hidden: 0, count: "2" });
    expect(laneSummary([epic("e")]).count).toBe("1 epic, 0 tasks");
    expect(laneSummary([epic("e"), epic("f"), bead("a")]).count).toBe("2 epics, 1 task");
    const capped = laneSummary([epic("e"), bead("a"), bead("b"), bead("c")], 2);
    expect(capped.shown.map((b) => b.id)).toEqual(["e", "a", "b"]);
    expect(capped.hidden).toBe(1);
    expect(laneSummary([]).count).toBe("0");
  });
});

describe("plainLabels", () => {
  it("leaves out the size label the Size row shows, and keeps the rest (a second size too) in order", () => {
    expect(plainLabels(bead("a", { labels: ["ui", "size:M", "size:S", "needs-you"] }))).toEqual(["ui", "size:S", "needs-you"]);
    expect(plainLabels(bead("a", { labels: ["size:huge"] }))).toEqual(["size:huge"]);
  });
});

describe("sameBeads", () => {
  const list = (): (Bead & { metadata?: { rank: number } })[] => [
    { ...bead("yoke-1", { labels: ["risk:low"], dependencies: [{ depends_on_id: "yoke-2", type: "blocks" }] }), metadata: { rank: 3 } },
    bead("yoke-2", { assignee: "moss" }),
  ];

  it("matches equal lists, field order and unset fields aside", () => {
    expect(sameBeads(list(), list())).toBe(true);
    const reordered = list().map((b) => Object.fromEntries(Object.entries(b).reverse()) as Bead);
    expect(sameBeads(list(), reordered)).toBe(true);
    expect(sameBeads(list(), list().map((b) => ({ ...b, rank: undefined })))).toBe(true);
    expect(sameBeads(list().map((b) => ({ ...b, rank: undefined })), list())).toBe(true);
  });

  it("sees any change, however deep", () => {
    const changes: ((l: ReturnType<typeof list>) => void)[] = [
      (l) => { l[1].assignee = null; },
      (l) => { l[0].labels.push("needs-you"); },
      (l) => { l[0].dependencies[0].type = "parent-child"; },
      (l) => { l[0].metadata!.rank = 4; },
      (l) => { l[1].rank = 1; },
      (l) => { l.pop(); },
      (l) => { l.reverse(); },
    ];
    for (const change of changes) {
      const after = list();
      change(after);
      expect(sameBeads(list(), after)).toBe(false);
    }
    expect(sameBeads(undefined, list())).toBe(false);
  });

  // A board polls every few seconds with a list of a thousand or more tasks: serializing both
  // lists to compare them made megabytes of garbage a minute.
  it("compares without serializing the lists", () => {
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      sameBeads(list(), list());
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });
});

describe("readBeadsAnswer", () => {
  const list = [{ id: "a", title: "A", status: "open" } as Bead];
  it("reads a list, an unchanged answer and a plain array", () => {
    expect(readBeadsAnswer({ version: "v1", beads: list }, null)).toEqual({ version: "v1", beads: list });
    expect(readBeadsAnswer({ version: "v1" }, "v1")).toEqual({ version: "v1", beads: null });
    expect(readBeadsAnswer({ version: "v1", beads: null }, "v1")).toEqual({ version: "v1", beads: null });
    // A guest's snapshot has no version: the caller keeps asking in full.
    expect(readBeadsAnswer(list, "v1")).toEqual({ version: null, beads: list });
  });
  it("refuses a missing list for a version the caller doesn't hold", () => {
    expect(() => readBeadsAnswer({ version: "v2" }, "v1")).toThrow();
    expect(() => readBeadsAnswer({ version: "v2" }, null)).toThrow();
  });
});

describe("dragging an epic between lanes", () => {
  const epic = bead("e", { issue_type: "epic", title: "Ship it" });
  const kid = (id: string, over: Partial<Bead> = {}) => bead(id, { parent: "e", title: `Task ${id}`, ...over });
  const working = (id: string, who = "eng1") => kid(id, { status: "in_progress", assignee: who });
  const plan = (kids: Bead[], to: Column, e = epic) => {
    const all = [e, ...kids];
    return epicDrop(e, to, all, new Map(all.map((x) => [x.id, x])));
  };

  it("goes from Backlog to In progress: the Concierge is asked to start it, and nothing stops", () => {
    expect(plan([kid("a"), kid("b")], "in_progress")).toEqual({ kind: "start", tasks: 2 });
    expect(plan([], "in_progress")).toEqual({ kind: "start", tasks: 0 });
    // Only tasks waiting in Backlog count: a blocked one isn't picked up.
    expect(plan([kid("a"), kid("b", { labels: ["blocked"] })], "in_progress")).toEqual({ kind: "refuse", why: "its tasks hold it in Blocked" });
    expect(plan([kid("a"), bead("sub", { parent: "e", issue_type: "epic" })], "in_progress")).toEqual({ kind: "start", tasks: 1 });
  });

  it("isn't started twice: once asked, a second drag forward is refused", () => {
    expect(plan([kid("a")], "in_progress", { ...epic, status: "in_progress" })).toEqual({
      kind: "refuse", why: "it's already marked started, and it shows In progress once one of its tasks starts",
    });
  });

  it("takes back a start dragged back to Backlog before any task started; an unstarted one does nothing", () => {
    expect(plan([kid("a")], "backlog", { ...epic, status: "in_progress" })).toEqual({ kind: "withdraw" });
    expect(plan([kid("a")], "backlog")).toEqual({ kind: "none" });
  });

  it("predicts where it lands with its own start taken back too", () => {
    expect(plan([working("a")], "backlog", { ...epic, status: "in_progress" })).toMatchObject({ kind: "stop", after: "backlog" });
  });

  it("tells two lists of the same tasks apart from changed ones", () => {
    expect(sameTasks([working("a"), working("b")], [working("b"), working("a")])).toBe(true);
    expect(sameTasks([working("a")], [working("a"), working("b")])).toBe(false);
    expect(sameTasks([working("a"), working("b")], [working("a"), working("c")])).toBe(false);
  });

  it("goes back from In progress to Backlog, stopping every task under way and only those", () => {
    const p = plan([working("a"), working("b", "eng2"), kid("c"), kid("d", { status: "closed" })], "backlog");
    expect(p.kind).toBe("stop");
    if (p.kind !== "stop") return;
    expect(p.tasks.map((t) => t.id)).toEqual(["a", "b"]);
    // Done tasks keep it In progress after the stop, and the person is told so beforehand.
    expect(p.after).toBe("in_progress");
    expect(plan([working("a"), kid("c")], "backlog")).toMatchObject({ kind: "stop", after: "backlog" });
  });

  it("is refused onto Blocked or Done: its tasks put it there", () => {
    for (const to of ["blocked", "done"] as const) {
      const p = plan([working("a")], to);
      expect(p.kind).toBe("refuse");
      if (p.kind === "refuse") expect(p.why).toBe(`its tasks decide when it's ${to === "done" ? "Done" : "Blocked"}`);
    }
  });

  it("is refused out of Blocked or Done, where its tasks hold it", () => {
    expect(plan([working("a"), kid("b", { status: "blocked" })], "backlog")).toEqual({ kind: "refuse", why: "its tasks hold it in Blocked" });
    expect(plan([kid("a", { status: "closed" })], "in_progress")).toEqual({ kind: "refuse", why: "its tasks hold it in Done" });
  });

  it("does nothing dropped on its own lane", () => {
    expect(plan([working("a")], "in_progress")).toEqual({ kind: "none" });
    expect(plan([kid("a")], "backlog")).toEqual({ kind: "none" });
  });

  it("is refused back to Backlog when nothing is under way: only done tasks keep it In progress", () => {
    expect(plan([kid("a", { status: "closed" }), kid("b")], "backlog")).toEqual({ kind: "refuse", why: "none of its tasks is under way, so there's nothing to stop" });
  });

  it("asks before stopping, naming each task and who has it", () => {
    const a = working("a");
    const b = working("b", "eng2");
    expect(epicStopQuestion(epic, [a, b], "backlog")).toBe(
      "Move epic-e back to Backlog? This stops work on 2 tasks: task-a “Task a” (eng1) and task-b “Task b” (eng2). They go back to Backlog, and the Concierge tells their agents to stop.",
    );
    expect(epicStopQuestion(epic, [a, b], "backlog", true)).toMatch(/They go back to Backlog\.$/);
    expect(epicStopQuestion(epic, [a], "in_progress")).toBe(
      "Move epic-e back to Backlog? This stops work on 1 task: task-a “Task a” (eng1). It goes back to Backlog, and the Concierge tells its agent to stop. The epic stays In progress, since some of its tasks are done.",
    );
  });

  it("tells the Concierge to start or to stop, naming the tasks", () => {
    expect(epicStartTicket(epic, 2)).toBe("Moved e “Ship it” to In progress on the board. Start its work: pick up its tasks in Backlog.");
    expect(epicStartTicket(epic, 0)).toBe("Moved e “Ship it” to In progress on the board. Start its work: none of its tasks waits in Backlog, so plan what comes next.");
    expect(epicWithdrawTicket(epic)).toBe("Moved e “Ship it” back to Backlog on the board before any of its tasks started. Don't start its work.");
    expect(epicStopTicket(epic, [working("a"), working("b", "eng2")])).toBe(
      "Moved e “Ship it” back to Backlog on the board. Stop all work on it: a “Task a” (eng1) and b “Task b” (eng2) are back in Backlog. Tell their agents to stop.",
    );
  });
});

describe("board columns shared with the Mac app's shared-item snapshot", () => {
  it("gives every bead in test-fixtures/board-columns.json its listed status", () => {
    const shared = JSON.parse(readFileSync(new URL("../test-fixtures/board-columns.json", import.meta.url), "utf8")) as {
      beads: (Partial<Bead> & { id: string; status: string })[];
      expected: Record<string, [string, boolean]>;
    };
    const all: Bead[] = shared.beads.map((b) => ({
      title: "", description: "", issue_type: "task", priority: null, assignee: null, labels: [], parent: null,
      dependencies: [], created_at: null, updated_at: null, closed_at: null, ...b,
    }));
    const byId = new Map(all.map((b) => [b.id, b]));
    const got = Object.fromEntries(Object.keys(shared.expected).map((id) => {
      const b = byId.get(id)!;
      return [id, [statusColumn(b, all, byId), beadMark(b, all, byId).color === NEEDS_YOU_COLOR]];
    }));
    expect(got).toEqual(shared.expected);
  });
});

describe("one-reading", () => {
  const all = (...b: Bead[]) => [b, new Map(b.map((x) => [x.id, x]))] as const;
  it("needs a person: red on the Board, in Blocked, and counted", () => {
    const t = bead("t", { status: "in_progress", assignee: "eng1", labels: ["one-reading"] });
    const [list, byId] = all(t);
    expect(columnOf(t, byId)).toBe("blocked");
    expect(beadMark(t, list, byId).color).toBe(NEEDS_YOU_COLOR);
    expect(blockedWhy(t, byId)).toBe("Two people's asks need one reading");
    expect(lightCounts(list).needsYou).toBe(1);
  });
  it("says what else it waits on, and keeps a needs-you task's own note and Approve", () => {
    const a = bead("a", { status: "open" });
    const t = bead("t", { labels: ["one-reading"], dependencies: [{ depends_on_id: "a", type: "blocks" }] });
    expect(blockedWhy(t, new Map([["a", a], ["t", t]]))).toBe("Two people's asks need one reading; waiting on a");
    const both = bead("b", { labels: ["one-reading", "needs-you"] });
    const byId = new Map([["b", both]]);
    expect(blockedWhy(both, byId)).toBe("Needs you");
    expect(unblockPlan(both, byId, [{ author: "ops", text: "Unblock: approve the staging deploy.", created_at: null }])).toMatchObject({ approve: true, how: "approve the staging deploy." });
  });
  it("turns its epic red too, and stops once closed", () => {
    const e = bead("e", { issue_type: "epic" });
    const t = bead("e.1", { parent: "e", labels: ["one-reading"] });
    const [list, byId] = all(e, t);
    expect(beadMark(e, list, byId).color).toBe(NEEDS_YOU_COLOR);
    const done = { ...t, status: "closed" };
    expect(columnOf(done, new Map([["e.1", done]]))).toBe("done");
  });
});
