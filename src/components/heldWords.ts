import { embeddedPicture } from "../attachLogic";
import { focusKeyed, h } from "../dom";
import { closesCodeFence, codeFenceMarker, parseMarkdown } from "../markdown";
import { stripMarkers } from "../thread";
import { messageImage } from "./messageImage";

/** The words of a message waiting for the host's Approve as its sender wrote them, with each
 *  picture it carries drawn in its place. One in a code fence stays words, as it will for the
 *  agent. `scope` names the message where it is drawn, so a redraw keeps the keyboard's place on
 *  a picture. */
export function heldWords(text: string, project: string, scope: string): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = [];
  let words: string[] = [];
  let pictures = 0;
  let fence: string | undefined;
  // The blank lines around a picture only set it apart in the text.
  const flush = () => {
    const said = words.join("\n").replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
    if (said) out.push(said);
    words = [];
  };
  for (const line of text.split("\n")) {
    const picture = fence ? null : embeddedPicture(line);
    if (!picture) {
      if (!fence) fence = codeFenceMarker(line);
      else if (closesCodeFence(line, fence)) fence = undefined;
      words.push(line);
      continue;
    }
    flush();
    const media = messageImage(picture.src, picture.alt, project, undefined, ++pictures);
    const open = media.querySelector("button");
    if (open) focusKeyed(open, `held-picture:${scope}:${pictures}`);
    out.push(media);
  }
  if (!pictures) return [text];
  flush();
  return out;
}

/** The pictures the chat draws in a message, small and side by side, for a place that shows only
 *  some of its words; null for none. `scope` is as in {@link heldWords}. */
export function messagePictures(text: string, project: string, scope: string): HTMLElement | null {
  const drawn = parseMarkdown(stripMarkers(text)).flatMap((b) => (b.kind === "image" ? [b] : [])).map((b, i) => {
    const media = messageImage(b.src, b.alt, project, undefined, i + 1);
    focusKeyed(media.querySelector("button")!, `picture:${scope}:${i}`);
    return media;
  });
  return drawn.length ? h("div", { class: "inbox-pictures" }, ...drawn) : null;
}
