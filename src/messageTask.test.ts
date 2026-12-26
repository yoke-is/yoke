import { expect, it } from "vitest";
import { messageTask } from "./messageTask";

it("titles the task by the message's first line, and quotes and links the message", () => {
  expect(messageTask("01KD0000000000000000000ABC#1", "Andi", "## Do **this** first\n\nThen that\n")).toEqual({
    title: "Do this first",
    words: "From Andi, msg-01KD0000000000000000000ABC#1\n\n> ## Do **this** first\n>\n> Then that",
    message: "01KD0000000000000000000ABC#1",
  });
});

it("names who wrote a message with no words for a title", () => {
  expect(messageTask("m1", "Andi", "```\n```").title).toBe("Message from Andi");
});
