import { afterEach, expect, it } from "vitest";
import { chooseReply, clearReply, dropReplies, replyFor } from "./replyDrafts";
import type { ReplyReference } from "./replyLogic";
const first: ReplyReference = { id: "A", source: "message|A", from: "Host", text: "First" };
afterEach(() => dropReplies(new Set()));
it("keeps each project's reply selection separate and drops removed projects", () => {
  chooseReply("p1", first); chooseReply("p2", { ...first, id: "B" });
  expect(replyFor("p1")).toBe(first);
  expect(replyFor("p2")?.id).toBe("B");
  dropReplies(new Set(["p2"])); expect(replyFor("p1")).toBeUndefined(); expect(replyFor("p2")).toBeDefined();
});
it("does not clear a newer reply when an older send finishes", () => {
  chooseReply("p1", first);
  const later = { ...first, id: "B" }; chooseReply("p1", later);
  clearReply("p1", first); expect(replyFor("p1")).toBe(later);
  clearReply("p1", later); expect(replyFor("p1")).toBeUndefined();
});
