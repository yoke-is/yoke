import { describe, expect, it } from "vitest";
import { startedNote, unsavedNote, type Started } from "./startChatLogic";

const s: Started = { chat: { uid: "cht_1", name: "Atlas", members: ["You", "Atlas"], kind: "agent", people: [] }, created: false };

describe("what starting a chat came to", () => {
  it("names the alias, says when it was already there, and says plainly when nothing was added", () => {
    expect(startedNote("atlas@example.com", s, { alias: "atlas", existing: false })).toBe("Added @atlas, listed under Plow chats. Type @atlas in any chat to talk to Atlas.");
    expect(startedNote("atlas@example.com", s, { alias: "a", existing: true })).toBe("Atlas is already added as @a.");
    // Plow may or may not have texted this time; the note says neither.
    for (const created of [true, false]) expect(startedNote("atlas@example.com", { ...s, created }, null)).toBe("Plow doesn't know atlas@example.com as an agent, so Yoke didn't add it. A chat with a person is under Plow chats, in Other chats.");
  });

  it("says the chat started when only saving its name failed, and that trying again is safe", () => {
    expect(unsavedNote("+14155550100", "disk full")).toBe("The chat with +14155550100 started, but Yoke couldn't add it: disk full. Click Text this agent again: it won't text twice.");
  });
});
