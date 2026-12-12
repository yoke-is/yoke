import { describe, expect, it } from "vitest";
import { AGENT_TYPES, aliasFor, andList, deriveAlias, listCommand, listProblem, nextCookName, reachesPeople, slugAlias, type PlowChat } from "./addAgent";

describe("the alias Add agent suggests", () => {
  it("is the chat's name, lowercased, with anything but letters and digits as one dash", () => {
    expect(slugAlias("Grok")).toBe("grok");
    expect(slugAlias("Grok 4 (beta)")).toBe("grok-4-beta");
    expect(slugAlias("  Patrick, Sam  ")).toBe("patrick-sam");
    expect(slugAlias("Café Bot")).toBe("cafe-bot");
  });

  it("falls back to agent when the name has no letters or digits", () => {
    expect(slugAlias("🤖")).toBe("agent");
    expect(slugAlias("")).toBe("agent");
  });

  it("fits the app's 32-character limit without a trailing dash", () => {
    const a = slugAlias("A very long chat name that goes on - and on and on");
    expect(a.length).toBeLessThanOrEqual(32);
    expect(a).toBe("a-very-long-chat-name-that-goes");
  });

  it("numbers a name that's taken: grok-2, then grok-3", () => {
    expect(deriveAlias("Grok", [])).toBe("grok");
    expect(deriveAlias("Grok", ["grok"])).toBe("grok-2");
    expect(deriveAlias("Grok", ["grok", "grok-2"])).toBe("grok-3");
    const long = "x".repeat(40);
    expect(deriveAlias(long, ["x".repeat(32)])).toBe(`${"x".repeat(30)}-2`);
  });
});

describe("the words for the chat list's states", () => {
  it("has nothing to say about a list with chats in it", () => {
    expect(listProblem({ state: "ready", chats: [{ uid: "cht_1", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] }] })).toBeNull();
  });

  it("says, in one sentence, what's wrong and what to do next", () => {
    const people: PlowChat = { uid: "cht_p", name: "Patrick, Sam", members: ["You", "Patrick", "Sam"], kind: "people", people: ["Patrick", "Sam"] };
    const said = [
      listProblem({ state: "ready", chats: [] }),
      listProblem({ state: "ready", chats: [people] }),
      listProblem({ state: "no_plow" }),
      listProblem({ state: "signed_out", detail: "no credential" }),
      listProblem({ state: "error", message: "timed out" }),
    ];
    for (const s of said) {
      expect(s).toMatch(/^[^.]+\.$/);
      expect(s).toMatch(/Try again|manually/);
      expect(s).not.toMatch(/uid|chat list/i);
    }
    expect(said[0]).toContain("isn't in any chats yet");
    expect(said[1]).toContain("None of your Plow chats has another agent in it yet");
    expect(said[2]).toContain("isn't installed");
    expect(said[3]).toContain("isn't signed in");
    expect(said[4]).toContain("timed out");
    // A backend message's backquotes don't become code.
    expect(listProblem({ state: "error", message: "can't run `plow`" })).toContain("(can't run 'plow')");
  });

  it("gives the exact command that lists chat IDs, with the configured Plow home", () => {
    expect(listCommand(null)).toBe("plow chat list --pretty");
    expect(listCommand("/Users/me/agents/yoke/.plow")).toBe("PLOW_HOME=/Users/me/agents/yoke/.plow plow chat list --pretty");
    expect(listCommand("/Users/me/My Agent/.plow")).toBe("PLOW_HOME='/Users/me/My Agent/.plow' plow chat list --pretty");
  });
});

describe("chats with people in them", () => {
  it("names the people the way a person would", () => {
    expect(andList(["Patrick"])).toBe("Patrick");
    expect(andList(["Patrick", "Sam"])).toBe("Patrick and Sam");
    expect(andList(["Ada", "Patrick", "Sam"])).toBe("Ada, Patrick and Sam");
  });

  it("says who a message will reach before one is added", () => {
    expect(reachesPeople({ uid: "cht_p", name: "x", members: [], kind: "people", people: ["Patrick", "Sam"] })).toBe("This chat includes Patrick and Sam. Messages you @ will reach them.");
    // Plow didn't say who is in it: still a warning, never a blank name.
    expect(reachesPeople({ uid: "cht_p", name: "Plow chat", members: [], kind: "people", people: [] })).toBe("Yoke can't tell who is in this chat. Messages you @ will reach everyone in it.");
  });

  it("calls the chat with just you @me, not after this Mac's agent line", () => {
    expect(aliasFor({ uid: "cht_me", name: "Just you", members: ["You"], kind: "own_line", people: [] }, [])).toBe("me");
    expect(aliasFor({ uid: "cht_g", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] }, ["grok"])).toBe("grok-2");
  });
});

describe("the agent types Add agent offers", () => {
  it("starts Claude and Codex cooks, opens Plow chats, adds Grok, and offers nothing for the rest yet", () => {
    expect(AGENT_TYPES.map((t) => [t.label, t.action.kind === "hire" ? t.action.backend : t.action.kind])).toEqual([
      ["Claude", "claude"], ["Codex", "codex"], ["Plow agent", "plow"], ["Grok", "grok"], ["Hermes", "soon"], ["Muse", "soon"],
    ]);
  });

  it("names a new cook after its runtime, with the first number not taken", () => {
    expect(nextCookName("claude", [])).toBe("claude-1");
    expect(nextCookName("codex", ["codex-1", "codex-3", "claude-2"])).toBe("codex-2");
  });
});
