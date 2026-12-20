import { describe, expect, it } from "vitest";
import { copyLines, type BdCopy } from "./bdCopyLogic";

const calm: BdCopy = { seq: 5, matched: 1, put_back: [], only_in_bd: [], comments_only_in_bd: [], status_bd_lacks: [], not_taken: [] };

describe("copyLines", () => {
  it("says nothing for a project whose bd isn't a copy, or a copy that matches", () => {
    expect(copyLines(null)).toEqual([]);
    expect(copyLines(calm)).toEqual([]);
  });

  it("names each thing the host should know, every id listed", () => {
    expect(copyLines({ ...calm, put_back: ["tt-2"], only_in_bd: ["tt-7", "tt-8"], comments_only_in_bd: ["tt-3"], status_bd_lacks: [["tt-1", "done"]], not_taken: ["tt-4", "tt-5"] })).toEqual([
      "Someone changed 1 task or memory in bd on this Mac. bd only copies the project server here, so Yoke put it back to what the server says: tt-2.",
      "2 tasks or memories are in bd on this Mac but not on the project server, so no one else sees them: tt-7, tt-8.",
      "Comments on 1 task are only in bd on this Mac: tt-3.",
      "bd has no word for the server's status of 1 task, so it shows what it had: tt-1 (done).",
      "bd didn't take the server's version of 2 tasks: tt-4, tt-5.",
    ]);
  });

  it("says a pass failed without the raw error", () => {
    expect(copyLines({ ...calm, error: "bd: database is locked" })).toEqual([
      "Yoke couldn't bring this Mac's copy of the tasks up to date with the project server. It tries again every 30 seconds.",
    ]);
  });
});
