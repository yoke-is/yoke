import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Bead } from "./boardLogic";
import { answerWords, mayBeListed, MANY_URGENT, rowWhy, standing, urgentTasks, type UrgentAnswer } from "./urgentLogic";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const DAY = 86_400_000;
const bead = (id: string, more: Partial<Bead> = {}): Bead => ({ id, title: id, description: "", status: "open", issue_type: "task", priority: 0, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...more });
const many = (n: number) => Array.from({ length: n }, (_, i) => bead(`t-${i + 1}`));
const answer = (tasks: UrgentAnswer["tasks"], kind: UrgentAnswer["kind"] = "lowered"): UrgentAnswer => ({ id: 1, kind, at: NOW, rows: [{ id: "t-1", assignee: null, quiet_since: 0 }], tasks });

it("offers a list past the same number of Urgent tasks as the core", () => {
  expect(MANY_URGENT).toBe(10);
  expect(readFileSync("src-tauri/src/urgent.rs", "utf8")).toContain("const MANY: usize = 10;");
});

it("counts open Urgent tasks, not epics, closed tasks or ones put off", () => {
  const beads = [bead("a"), bead("b", { status: "blocked" }), bead("c", { status: "closed" }), bead("d", { issue_type: "epic" }), bead("e", { priority: 1 }), bead("f", { defer_until: "2026-12-21T00:00:00Z" })];
  expect(urgentTasks(beads, NOW).map((b) => b.id)).toEqual(["a", "b"]);
});

it("may list only a task that waits on nothing, whoever has it", () => {
  const beads = [
    bead("free"), bead("held", { status: "in_progress", assignee: "wren" }),
    bead("blocked", { status: "blocked" }), bead("asks", { labels: ["needs-you"] }), bead("risky", { labels: ["risk:very-high"] }), bead("held-asks", { status: "in_progress", assignee: "wren", labels: ["needs-you"] }),
    bead("waits", { dependencies: [{ depends_on_id: "free", type: "blocks" }] as Bead["dependencies"] }),
    bead("parent"), bead("child", { parent: "parent", priority: 2 }),
  ];
  expect(mayBeListed(beads, NOW)).toEqual(["free", "held"]);
});

it("drops a listed row once its task changed, and every row at ten Urgent", () => {
  const rows = ["t-1", "t-2", "t-3"].map((id) => ({ id, assignee: null, quiet_since: 0 }));
  const beads = many(12);
  beads[1].assignee = "wren";
  beads[2].labels = ["blocked"];
  expect(standing(rows, beads, NOW).map((r) => r.id)).toEqual(["t-1"]);
  expect(standing(rows, many(11), NOW)).toHaveLength(3);
  expect(standing(rows, many(10), NOW)).toEqual([]);
});

it("says who has a row and how long it has been quiet", () => {
  expect(rowWhy({ id: "a", assignee: null, quiet_since: NOW - 1.5 * DAY }, NOW)).toBe("Nobody has claimed it; no edit or comment for a day");
  expect(rowWhy({ id: "a", assignee: "wren", quiet_since: NOW - 3 * DAY }, NOW)).toBe("Assigned to wren; no edit or comment for 3 days");
  expect(rowWhy({ id: "a", assignee: "drodio", quiet_since: NOW - 3 * DAY }, NOW)).toBe("Assigned to DROdio; no edit or comment for 3 days");
});

it("says what an answer did, and offers Undo only for what it can undo", () => {
  expect(answerWords(answer({ a: "lowered", b: "lowered", c: "left" }))).toEqual({ words: "You lowered 2 tasks from Urgent to High. 1 task was left as it is, having changed since.", unsure: [], undo: true });
  expect(answerWords(answer({ a: "left" }))).toEqual({ words: "1 task was left as it is, having changed since.", unsure: [], undo: false });
  expect(answerWords(answer({ a: "unsure" }))).toEqual({ words: "Yoke couldn't check whether the last change to these went through, and will look again:", unsure: ["a"], undo: true });
  expect(answerWords(answer({ a: "restored", b: "lowered" })).words).toBe("You lowered 1 task from Urgent to High. 1 task is Urgent again; press Undo for the rest.");
  expect(answerWords(answer({ a: "restored", b: "restored", c: "left" }))).toEqual({ words: "2 tasks are Urgent again. 1 task was left as it is, having changed since.", unsure: [], undo: false });
  expect(answerWords(answer({ a: "gone" }))).toEqual({ words: "1 task was deleted from the tracker, not by Yoke.", unsure: [], undo: false });
  expect(answerWords(answer({}, "kept")).words).toBe("You kept 1 task Urgent. This Mac won't list it again for 7 days.");
});
