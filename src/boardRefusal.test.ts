import { describe, expect, it } from "vitest";
import { refusalWords } from "./boardLogic";

describe("what a refused task change says", () => {
  it("names a locked task list in plain words, with no bd text", () => {
    const words = refusalWords({ kind: "failed", message: "bd comment: database is locked" });
    expect(words).toBe("the task list is busy with another change. Try again in a moment.");
    expect(words).not.toMatch(/bd|database/);
  });

  it("says the task list didn't answer when it was slow or out of reach", () => {
    expect(refusalWords({ kind: "timeout", message: "bd update: no answer in 30s" })).toBe("the task list didn't answer in time. Try again in a moment.");
    expect(refusalWords({ kind: "unreachable", message: "can't reach mini: ssh: connect refused" })).toBe("couldn't reach the task list. Try again once it's reachable.");
  });

  it("keeps a refusal Yoke worded for the person", () => {
    expect(refusalWords({ kind: "refused", message: "Viewers can't change tasks." })).toBe("Viewers can't change tasks.");
  });

  it("never shows bd's own words for any other failure", () => {
    const words = refusalWords({ kind: "failed", message: 'bd update: invalid status "wat"' });
    expect(words).toBe("the task list didn't take it. Try again, and use Report a problem if it keeps happening.");
  });
});
