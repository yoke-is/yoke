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

it("quotes a picture by its caption", () => {
  const { title, words } = messageTask("m1", "Andi", "![Shot](yoke-image:01KD.1.2)\nSee ![](data:image/png;base64,iVBORw0+/=) here");
  expect(title).toBe("[Image: Shot]");
  expect(words).toBe("From Andi, msg-m1\n\n> [Image: Shot]\n> See [Image: image] here");
});
