// The toolbar on an image in a chat message: thumbs up, thumbs down, Copy, Download and Sketch. The
// thumbs and Sketch each answer with a reply quoting that image, so the thread keeps it and the agent gets it.
import { Check, ThumbsDown, ThumbsUp } from "lucide";
import { render } from "../app";
import { used } from "../called";
import { chat, sendMessage } from "../chat";
import { imageData, imageRef } from "../chatImages";
import { focusKeyed, h } from "../dom";
import { annotationScene, choiceText, chosenImage, hostOnlyScene, imageReactions, imageReference, REACTION_TEXT, type Reaction } from "../imageFeedbackLogic";
import { HOST_ONLY, hostOnlyMark } from "../imessageLogic";
import type { Project } from "../logic";
import { encodeReply } from "../replyLogic";
import { read } from "../messageReads";
import { TAKE_BACK_TEXT } from "../imageFeedbackLogic";
import { sourceAt } from "../replySources";
import { turns, type ChatEvent, type Turn } from "../thread";
import { roleIn, viewerIn } from "../role";
import { openThread } from "../threadOpen";
import { draw, moveSketch } from "./attachments";
import { currentChannel } from "./channelsPanel";
import { replyTo } from "./composer";
import { icon, iconButton, SketchPencilIcon } from "./icons";
import type { ImageTools } from "./messageImage";
import { pictureButtons } from "./pictureActions";

const NAMES: Record<Reaction, string> = { up: "thumbs up", down: "thumbs down" };

/** A thread's turns, folded once per thread update however many images it shows. */
const foldedTurns = new WeakMap<object, Turn[]>();
export function folded(events: ChatEvent[]): Turn[] {
  let all = foldedTurns.get(events);
  if (!all) foldedTurns.set(events, (all = turns(events)));
  return all;
}

/** The reaction and Choose buttons drawn for each image whose reply is being sent, by image. A redraw
 *  meanwhile makes new ones, which wait for the same send. They are marked rather than disabled:
 *  a disabled button drops the keyboard's focus. */
const sending = new Map<string, HTMLButtonElement[]>();

/** The toolbar for each image of the message at `key` (a turn id, or `turn#n` for a reply) in `p`'s thread.
 *  `panel`: drawn in the thread panel, where a message the chat behind it shows too has its own buttons. */
export function imageTools(p: Project, key: string, panel = false): ImageTools {
  return ({ src, alt, index, img }) => {
    const said = read(() => {
      const events = chat.threads.get(p.id) ?? [];
      const message = sourceAt(events, key);
      if (!message) return null;
      const ref = imageReference(message, index, alt);
      const all = folded(events);
      const latest = ref.option ? chosenImage(all, ref.id, viewerIn(p.id)) : null;
      return { ref, counts: imageReactions(all, ref.source, index, viewerIn(p.id)), chosen: latest?.source === ref.source && latest.image === index };
    });
    if (!said) return null;
    const { ref, counts, chosen } = said;
    const image = `${p.id}:${ref.source}:${index}`;
    // Read, so the message's other copy on the page is drawn again when the send starts and ends.
    const waits = read(() => sending.has(image));
    /** Send `text` as a reply quoting this image; `what` names it in the error a failed send shows. */
    const reply = async (text: string, what: string) => {
      if (sending.has(image)) return;
      sending.set(image, [...buttons]);
      buttons.forEach((b) => b.setAttribute("aria-disabled", "true"));
      let sent = false;
      try {
        sent = (await sendMessage(p, text, encodeReply(ref), false, text, [], true)) === true;
        if (sent) used("message_sent");
      } catch (e) {
        console.error(`${what} failed`, e);
      } finally {
        if (!sent && !chat.sendError.has(p.id)) chat.sendError.set(p.id, `Couldn't send your ${what}. Try again.`);
        sending.get(image)?.forEach((b) => b.removeAttribute("aria-disabled"));
        sending.delete(image);
        render();
      }
    };
    const react = (reaction: Reaction) => () => {
      if (counts.mine === reaction) void reply(TAKE_BACK_TEXT[reaction], "change");
      else void reply(REACTION_TEXT[reaction], "reaction");
    };
    const buttons = (["up", "down"] as Reaction[]).map((r) => {
      const b = iconButton(r === "up" ? ThumbsUp : ThumbsDown, r === "up" ? "Thumbs up" : "Thumbs down", react(r), "image-tool");
      if (counts.mine === r) b.title = `Take back your ${NAMES[r]}`;
      b.setAttribute("aria-pressed", String(counts.mine === r));
      if (waits) b.setAttribute("aria-disabled", "true");
      return focusKeyed(b, `image-${r}:${panel ? "thread" : "chat"}:${image}`);
    });
    // An image captioned as an option can be chosen: the reply names its letter and quotes this image.
    const option = ref.option;
    if (option) {
      const choose = iconButton(Check, `Choose option ${option}`, () => {
        if (!chosen) void reply(choiceText(option), "choice");
      }, "image-choose");
      choose.setAttribute("aria-pressed", String(chosen));
      if (waits) choose.setAttribute("aria-disabled", "true");
      buttons.unshift(focusKeyed(choose, `image-choose:${panel ? "thread" : "chat"}:${image}`));
    }
    sending.get(image)?.push(...buttons);
    // Attaching a drawing is the host's: a guest's window attaches nothing.
    const annotate = roleIn(p.id) === "host"
      ? iconButton(SketchPencilIcon, "Sketch", () => void annotateImage(p, ref, src, img), "image-tool")
      : null;
    const bar = h("div", { class: "image-tools", role: "toolbar", "aria-label": `${alt || "Image"}: feedback` }, ...buttons, ...pictureButtons(p.id, key, { src, name: alt, index }, "image-tool", panel ? "thread" : "chat"), annotate);
    const shown = (["up", "down"] as Reaction[]).filter((r) => counts[r] > 0);
    const badge = shown.length
      ? h(
          "span",
          { class: "image-reactions", role: "img", "aria-label": shown.map((r) => `${counts[r]} ${NAMES[r]}`).join(", ") },
          ...shown.flatMap((r) => [icon(r === "up" ? ThumbsUp : ThumbsDown, 14), h("span", {}, String(counts[r]))]),
        )
      : null;
    return h("div", { class: "image-feedback" }, bar, badge);
  };
}

/** Quote the image in the next reply and open it on the canvas to draw over. */
async function annotateImage(p: Project, ref: Parameters<typeof replyTo>[1], src: string, img: HTMLImageElement) {
  const channel = currentChannel(p.id);
  const hostOnly = HOST_ONLY in hostOnlyMark(chat.threads.get(p.id), ref.id);
  try {
    const data = imageRef(src) ? await imageData(src, p.id) : src;
    const size = img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : imageRef(src)?.size ?? await naturalSize(data);
    // Quoted only once the canvas opens on it: a sketch already under way keeps the composer as it was.
    const scene = annotationScene(data, size.width, size.height);
    if (!(await draw(p, hostOnly ? hostOnlyScene(scene) : scene, channel))) return;
    replyTo(p, ref, channel);
    // The quote is in the image's thread, so the sketch goes there with it.
    moveSketch(p.id, openThread(p.id)?.root ?? "");
    render();
  } catch (e) {
    chat.sendError.set(p.id, "Couldn't open that image to sketch on. Try again once it has loaded.");
    console.error("annotate failed", e);
    render();
  }
}

/** The picture's own size, read by decoding it, so the canvas keeps its shape. */
function naturalSize(data: string): Promise<{ width: number; height: number }> {
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const probe = new Image();
    // A picture with no size of its own (some SVGs) still opens, at a default shape.
    probe.onload = () => resolve(probe.naturalWidth ? { width: probe.naturalWidth, height: probe.naturalHeight } : { width: 800, height: 600 });
    probe.onerror = () => reject(new Error("unreadable image"));
    probe.src = data;
  });
}
