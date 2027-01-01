import { chat } from "../chat";
import { h } from "../dom";
import { hostOnlyMark } from "../imessageLogic";
import { read } from "../messageReads";
import { markdown } from "./markdownView";
import { stripMarkers } from "../thread";
import { AGENT_LINE } from "../epicDiscussionLogic";
import type { ReplyReference } from "../replyLogic";
import { messagePill } from "./messageReference";
import { messageImage } from "./messageImage";
import { iconButton } from "./icons";
import { X } from "lucide";
import "../reply.css";

/** `words` as a quote in a message draws them: its pictures by name and its page previews as text. */
function asQuoted(words: string, scope: string, project: string | null): Node[] {
  const quoted = words.split(/\r\n?|\n/).map((line) => `> ${line}`).join("\n");
  return markdown(quoted, undefined, undefined, scope, undefined, project).flatMap((block) => [...block.childNodes]);
}

/** A snapshot holds a message's words with only its quotes' `>` and its lists' marks left (`quoteText`), so
 *  anything else in it that looks like Markdown is what the message showed, and stays. */
function snapshotWords(text: string): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = [];
  let run: string[] = [];
  let quoted = false;
  const flush = () => {
    if (run.length) out.push(quoted ? h("blockquote", { class: "md-quote" }, ...snapshotWords(run.join("\n"))) : run.join("\n"));
    run = [];
  };
  for (const line of text.split("\n")) {
    const inner = /^>(?: |$)/.test(line);
    if (inner !== quoted) flush();
    quoted = inner;
    run.push(inner ? line.slice(2) : line);
  }
  flush();
  return out;
}

/** A compact snapshot whose link is resolved against the current thread when clicked. A quote of
 *  one image shows that `image` small, opening large on a click, and its words only if it can't.
 *  `words` is the message as it was written, drawn as the chat draws it; without it, the snapshot's. */
export function replyQuote(ref: ReplyReference, show: (() => void) | null, remove?: () => void, image?: { src: string; alt: string } | null, project: string | null = null, words: string | null = null): HTMLElement {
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
  const only = read(() => hostOnlyMark(chat.threads.get(project ?? ""), ref.id));
  const text = h("div", { class: "reply-quote-text", ...only }, ...(words?.trim() ? asQuoted(words, `quote:${ref.source}`, project) : snapshotWords(stripMarkers(ref.text))));
  if (!image) return h("blockquote", { class: "reply-quote", "data-reply-source": ref.source }, header, text);
  const media: HTMLElement = h("div", { class: "reply-quote-media", ...only }, messageImage(image.src, image.alt, project, undefined, ref.image, () => media.replaceWith(text)));
  return h("blockquote", { class: "reply-quote", "data-reply-source": ref.source }, header, media);
}

/** A quote of a message deleted since: whose it was, and that it is gone. */
export function deletedQuote(ref: ReplyReference): HTMLElement {
  const pill = messagePill(ref.id, () => {});
  pill.disabled = true;
  pill.title = "The original message was deleted";
  pill.setAttribute("aria-label", pill.title);
  return h("blockquote", { class: "reply-quote", "data-reply-source": ref.source },
    h("div", { class: "reply-quote-head ref-chip" }, h("span", {}, "RE: "), pill, h("span", { class: "reply-quote-from" }, ref.from)),
    h("div", { class: "reply-quote-text" }, "This message was deleted."));
}
