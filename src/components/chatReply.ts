import { deletedWords, type ChatEvent } from "../thread";
import { decodeReply, type ReplyReference } from "../replyLogic";
import { sourceAnchor, sourceAt, sourceImage } from "../replySources";
import type { IconNode } from "lucide";
import { button, h } from "../dom";
import { decodeCardChat } from "../cardChatLogic";
import { maskUrl } from "./icons";
import { msgMenu, type MessageMenuAct } from "./msgMenu";
import { replyQuote } from "./replyQuote";
import { selectionTagLine } from "../drag/tag";

/** Callbacks keep the message controls usable in every project's thread. */
export interface ReplyThread {
  /** The project whose thread this is. */
  project: string;
  events: () => ChatEvent[];
  choose: (ref: ReplyReference) => void;
  /** Whether a reply here opens a thread; Help's messages have none. */
  thread?: boolean;
  show: (anchor: string) => void;
}

/** A round speech bubble with two lines of words, as Slack marks a thread. */
export const ThreadIcon: IconNode = [
  ["path", { d: "M12 3a9 9 0 1 0 0 18h7.6c.8 0 1.2-.9.7-1.5L18.9 18A9 9 0 0 0 12 3Z" }],
  ["path", { d: "M8.5 10h7" }],
  ["path", { d: "M8.5 14h5" }],
];
document.documentElement.style.setProperty("--reply-icon", maskUrl(ThreadIcon));

/** Reply in thread opens the thread under this message. The Secret link sits between Reply and More. */
export function replyActions(
  key: string, text: () => string | Promise<string>, thread: ReplyThread,
  { share, addToLibrary, remove, edit }: { share?: HTMLButtonElement | null; addToLibrary?: (() => void) | null; remove?: MessageMenuAct | null; edit?: MessageMenuAct | null } = {},
): HTMLElement[] {
  // The icon is a CSS mask (--reply-icon): one element per message, not an SVG.
  const reply = button([], () => {
    const ref = sourceAt(thread.events(), key);
    if (ref) thread.choose(ref);
  }, "message-reply");
  const words = thread.thread === false ? "Reply" : "Reply in thread";
  reply.setAttribute("aria-label", words);
  reply.dataset.tip = words;
  return [reply, ...(share ? [share] : []), msgMenu(text, { key, show: thread.show }, addToLibrary, remove, edit)];
}

/** Persisted quotes remain readable even when their source has left the loaded history. */
export function quotedContext(context: string, thread: ReplyThread): HTMLElement {
  const card = decodeCardChat(context);
  if (card) return h("div", { class: "sel-tag", title: card.about }, h("span", {}, "From an Inbox card"));
  const ref = decodeReply(context);
  if (!ref) return selectionTagLine(context);
  const anchor = sourceAnchor(thread.events(), ref);
  // The quote's words went with the message's; this window may still hold them until it reloads.
  const of = ref.source.startsWith("message|") ? ref.source.slice("message|".length) : null;
  if (of !== null && (!ref.text || deletedWords(thread.events()).has(of))) return replyQuote({ ...ref, text: "Message deleted" }, anchor ? () => thread.show(anchor) : null, undefined, null, thread.project);
  return replyQuote(ref, anchor ? () => thread.show(anchor) : null, undefined, sourceImage(thread.events(), ref), thread.project);
}
