import { goneWords, quotedName, type ChatEvent } from "../thread";
import { read } from "../messageReads";
import { decodeReply, type ReplyReference } from "../replyLogic";
import { sourceAnchor, sourceAt, sourceImage, sourceWords } from "../replySources";
import { button, h } from "../dom";
import { decodeCardChat } from "../cardChatLogic";
import { maskUrl, ThreadIcon } from "./icons";
import { msgMenu, type MessageMenuDelete } from "./msgMenu";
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

document.documentElement.style.setProperty("--reply-icon", maskUrl(ThreadIcon));

/** Reply in thread opens the thread under this message. The Secret link sits between Reply and More. */
export function replyActions(
  key: string, text: () => string | Promise<string>, thread: ReplyThread,
  { share, addToLibrary, remove }: { share?: HTMLButtonElement | null; addToLibrary?: (() => void) | null; remove?: MessageMenuDelete | null } = {},
): HTMLElement[] {
  // The icon is a CSS mask (--reply-icon): one element per message, not an SVG.
  const reply = button([], () => {
    const ref = sourceAt(thread.events(), key);
    if (ref) thread.choose(ref);
  }, "message-reply");
  const words = thread.thread === false ? "Reply" : "Reply in thread";
  reply.setAttribute("aria-label", words);
  reply.dataset.tip = words;
  return [reply, ...(share ? [share] : []), msgMenu(text, { key, show: thread.show }, addToLibrary, remove)];
}

/** Persisted quotes remain readable even when their source has left the loaded history. */
export function quotedContext(context: string, thread: ReplyThread): HTMLElement {
  const card = decodeCardChat(context);
  if (card) return h("div", { class: "sel-tag", title: card.about }, h("span", {}, "From an Inbox card"));
  const ref = decodeReply(context);
  if (!ref) return selectionTagLine(context);
  const anchor = () => sourceAnchor(thread.events(), ref);
  const show = () => {
    const at = anchor();
    if (at) thread.show(at);
  };
  const to = read(anchor) ? show : null;
  // The quote's words went with the message's; this window may still hold them until it reloads.
  if (!ref.text || read(() => goneWords(thread.events()).has(quotedName(ref.source)))) return replyQuote({ ...ref, text: "Message deleted" }, to, undefined, null, thread.project);
  return replyQuote(ref, to, undefined, read(() => sourceImage(thread.events(), ref)), thread.project, read(() => sourceWords(thread.events(), ref)));
}
