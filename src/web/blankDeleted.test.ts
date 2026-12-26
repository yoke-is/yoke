import { expect, it } from "vitest";
import { decodeReply, encodeReply } from "../replyLogic";
import { blankDeleted } from "./blankDeleted";

it("takes a deleted message's words, and quotes of it, out of what this browser keeps", () => {
  const quote = (source: string) => encodeReply({ id: "a", source, from: "You", text: "the secret" });
  const events: Record<string, any> = {
    e0: { type: "sent", id: "a", at: 1, text: "the secret", context: "[Selected] secret", to: "p", label: "AP", channel: "c1" },
    e1: { type: "reply", id: "a", at: 2, file: "a.md", is_final: true, text: "Done" },
    e2: { type: "sent", id: "b", at: 3, text: "And now?", context: quote("message|a"), to: "p", label: "AP" },
  };
  const before = structuredClone(events);
  blankDeleted(events);
  expect(events).toEqual(before);
  events.e3 = { type: "cancelled", id: "a", at: 4, deleted: true };
  blankDeleted(events);
  expect(JSON.stringify(events)).not.toContain("secret");
  expect(events.e0).toEqual({ type: "sent", id: "a", at: 1, text: "", to: "p", label: "AP", channel: "c1" });
  expect([events.e1.text, events.e2.text]).toEqual(["Done", "And now?"]);
  expect(decodeReply(events.e2.context)).toEqual({ id: "a", source: "message|a", from: "You", text: "" });
  blankDeleted(undefined);
});

it("keeps which message a deleted reply answered, so it stays in its thread", () => {
  const context = encodeReply({ id: "top", source: "reply|top|top.md", from: "AP", text: "the secret plan" });
  const events: Record<string, any> = {
    e0: { type: "sent", id: "r", at: 1, text: "the secret", context, to: "p", label: "AP" },
    e1: { type: "cancelled", id: "r", at: 2, deleted: true },
  };
  blankDeleted(events);
  expect(events.e0.text).toBe("");
  expect(decodeReply(events.e0.context)).toEqual({ id: "top", source: "reply|top|top.md", from: "AP", text: "" });
});

it("takes a deleted answer's or post's words, a reviewer's edit of it and quotes of it", () => {
  const quote = (id: string, source: string) => encodeReply({ id, source, from: "AP", text: "the secret" });
  const events: Record<string, any> = {
    e0: { type: "sent", id: "a", at: 1, text: "ask", to: "p", label: "AP" },
    e1: { type: "reply", id: "a", at: 2, file: "a.md", is_final: true, text: "the secret" },
    e2: { type: "reply", id: "a", at: 3, file: "e.md", is_final: true, text: "the secret\n\n<!-- yoke:reviews a.md -->" },
    e3: { type: "reply", id: "a", at: 3, file: "b.md", is_final: true, text: "stays" },
    e4: { type: "posted", id: "p1", at: 4, file: "p.md", text: "the secret" },
    e5: { type: "posted", id: "p2", at: 5, file: "q.md", text: "the secret\n\nReply check for msg-p1." },
    e6: { type: "sent", id: "b", at: 6, text: "1", context: quote("a", "reply|a|a.md"), to: "p", label: "AP" },
    e7: { type: "sent", id: "c", at: 7, text: "2", context: quote("a", "reply|a|e.md"), to: "p", label: "AP" },
    e8: { type: "sent", id: "d", at: 8, text: "3", context: quote("p1", "posted|p1"), to: "p", label: "AP" },
    e9: { type: "cancelled", id: "a/a.md", at: 9, deleted: true },
    ea: { type: "cancelled", id: "p1", at: 9, deleted: true },
  };
  blankDeleted(events);
  expect(JSON.stringify(events)).not.toContain("the secret");
  expect(["e0", "e1", "e2", "e3", "e4", "e5"].map((k) => events[k].text)).toEqual(["ask", "", "\n\n<!-- yoke:reviews a.md -->", "stays", "", "\n\nReply check for msg-p1."]);
});
