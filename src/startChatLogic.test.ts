import { describe, expect, it } from "vitest";
import { startedNote, unsavedNote, type Started } from "./startChatLogic";

const s: Started = { chat: { uid: "cht_1", name: "Atlas", members: ["You", "Atlas"], kind: "agent", people: [] }, created: false };

describe("what starting a chat came to", () => {
  it("names the alias, says when it was already there, and says plainly when nothing was added", () => {
    expect(startedNote("atlas@example.com", s, { alias: "atlas", existing: false })).toBe("Added @atlas. Type @atlas in any chat to talk to Atlas.");
    expect(startedNote("atlas@example.com", s, { alias: "a", existing: true })).toBe("Atlas is already added as @a.");
    expect(startedNote("atlas@example.com", { ...s, created: true }, null)).toMatch(/^Plow texted atlas@example\.com, but .* Yoke didn't add it\./);
    // Not a new chat: Plow may have sent nothing, so the note doesn't say it texted.
    expect(startedNote("atlas@example.com", s, null)).toMatch(/^Your Plow agent already had a chat with atlas@example\.com, but .* Yoke didn't add it\./);
  });

  it("says the text went out when only saving its name failed, and that trying again is safe", () => {
    expect(unsavedNote("+14155550100", "disk full")).toBe("Texted +14155550100, but couldn't add it: disk full. Click Text this agent again: it won't text twice.");
  });
});
