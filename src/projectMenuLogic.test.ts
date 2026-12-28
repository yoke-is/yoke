import { describe, expect, it } from "vitest";
import { hiddenAttention, hiddenText, type MenuProject } from "./projectMenuLogic";

const p = (id: string, over: Partial<MenuProject> = {}): MenuProject => ({ id, name: id.toUpperCase(), unread: 0, mentions: 0, ...over });

describe("what the closed project dropdown hides", () => {
  it("counts only the other projects: a red light, what's new and mentions", () => {
    const h = hiddenAttention([
      p("a", { light: { color: "red", why: "a question waits" }, unread: 5, mentions: 2 }),
      p("b", { light: { color: "red", why: "2 blocked tasks" }, unread: 3 }),
      p("c", { light: { color: "amber", why: "slow" }, mentions: 1 }),
      p("d", { light: null }),
    ], "a");
    expect(h).toEqual({ needYou: [{ id: "b", name: "B", why: "2 blocked tasks" }], unread: 3, mentions: 1 });
    expect(hiddenText(h)).toBe("B needs you: 2 blocked tasks. 1 message mentions you in other projects. 3 new in other projects' chats");
  });

  it("says nothing when the others hold nothing to act on, and counts every project with none selected", () => {
    expect(hiddenText(hiddenAttention([p("a", { unread: 4 }), p("b")], "a"))).toBe("");
    expect(hiddenAttention([p("a", { unread: 4 }), p("b", { mentions: 2 })], null)).toMatchObject({ unread: 4, mentions: 2 });
  });
});
