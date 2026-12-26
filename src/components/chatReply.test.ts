// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn() }));
import { replyActions, quotedContext } from "./chatReply";
import { encodeReply } from "../replyLogic";
import type { ChatEvent } from "../thread";
const events: ChatEvent[] = [{ type: "sent", id: "original", at: 1, text: "The original question", to: "p", label: "AD" }];
it("puts a Reply button before More, choosing the original visible words and id", () => {
  const thread = { project: "p", events: () => events, choose: vi.fn(), show: vi.fn() };
  const [reply, menu] = replyActions("original", () => "The original question", thread) as [HTMLButtonElement, HTMLDetailsElement];
  expect([reply.tagName, reply.className, reply.getAttribute("aria-label"), reply.dataset.tip]).toEqual(["BUTTON", "message-reply", "Reply in thread", "Reply in thread"]);
  expect(document.documentElement.style.getPropertyValue("--reply-icon")).toMatch(/^url\("data:image\/svg\+xml,/);
  expect(menu.className).toBe("msg-menu");
  menu.open = true;
  menu.dispatchEvent(new Event("toggle"));
  expect(menu.querySelector(".message-reply")).toBeNull();
  reply.click();
  expect(thread.choose).toHaveBeenCalledWith(expect.objectContaining({ id: "original", text: "The original question" }));
});
it("renders persisted quotes with a working source link while older selection contexts keep their tag", () => {
  const thread = { project: "p", events: () => events, choose: vi.fn(), show: vi.fn() };
  const ref = { id: "original", source: "message|original", from: "Host", text: "The original question" };
  const quote = quotedContext(encodeReply(ref), thread);
  expect(quote.className).toBe("reply-quote");
  quote.querySelector<HTMLButtonElement>(".msg-pill")!.click();
  expect(thread.show).toHaveBeenCalledWith("original");
  expect(quotedContext("[Selected in Yoke]\nwords", thread).className).toBe("sel-tag");
});
const A = "data:image/png;base64,QUFB", B = "data:image/png;base64,QkJC";
const pictures: ChatEvent[] = [...events, { type: "sent", id: "looks", at: 2, text: `Two looks\n\n![Option A](${A})\n\n![Option B](${B})`, to: "p", label: "AD" }];
const imageQuote = (image: number, label: string) => encodeReply({ id: "looks", source: "message|looks", from: "AD", text: `[Image ${image}: ${label}]`, image });
it("shows a quoted image as a thumbnail with its label, opening large on a click, instead of its words", () => {
  const thread = { project: "p", events: () => pictures, choose: vi.fn(), show: vi.fn() };
  const quote = quotedContext(imageQuote(2, "Option B"), thread);
  document.body.replaceChildren(quote);
  const img = quote.querySelector<HTMLImageElement>(".reply-quote-media .message-image img")!;
  expect([img.getAttribute("src"), img.alt, quote.querySelector(".media-caption")?.textContent]).toEqual([B, "Option B", "Option B"]);
  expect(quote.querySelector(".reply-quote-text")).toBeNull();
  expect(quote.textContent).not.toContain("[Image 2");
  quote.querySelector<HTMLButtonElement>(".message-image")!.click();
  expect(document.querySelector<HTMLImageElement>(".image-scrim .image-dialog img")?.getAttribute("src")).toBe(B);
  document.querySelector<HTMLButtonElement>(".image-scrim .btn")!.click();
});
it("falls back to the quote's words when the quoted image can't be shown", () => {
  const thread = { project: "p", events: () => pictures, choose: vi.fn(), show: vi.fn() };
  const broken = quotedContext(imageQuote(1, "Option A"), thread);
  broken.querySelector(".reply-quote-media img")!.dispatchEvent(new Event("error"));
  expect([broken.querySelector(".reply-quote-media"), broken.querySelector(".reply-quote-text")?.textContent]).toEqual([null, "[Image 1: Option A]"]);
  // An image the message doesn't have, or a message no longer loaded, keeps the words too.
  for (const shown of [quotedContext(imageQuote(3, "Gone"), thread), quotedContext(imageQuote(1, "Option A"), { ...thread, events: () => events })]) {
    expect([shown.querySelector(".reply-quote-media"), shown.querySelector(".reply-quote-text")?.textContent?.startsWith("[Image")]).toEqual([null, true]);
  }
});

it("says a quoted message was deleted, in place of its words", () => {
  const sent = { type: "sent" as const, id: "gone", at: 1, text: "the secret", to: "p", label: "AD" };
  const answer = { type: "reply" as const, id: "gone", at: 2, file: "gone.md", seq: null, is_final: true, text: "Done" };
  const context = encodeReply({ id: "gone", source: "message|gone", from: "You", text: "the secret" });
  const words = (events: ChatEvent[], c = context) => quotedContext(c, { project: "p", events: () => events, choose: () => {}, show: () => {} }).querySelector(".reply-quote-text")!.textContent;
  expect(words([sent, answer])).toBe("the secret");
  // This window may still hold the quote's words when the delete comes, or read it without them.
  expect(words([sent, answer, { type: "cancelled", id: "gone", at: 3, deleted: true }])).toBe("Message deleted");
  expect(words([], encodeReply({ id: "gone", source: "message|gone", from: "You", text: "" }))).toBe("Message deleted");
  // So may an agent's answer be, or a reviewer's edit of it, or a post.
  const edit = { ...answer, file: "e.md", text: "Not done\n\n<!-- yoke:reviews gone.md -->" };
  const said: ChatEvent[] = [sent, answer, edit, { type: "posted", id: "post", at: 2, file: "p.md", text: "news" }];
  for (const [source, id] of [["reply|gone|gone.md", "gone/gone.md"], ["reply|gone|e.md", "gone/gone.md"], ["posted|post", "post"]]) {
    const quote = encodeReply({ id: "gone", source, from: "AD", text: "words" });
    expect(words(said, quote)).toBe("words");
    expect(words([...said, { type: "cancelled", id, at: 3, deleted: true }], quote)).toBe("Message deleted");
  }
});
