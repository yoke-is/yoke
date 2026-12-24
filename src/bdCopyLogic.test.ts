import { describe, expect, it, vi } from "vitest";
import { copyAnswers, copyLines, refKind, type BdCopy } from "./bdCopyLogic";

const calm: BdCopy = { seq: 5, matched: 1, put_back: [], only_in_bd: [], comments_only_in_bd: [], status_bd_lacks: [], not_taken: [] };

describe("copyLines", () => {
  it("says nothing for a project whose bd isn't a copy, or a copy that matches", () => {
    expect(copyLines(null)).toEqual([]);
    expect(copyLines(calm)).toEqual([]);
  });

  it("names each thing the host should know, every id listed", () => {
    expect(copyLines({ ...calm, put_back: ["tt-2"], only_in_bd: ["tt-7", "a-key"], comments_only_in_bd: ["tt-3"], status_bd_lacks: [["tt-1", "done"], ["tt-6", "qa"]], not_taken: ["tt-4", "tt-5"] })).toEqual([
      ["1 task or memory in bd on this Mac didn't match the project server. bd only copies the server here, so Yoke put it back to what the server says: ", { id: "tt-2", either: true }, "."],
      ["2 tasks or memories are in bd on this Mac but not on the project server, so no one else sees them: ", { id: "tt-7", either: true }, ", ", { id: "a-key", either: true }, "."],
      ["Comments on 1 task are only in bd on this Mac: ", { id: "tt-3" }, "."],
      ["bd has no word for the server's status of 2 tasks, so it shows what it had: ", { id: "tt-1" }, " (done)", ", ", { id: "tt-6" }, " (qa)", "."],
      ["bd didn't take the server's version of 2 tasks: ", { id: "tt-4" }, ", ", { id: "tt-5" }, "."],
    ]);
  });

  it("says when Yoke can't tell whether bd here is a copy", () => {
    expect(copyLines({ ...calm, unread: "Yoke can't read its record." })).toEqual([["Yoke can't read its record."]]);
  });

  it("says a pass failed without the raw error", () => {
    expect(copyLines({ ...calm, error: "bd: database is locked" })).toEqual([
      ["Yoke couldn't bring this Mac's copy of the tasks up to date with the project server."],
    ]);
  });
});

describe("refKind", () => {
  it("names a kind only when one was read, and never a memory where only tasks are listed", () => {
    const mixed = { id: "x-1", either: true } as const;
    expect(refKind(mixed, true, false)).toBe("task");
    expect(refKind(mixed, false, true)).toBe("memory");
    expect(refKind(mixed, false, false)).toBe("unknown");
    expect(refKind(mixed, true, true)).toBe("unknown");
    expect(refKind({ id: "x-1" }, true, true)).toBe("task");
    expect(refKind({ id: "x-1" }, false, true)).toBe("unknown");
  });
});

describe("copyAnswers", () => {
  it("drops an answer asked for before Got it was saved, even in the same millisecond", async () => {
    vi.useFakeTimers({ now: 1000 });
    try {
      const answers = copyAnswers();
      const before = answers.asked("p1");
      const other = answers.asked("p2");
      await expect(answers.seen("p1", Promise.resolve("copy"))).resolves.toBe("copy");
      const after = answers.asked("p1");
      expect([before(), after(), other()]).toEqual([false, true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an earlier answer until Got it is saved, and when saving fails", async () => {
    const answers = copyAnswers();
    const before = answers.asked("p1");
    let fail!: (e: Error) => void;
    const saving = answers.seen("p1", new Promise<never>((_, no) => { fail = no; }));
    expect(before()).toBe(true);
    fail(new Error("disk full"));
    await expect(saving).rejects.toThrow("disk full");
    expect(before()).toBe(true);
  });
});
