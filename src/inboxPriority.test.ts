import { describe, expect, it } from "vitest";
import { NEEDS_ANSWER_MARKER } from "./thread";
import { NO_FILTER, byPriority, chatPriority, inView, isFiltered, keeps, rank, readFilter, taggedPriority, toggle, type Priority } from "./inboxPriority";

describe("an item's priority", () => {
  it("reads a tag at the start of the message, after the needs-answer marker and an @-name", () => {
    expect(taggedPriority("P0: prod is down")).toBe(0);
    expect(taggedPriority("[P1] Ship it?")).toBe(1);
    expect(taggedPriority("**P3** later")).toBe(3);
    expect(taggedPriority(`${NEEDS_ANSWER_MARKER}\n@Dan, P2 - pick a name`)).toBe(2);
    expect(taggedPriority("__P4__ someday")).toBe(4);
  });

  it("needs a whole tag: unbalanced brackets or a bare code in prose are not one", () => {
    expect(taggedPriority("[P1 ship it")).toBeNull();
    expect(taggedPriority("P1] ship it")).toBeNull();
    expect(taggedPriority("**P1 ship it")).toBeNull();
    expect(taggedPriority("P2 is blocked on review")).toBeNull();
  });

  it("accepts only these bare forms: 'P1:', 'P1 - ', 'P1 – ', 'P1 — '", () => {
    for (const ok of ["P1: x", "P1 - x", "P1 – x", "P1 — x", "P1:x"]) expect(taggedPriority(ok), ok).toBe(1);
    for (const no of ["P1. x", "P1, x", "P1 —x", "P1-x", "P1 x", "P1"]) expect(taggedPriority(no), no).toBeNull();
  });

  it("ignores a P-number that isn't a tag at the start", () => {
    expect(taggedPriority("Is the P0 fixed?")).toBeNull();
    expect(taggedPriority("P5: nope")).toBeNull();
    expect(taggedPriority("P10 build")).toBeNull();
    expect(taggedPriority("Ready to merge?")).toBeNull();
  });

  it("is the most urgent of the tasks the message names and its tag; a task with none doesn't count", () => {
    const tasks: Record<string, Priority | undefined> = { a: 3, b: 1, c: null };
    expect(chatPriority("P4: about a and b", ["a", "b"], (id) => tasks[id])).toBe(1);
    expect(chatPriority("P2: about c", ["c"], (id) => tasks[id])).toBe(2);
    expect(chatPriority("about c", ["c"], (id) => tasks[id])).toBeNull();
    expect(chatPriority("P0: about a", ["a"], (id) => tasks[id])).toBe(0);
  });

  it("is unknown while a task it names isn't read yet, unless a named task or its tag is P0", () => {
    const tasks: Record<string, Priority> = { a: 3, c: null };
    expect(chatPriority("about gone", ["gone"], (id) => tasks[id])).toBeUndefined();
    expect(chatPriority("about c and gone", ["c", "gone"], (id) => tasks[id])).toBeUndefined();
    // The unread one could be more urgent than anything but P0, so it stays unknown; next to a P0,
    // whether a task's or the tag's, it can't be more urgent.
    const with_ = (p: Priority) => (id: string) => ({ ...tasks, z: p })[id];
    for (const p of [1, 2, 3]) expect(chatPriority("about z and gone", ["z", "gone"], with_(p)), `P${p}`).toBeUndefined();
    expect(chatPriority("about z and gone", ["z", "gone"], with_(0))).toBe(0);
    expect(chatPriority("P1: about gone", ["gone"], (id) => tasks[id])).toBeUndefined();
    expect(chatPriority("P1: about a and gone", ["a", "gone"], (id) => tasks[id])).toBeUndefined();
    expect(chatPriority("P0: about a and gone", ["a", "gone"], (id) => tasks[id])).toBe(0);
  });
});

describe("the order", () => {
  it("sorts P0 down to P4, with unrated items after P2, and newest first within a priority", () => {
    const items = [
      { id: "p4", p: 4, at: 9 },
      { id: "none", p: null, at: 9 },
      { id: "p2-old", p: 2, at: 1 },
      { id: "p0", p: 0, at: 1 },
      { id: "p3", p: 3, at: 9 },
      { id: "p2-new", p: 2, at: 5 },
      { id: "p1", p: 1, at: 1 },
    ];
    expect(byPriority(items, (i) => i.p, (i) => i.at).map((i) => i.id)).toEqual(["p0", "p1", "p2-new", "p2-old", "none", "p3", "p4"]);
    expect([0, 1, 2, null, undefined, 3, 4].map(rank)).toEqual([0, 1, 2, 3, 3, 4, 5]);
  });
});

describe("the filters", () => {
  it("by priority: none picked keeps all; picked ones keep only theirs, and None keeps unrated ones", () => {
    expect(keeps(NO_FILTER, "x", 4)).toBe(true);
    expect(keeps(NO_FILTER, "x", null)).toBe(true);
    const p0 = toggle(NO_FILTER, 0);
    expect(keeps(p0, "x", 0)).toBe(true);
    expect(keeps(p0, "x", 1)).toBe(false);
    expect(keeps(p0, "x", null)).toBe(false);
    const p0none = toggle(p0, "none");
    expect(keeps(p0none, "x", null)).toBe(true);
    expect(toggle(p0none, 0).priorities).toEqual(["none"]);
    // Not known yet: never hidden by a priority, so a P0 can't vanish before its task is read.
    expect(keeps(p0, "x", undefined)).toBe(true);
    expect(keeps({ priorities: [0], project: "a" }, "b", undefined)).toBe(false);
    expect([NO_FILTER, p0, { priorities: [], project: "a" }].map(isFiltered)).toEqual([false, true, true]);
  });

  it("by project, together with priority", () => {
    const f = { priorities: [1 as const], project: "a" };
    expect(keeps(f, "a", 1)).toBe(true);
    expect(keeps(f, "b", 1)).toBe(false);
    expect(keeps(f, "a", 2)).toBe(false);
  });

  it("stays picked: read back as saved, unknown priorities dropped, a broken save shows all", () => {
    expect(readFilter(JSON.stringify({ priorities: ["none", 0, 7, "x"], project: "a" }))).toEqual({ priorities: [0, "none"], project: "a" });
    expect(readFilter("{nope")).toEqual(NO_FILTER);
    expect(readFilter(null)).toEqual(NO_FILTER);
  });

  it("a picked project that isn't listed shows every project, and is kept for when it is", () => {
    const f = { priorities: [], project: "gone" };
    expect(inView(f, ["a"]).project).toBeNull();
    expect(inView(f, ["a", "gone"]).project).toBe("gone");
  });
});
