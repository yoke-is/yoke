import { embeddedPicture } from "../attachLogic";
import { focusKeyed } from "../dom";
import { messageImage } from "./messageImage";

/** The words of a message waiting for the host's Approve as its sender wrote them, with each
 *  picture it carries drawn in its place. `scope` names the message where it is drawn, so a redraw
 *  keeps the keyboard's place on a picture. */
export function heldWords(text: string, project: string, scope: string): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = [];
  let words: string[] = [];
  let pictures = 0;
  const flush = () => {
    // The blank lines around a picture only set it apart in the text.
    const said = words.join("\n");
    if (said.trim()) out.push(pictures ? said.trim() : said.trimEnd());
    words = [];
  };
  const lines = text.split("\n");
  if (!lines.some((line) => embeddedPicture(line))) return [text];
  for (const line of lines) {
    const picture = embeddedPicture(line);
    if (!picture) {
      words.push(line);
      continue;
    }
    flush();
    const media = messageImage(picture.src, picture.alt, project, undefined, ++pictures);
    const open = media.querySelector("button");
    if (open) focusKeyed(open, `held-picture:${scope}:${pictures}`);
    out.push(media);
  }
  flush();
  return out;
}
