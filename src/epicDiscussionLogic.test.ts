import { describe, expect, it } from "vitest";
import { discussionMessage, discussionOf, discussionSignature } from "./epicDiscussionLogic";
import { HOST, turns, type ChatEvent } from "./thread";

const sent = (id: string, at: number, text: string, extra: object = {}): ChatEvent => ({ type: "sent", id, at, text, to: "Y", label: "AD", author: HOST, ...extra });
const reply = (id: string, at: number, text: string, is_final = true): ChatEvent => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final, text });

describe("discussionOf", () => {
  it("is every turn about the epic, oldest first, each with its final replies, and nothing else", () => {
    const thread = turns([
      sent("01A", 1, "re: yoke-ep1 what should we ship first?"),
      reply("01A", 2, "working on it", false),
      reply("01A", 3, "The board, then the panel."),
      sent("01B", 4, "unrelated question"),
      reply("01B", 5, "unrelated answer"),
      sent("01C", 6, "@otter anything for epic-ep1 today?", { cook: "otter", label: "Otter" }),
      reply("01C", 7, "Filed two tasks."),
    ]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => [l.key, l.who, l.reply, l.text])).toEqual([
      ["01A", "Owner", false, "what should we ship first?"],
      ["01A#1", "AD", true, "The board, then the panel."],
      ["01C", "Owner", false, "@otter anything for epic-ep1 today?"],
      ["01C#0", "Otter", true, "Filed two tasks."],
    ]);
  });

  it("keeps a late reply under its own message, not under one sent after it", () => {
    const thread = turns([sent("01A", 1, "re: yoke-ep1 first"), sent("01B", 2, "re: yoke-ep1 second"), reply("01A", 3, "answer to first")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => l.key)).toEqual(["01A", "01A#0", "01B"]);
  });

  it("takes in a turn whose reply names the epic, and leaves out other epics", () => {
    const thread = turns([sent("01A", 1, "what's next?"), reply("01A", 2, "epic-ep1 is next."), sent("01B", 3, "re: yoke-ep2 hi")]);
    expect(discussionOf(thread, "yoke-ep1").map((l) => l.key)).toEqual(["01A", "01A#0"]);
    // Only this epic's own "re:" is dropped, after a leading agent too.
    const posts = turns([sent("01D", 1, "@otter re: epic-ep1 split it"), sent("01E", 2, "re: yoke-ep1.2 and epic-ep1"), sent("01F", 3, "re: yoke-ep1 old form")]);
    expect(discussionOf(posts, "yoke-ep1").map((l) => l.text)).toEqual(["@otter split it", "re: yoke-ep1.2 and epic-ep1", "old form"]);
  });

  it("changes its signature when a line is added or reworded", () => {
    const one = discussionOf(turns([sent("01A", 1, "re: yoke-ep1 a")]), "yoke-ep1");
    const two = discussionOf(turns([sent("01A", 1, "re: yoke-ep1 a"), reply("01A", 2, "b")]), "yoke-ep1");
    expect(discussionSignature(one)).not.toBe(discussionSignature(two));
  });
});

describe("discussionMessage", () => {
  const cooks = [{ name: "otter" }];
  it("puts the epic ahead of the words, after a leading agent so it still gets it", () => {
    expect(discussionMessage("yoke-ep1", " what next? ", cooks)).toEqual({ message: "re: epic-ep1 what next?", recipient: "what next?" });
    expect(discussionMessage("yoke-ep1", "@otter can you split this?", cooks)).toEqual({ message: "@otter re: epic-ep1 can you split this?", recipient: "@otter can you split this?" });
    expect(discussionMessage("yoke-ep1", "@nobody hi", cooks).message).toBe("re: epic-ep1 @nobody hi");
    // A bare agent's name goes as written, for the chat to ask for words.
    expect(discussionMessage("yoke-ep1", "@otter ", cooks)).toEqual({ message: "@otter", recipient: "@otter" });
  });
});
