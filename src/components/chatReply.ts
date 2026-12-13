import { Reply } from "lucide";
import type { ChatEvent } from "../thread";
import { decodeReply, type ReplyReference } from "../replyLogic";
import { sourceAnchor, sourceAt } from "../replySources";
import { iconButton } from "./icons";
import { msgMenu } from "./msgMenu";
import { replyQuote } from "./replyQuote";
import { selectionTagLine } from "../drag/tag";

/** Callbacks keep the message controls usable in every project's thread. */
export interface ReplyThread {
  events: () => ChatEvent[];
  choose: (ref: ReplyReference) => void;
  show: (anchor: string) => void;
}

/** The two controls following Copy, in keyboard and visual order. */
export function replyActions(key: string, text: () => string | Promise<string>, thread: ReplyThread): HTMLElement[] {
  const reply = iconButton(Reply, "Reply to this message", () => {
    const ref = sourceAt(thread.events(), key);
    if (ref) thread.choose(ref);
  }, "message-reply");
  return [reply, msgMenu(text, { key, show: thread.show })];
}

/** Persisted quotes remain readable even when their source has left the loaded history. */
export function quotedContext(context: string, thread: ReplyThread): HTMLElement {
  const ref = decodeReply(context);
  if (!ref) return selectionTagLine(context);
  const anchor = sourceAnchor(thread.events(), ref);
  return replyQuote(ref, anchor ? () => thread.show(anchor) : null);
}
