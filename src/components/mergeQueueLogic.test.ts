import { describe, expect, it } from "vitest";
import { canJump, intro, jumpLine, meta, type Queued, type QueueJump } from "./mergeQueueLogic";

const pull = (number: number, state: Queued["state"] = "checking", author: string | null = "sam"): Queued => ({ number, title: `PR ${number}`, author, place: 1, state });
const queue = [pull(127), pull(131, "waiting", "ada"), pull(129), pull(140, "passed", null)];
const NOW = 1_800_000_000_000;
const jump = (step: QueueJump["step"], more: Partial<QueueJump> = {}): QueueJump => ({ number: 129, by: "Andi", at: NOW - 60_000, step, ...more });
const line = (j: QueueJump, q = queue, left = 0) => jumpLine(j, q, NOW, left);

describe("a row in the merge queue", () => {
  it("says who, how it is doing and what is ahead of it", () => {
    expect(meta(queue, 0)).toEqual(["@sam", "Checks running", "Next to merge"]);
    expect(meta(queue, 1)).toEqual(["@ada", "Not started", "Waiting behind #127"]);
    expect(meta(queue, 2)).toEqual(["@sam", "Checks running", "Waiting behind #127 and #131"]);
    expect(meta(queue, 3)).toEqual(["Unknown author", "Checks passed", "Waiting behind 3 PRs"]);
    expect(meta([pull(1, "merging")], 0)).toEqual(["@sam", "Merging"]);
    // A state from a newer Yoke.
    expect(meta([pull(1, "later" as Queued["state"])], 0)[1]).toBe("In the queue");
  });

  it("spells an author's name as its owner does", () => {
    expect(meta([pull(1, "checking", "drodio")], 0)[0]).toBe("@DROdio");
  });

  it("counts", () => {
    expect(intro(0)).toBe("Nothing is waiting to merge.");
    expect(intro(1)).toBe("1 PR. It merges once its checks pass.");
    expect(intro(3)).toBe("3 PRs. They merge from the top, once their checks pass.");
  });

  it("offers no jump to the first, one merging, or one that can't merge", () => {
    expect([0, 1, 2, 3].map(i => canJump(queue, i))).toEqual([false, true, true, true]);
    expect(canJump([pull(1), pull(2, "merging")], 1)).toBe(false);
    expect(canJump([pull(1), pull(2, "failing")], 1)).toBe(false);
  });
});

describe("what is said of the latest move", () => {
  it("counts down with an Undo, and offers none once it is going", () => {
    expect(line(jump("waiting"), queue, 7_200)).toEqual({ text: "Moves to the front in 8 seconds. Checks already running start again.", undo: true });
    expect(line(jump("waiting"), queue, 900)?.text).toContain("in 1 second.");
    expect(line(jump("waiting"), queue, 0)).toEqual({ text: "Moving to the front…", undo: false });
    expect(line(jump("moving"))).toEqual({ text: "Moving to the front…", undo: false });
  });

  it("says it reached the front only when it did", () => {
    expect(line(jump("front"))?.text).toBe("Moved to the front by Andi, 1 min ago");
    expect(line(jump("accepted"))?.text).toBe("GitHub accepted Andi's move to the front, 1 min ago.");
    expect(line(jump("back"))?.text).toBe("GitHub didn't take Andi's move to the front. It's back in the queue, at the place shown.");
    expect(line(jump("refused", { why: "It has new commits." }))?.text).toBe("#129 wasn't moved. It has new commits.");
  });

  it("spells the name of who moved it as its owner does", () => {
    for (const step of ["front", "accepted", "back"] as const) expect(line(jump(step, { by: "drodio" }))?.text).toMatch(/\bDROdio\b/);
  });

  it("keeps saying a lost one is out until it is back in the queue", () => {
    const without = queue.filter(q => q.number !== 129);
    const late = jump("out", { at: NOW - 3_600_000 });
    expect(line(late, without)?.text).toContain("#129 is out of the merge queue");
    expect(line(late)).toBeNull();
    expect(line(jump("out", { at: NOW - 25 * 3_600_000 }), without)).toBeNull();
  });

  it("says the move wasn't confirmed, and what to do when the pull request isn't in the queue", () => {
    const without = queue.filter(q => q.number !== 129);
    expect(line(jump("unsure"))?.text).toBe("Couldn't confirm the move. Check the queue.");
    expect(line(jump("unsure"), without)?.text).toBe("Couldn't confirm the move, and #129 isn't in the queue now. If it should be, add it again on GitHub.");
    expect(line(jump("unsure", { at: NOW - 23 * 3_600_000 }), without)).not.toBeNull();
  });

  it("drops an old outcome, and one whose pull request has merged", () => {
    expect(line(jump("front", { at: NOW - 11 * 60_000 }))).toBeNull();
    expect(line(jump("front"), [pull(127)])).toBeNull();
  });
});
