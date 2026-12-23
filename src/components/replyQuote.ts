import { h } from "../dom";
import { stripMarkers } from "../thread";
import { AGENT_LINE } from "../epicDiscussionLogic";
import type { ReplyReference } from "../replyLogic";
import { messagePill } from "./messageReference";
import { messageImage } from "./messageImage";
import { iconButton } from "./icons";
import { X } from "lucide";
import "../reply.css";

/** A compact snapshot whose link is resolved against the current thread when clicked. A quote of
 *  one image shows that `image` small, opening large on a click, and its words only if it can't. */
export function replyQuote(ref: ReplyReference, show: (() => void) | null, remove?: () => void, image?: { src: string; alt: string } | null, project: string | null = null): HTMLElement {
  const pill = messagePill(ref.id, () => show?.());
  if (!show) {
    pill.disabled = true;
    pill.title = "The original message is not available in this thread";
    pill.setAttribute("aria-label", pill.title);
  }
  const header = h("div", { class: "reply-quote-head ref-chip" }, h("span", {}, "RE: "), pill, h("span", { class: "reply-quote-from" }, ref.from));
  if (show && ref.source.startsWith(AGENT_LINE)) {
    // As the Board says it: the log opens where it was left, not at the line.
    pill.title = "Show in the agent-to-agent chat log";
    pill.setAttribute("aria-label", `${pill.textContent}. ${pill.title}`);
  }
  if (!show) header.append(h("span", { class: "reply-quote-from" }, "Original unavailable"));
  if (remove) header.append(iconButton(X, "Cancel reply", remove, "reply-cancel"));
  const text = h("div", { class: "reply-quote-text" }, stripMarkers(ref.text));
  if (!image) return h("blockquote", { class: "reply-quote", "data-reply-source": ref.source }, header, text);
  const media: HTMLElement = h("div", { class: "reply-quote-media" }, messageImage(image.src, image.alt, project, undefined, ref.image, () => media.replaceWith(text)));
  return h("blockquote", { class: "reply-quote", "data-reply-source": ref.source }, header, media);
}
