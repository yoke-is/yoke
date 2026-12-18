import { describe, expect, it } from "vitest";
import { threadPostError } from "./agentThreadLogic";

describe("threadPostError", () => {
  it("says in plain words why the core turned a post down", () => {
    expect(threadPostError({ kind: "invalid", message: "unknown @agent; use a project's Concierge or an agent here" })).toContain("doesn't know one of those names");
    expect(threadPostError({ kind: "invalid", message: "say something after @agent" })).toBe("Write something after the names.");
    expect(threadPostError({ kind: "invalid", message: "this project already has 24 unanswered thread posts, counting one for each participant." })).toContain("waiting for answers");
  });
  it("never shows a refusal it doesn't know", () => {
    expect(threadPostError({ kind: "io", message: "No such file or directory (os error 2)" })).toBe("Yoke couldn't post that. Try again.");
    expect(threadPostError(null)).toBe("Yoke couldn't post that. Try again.");
  });
});
