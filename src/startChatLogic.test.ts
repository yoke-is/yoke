import { describe, expect, it } from "vitest";
import { startedNote, type Started } from "./startChatLogic";

const s: Started = { chat: { uid: "cht_1", name: "Atlas", members: ["You", "Atlas"], kind: "agent", people: [] }, created: false };

describe("what starting a chat came to", () => {
  it("names the alias, says when it was already there, and says plainly when nothing was added", () => {
    expect(startedNote("atlas@example.com", s, { alias: "atlas", existing: false })).toBe("Added @atlas. Type @atlas in any chat to talk to Atlas.");
    expect(startedNote("atlas@example.com", s, { alias: "a", existing: true })).toBe("Atlas is already added as @a.");
    expect(startedNote("atlas@example.com", s, null)).toMatch(/^Plow texted atlas@example\.com, but .* Yoke didn't add it\./);
  });
});
