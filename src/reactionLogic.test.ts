import { describe, expect, it } from "vitest";
import { reactable, reactionLabel, reactionsOn } from "./reactionLogic";
import { HOST, type ChatEvent, type ReactionAuthor } from "./thread";

const atlas: ReactionAuthor = { id: "", name: "atlas", role: "agent" };
const react = (at: number, emoji: string, on: boolean, author?: ReactionAuthor, target = "reply|m1|m1.md"): ChatEvent =>
  ({ type: "reaction", id: `r${at}`, at, target, emoji, on, author });

describe("reactions on a message", () => {
  it("counts each person once per emoji, in the picker's order, and names the viewer You", () => {
    const events = [react(1, "✅", true, atlas), react(2, "👍", true, HOST), react(3, "👍", true, atlas), react(4, "👍", true, HOST)];
    expect(reactionsOn(events, "reply|m1|m1.md", HOST)).toEqual([
      { emoji: "👍", names: ["atlas", "You"], mine: true },
      { emoji: "✅", names: ["atlas"], mine: false },
    ]);
  });

  it("drops a reaction taken back, and the emoji with no one left", () => {
    const events = [react(1, "👍", true, HOST), react(2, "👀", true, atlas), react(3, "👍", false, HOST)];
    expect(reactionsOn(events, "reply|m1|m1.md", HOST)).toEqual([{ emoji: "👀", names: ["atlas"], mine: false }]);
  });

  it("keeps each message's reactions to itself", () => {
    const events = [react(1, "👍", true, atlas, "message|m1")];
    expect(reactionsOn(events, "reply|m1|m1.md", HOST)).toEqual([]);
    expect(reactionsOn(events, "message|m1", HOST)).toHaveLength(1);
  });

  it("reads as a sentence", () => {
    expect(reactionLabel({ emoji: "👍", names: ["atlas", "pearl", "You"], mine: true })).toBe("👍 from atlas, pearl and You");
    expect(reactionLabel({ emoji: "👀", names: ["atlas"], mine: false })).toBe("👀 from atlas");
  });

  it("is offered on people's messages, replies and posts, not on Plow bot lines", () => {
    expect(reactable("message|m1")).toBe(true);
    expect(reactable("reply|m1|m1.md")).toBe(true);
    expect(reactable("posted|p1")).toBe(true);
    expect(reactable("bot|m1|5|\"grok\"|3:1")).toBe(false);
  });
});
