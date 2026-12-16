import type { ChatEvent } from "../thread";
import { decodeReply, type ReplyReference } from "../replyLogic";
import { sourceAnchor, sourceAt, sourceImage } from "../replySources";
import { msgMenu } from "./msgMenu";
import { replyQuote } from "./replyQuote";
import { selectionTagLine } from "../drag/tag";

/** Callbacks keep the message controls usable in every project's thread. */
export interface ReplyThread {
  events: () => ChatEvent[];
  choose: (ref: ReplyReference) => void;
  show: (anchor: string) => void;
}

/** The More menu following Copy; its first item replies with a quote of this message. */
export function replyActions(key: string, text: () => string | Promise<string>, thread: ReplyThread): HTMLElement[] {
  const reply = () => {
    const ref = sourceAt(thread.events(), key);
    if (ref) thread.choose(ref);
  };
  return [msgMenu(text, { key, show: thread.show, reply })];
}

/** Persisted quotes remain readable even when their source has left the loaded history. */
export function quotedContext(context: string, thread: ReplyThread): HTMLElement {
  const ref = decodeReply(context);
  if (!ref) return selectionTagLine(context);
  const anchor = sourceAnchor(thread.events(), ref);
  return replyQuote(ref, anchor ? () => thread.show(anchor) : null, undefined, sourceImage(thread.events(), ref));
}
