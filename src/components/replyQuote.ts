import { h } from "../dom";
import type { ReplyReference } from "../replyLogic";
import { messagePill } from "./messageReference";
import { iconButton } from "./icons";
import { X } from "lucide";
import "../reply.css";

/** A compact snapshot whose link is resolved against the current thread when clicked. */
export function replyQuote(ref: ReplyReference, show: (() => void) | null, remove?: () => void): HTMLElement {
  const pill = messagePill(ref.id, () => show?.());
  if (!show) {
    pill.disabled = true;
    pill.title = "The original message is not available in this thread";
    pill.setAttribute("aria-label", pill.title);
  }
  const header = h("div", { class: "reply-quote-head ref-chip" }, h("span", {}, "RE: "), pill, h("span", { class: "reply-quote-from" }, ref.from));
  if (!show) header.append(h("span", { class: "reply-quote-from" }, "Original unavailable"));
  if (remove) header.append(iconButton(X, "Cancel reply", remove, "reply-cancel"));
  return h("blockquote", { class: "reply-quote", "data-reply-source": ref.source }, header, h("div", { class: "reply-quote-text" }, ref.text));
}
