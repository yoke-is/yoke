import { describe, expect, it } from "vitest";
import { threadPostError } from "./agentThreadLogic";

describe("threadPostError", () => {
  it("says in plain words why the core turned a post down", () => {
    expect(threadPostError({ kind: "invalid", message: "unknown @agent; use a project's Concierge or an agent here" }).why).toContain("doesn't know one of those names");
    expect(threadPostError({ kind: "invalid", message: "two agents here were given that name; use the agent's own name" })).toEqual({ why: "Two agents share that name. Use the agent's own name instead.", went: false });
    expect(threadPostError({ kind: "invalid", message: "say something after @agent" })).toEqual({ why: "Write something after the names.", went: false });
    expect(threadPostError({ kind: "invalid", message: "this project already has 24 unanswered thread posts, counting one for each participant." }).why).toContain("waiting for answers");
  });
  it("says how to reach an agent when a post starts with a person's whole name", () => {
    const core = "the @name it starts with is a person's whole name, and this reaches only agents; if you meant an agent, put a comma after its @name";
    expect(threadPostError({ kind: "invalid", message: core })).toEqual({ why: "That starts with a person's name, and only agents get these posts. If you meant an agent, put a comma after its @name, such as \"@AP, your words\".", went: false });
  });
  it("says who a post reached when Stop held the rest, so it isn't sent to them twice", () => {
    expect(threadPostError({ kind: "invalid", message: "this post went only to eng1, AP" })).toEqual({ why: "It went only to eng1, AP. Post to the others by name.", went: true });
    expect(threadPostError({ kind: "invalid", message: "invalid: this post went only to eng1" }).went).toBe(true);
  });
  it("never shows a refusal it doesn't know", () => {
    expect(threadPostError({ kind: "io", message: "No such file or directory (os error 2)" })).toEqual({ why: "Yoke couldn't post that. Try again.", went: false });
    expect(threadPostError(null).why).toBe("Yoke couldn't post that. Try again.");
  });
});
