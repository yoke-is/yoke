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
