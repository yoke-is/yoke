import { describe, expect, it } from "vitest";
import { lastSyncLine, loadLastSync, saveLastSync, syncClock, syncDoneWords } from "./syncOutcomeLogic";

const none = { pulled: 0, created: 0, updated: 0, pushed: 0, conflicts: 0 };

describe("syncDoneWords", () => {
  it("says what a GitHub sync pulled, pushed and resolved, and the Board's count", () => {
    expect(syncDoneWords("GitHub sync", { issues: 12, github: { pulled: 3, created: 2, updated: 1, pushed: 4, conflicts: 1 } }))
      .toBe("Synced with GitHub: pulled 3 issues (2 new, 1 updated), pushed 4 issues, resolved 1 conflict. 12 issues on this Board.");
  });

  it("says when a GitHub sync had nothing to move", () => {
    expect(syncDoneWords("GitHub sync", { issues: 1, github: none }))
      .toBe("Synced with GitHub: nothing to pull or push. 1 issue on this Board.");
  });

  it("names only the kinds a pull had", () => {
    expect(syncDoneWords("GitHub sync", { issues: 5, github: { ...none, pulled: 1, updated: 1 } }))
      .toBe("Synced with GitHub: pulled 1 issue (1 updated). 5 issues on this Board.");
  });

  it("keeps the plain wording for a tracker with no GitHub counts", () => {
    expect(syncDoneWords("Linear sync", { issues: 7, github: null })).toBe("Linear sync complete. 7 issues on this Board.");
  });
  it("tells an error Beads reported in a sync that still finished", () => {
    expect(syncDoneWords("GitHub sync", { issues: 2, github: { pulled: 0, created: 0, updated: 0, pushed: 4, conflicts: 0 }, noted: "issue 7 has no title" }))
      .toBe("Synced with GitHub: pushed 4 issues. 2 issues on this Board. Beads also reported an error: issue 7 has no title");
  });
});

describe("lastSyncLine", () => {
  it("leads with when the sync ran", () => {
    expect(lastSyncLine({ at: 0, words: "GitHub sync stopped: GitHub token not configured", failed: true }, () => "2:41 PM"))
      .toBe("2:41 PM: GitHub sync stopped: GitHub token not configured");
  });
  it("adds the day to a sync from an earlier day", () => {
    const at = new Date(2026, 11, 20, 14, 41).getTime();
    // ICU puts a narrow no-break space before PM in some versions and a plain one in others.
    const clock = (now: Date) => syncClock(at, now.getTime(), "en-US").replace(/\s/g, " ");
    expect(clock(new Date(2026, 11, 20, 23, 0))).toBe("2:41 PM");
    expect(clock(new Date(2026, 11, 21, 9, 0))).toBe("Dec 20, 2:41 PM");
  });
});

describe("the last sync, saved per project", () => {
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) } as unknown as Storage;
  };
  it("comes back for its own project only", () => {
    const s = store();
    saveLastSync("p", { at: 7, words: "GitHub sync stopped: GitHub token not configured (set github.token)", failed: true }, s);
    expect(loadLastSync("p", s)).toEqual({ at: 7, words: "GitHub sync stopped: GitHub token not configured (set github.token)", failed: true });
    expect(loadLastSync("q", s)).toBeNull();
  });
  it("reads a damaged copy as none", () => {
    const s = store();
    s.setItem("yoke.boardSync.p", "{oops");
    expect(loadLastSync("p", s)).toBeNull();
    s.setItem("yoke.boardSync.p", JSON.stringify({ at: 1 }));
    expect(loadLastSync("p", s)).toBeNull();
  });
});
