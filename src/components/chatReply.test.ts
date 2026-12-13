// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn() }));
import { replyActions, quotedContext } from "./chatReply";
import { encodeReply } from "../replyLogic";
import type { ChatEvent } from "../thread";
const events: ChatEvent[] = [{ type: "sent", id: "original", at: 1, text: "The original question", to: "p", label: "AD" }];
it("places Reply before More and chooses the original visible words and id", () => {
  const thread = { events: () => events, choose: vi.fn(), show: vi.fn() };
  const actions = replyActions("original", () => "The original question", thread);
  expect(actions[0].getAttribute("aria-label")).toBe("Reply to this message");
  expect(actions[1].className).toBe("msg-menu");
  actions[0].click();
  expect(thread.choose).toHaveBeenCalledWith(expect.objectContaining({ id: "original", text: "The original question" }));
});
it("renders persisted quotes with a working source link while older selection contexts keep their tag", () => {
  const thread = { events: () => events, choose: vi.fn(), show: vi.fn() };
  const ref = { id: "original", source: "message|original", from: "Host", text: "The original question" };
  const quote = quotedContext(encodeReply(ref), thread);
  expect(quote.className).toBe("reply-quote");
  quote.querySelector<HTMLButtonElement>(".msg-pill")!.click();
  expect(thread.show).toHaveBeenCalledWith("original");
  expect(quotedContext("[Selected in Yoke]\nwords", thread).className).toBe("sel-tag");
});
