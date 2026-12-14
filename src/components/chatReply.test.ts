// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn() }));
import { replyActions, quotedContext } from "./chatReply";
import { encodeReply } from "../replyLogic";
import type { ChatEvent } from "../thread";
const events: ChatEvent[] = [{ type: "sent", id: "original", at: 1, text: "The original question", to: "p", label: "AD" }];
it("puts Reply first in More, choosing the original visible words and id", () => {
  const thread = { events: () => events, choose: vi.fn(), show: vi.fn() };
  const [menu] = replyActions("original", () => "The original question", thread) as [HTMLDetailsElement];
  expect(menu.className).toBe("msg-menu");
  expect(menu.querySelector(".message-reply")).toBeNull();
  menu.open = true;
  menu.dispatchEvent(new Event("toggle"));
  const reply = menu.querySelector<HTMLButtonElement>(".items")!.firstElementChild as HTMLButtonElement;
  expect(reply.textContent).toBe("Reply");
  reply.click();
  expect(thread.choose).toHaveBeenCalledWith(expect.objectContaining({ id: "original", text: "The original question" }));
  expect(menu.open).toBe(false);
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
