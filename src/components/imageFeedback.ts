// The toolbar on an image in a chat message: thumbs up, thumbs down and Annotate. Each one
// answers with a reply quoting that image, so the thread keeps it and the agent gets it.
import { answererIn } from "../answerer";
import { ThumbsDown, ThumbsUp } from "lucide";
import { render } from "../app";
import { chat, sendMessage } from "../chat";
import { imageData, imageRef } from "../chatImages";
import { h } from "../dom";
import { annotationScene, imageReactions, imageReference, REACTION_TEXT, type Reaction } from "../imageFeedbackLogic";
import type { Project } from "../logic";
import { encodeReply } from "../replyLogic";
import { sourceAt } from "../replySources";
import { turns, type ChatEvent, type Turn } from "../thread";
import { roleIn, viewerIn } from "../role";
import { openThread } from "../threadOpen";
import { draw, moveSketch } from "./attachments";
import { currentChannel } from "./channelsPanel";
import { replyTo } from "./composer";
import { CanvasIcon, icon, iconButton } from "./icons";
import type { ImageTools } from "./messageImage";

const NAMES: Record<Reaction, string> = { up: "thumbs up", down: "thumbs down" };

/** A thread's turns, folded once per thread update however many images it shows. */
const foldedTurns = new WeakMap<object, Turn[]>();
function folded(events: ChatEvent[]): Turn[] {
  let all = foldedTurns.get(events);
  if (!all) foldedTurns.set(events, (all = turns(events)));
  return all;
}

/** The toolbar for each image of the message at `key` (a turn id, or `turn#n` for a reply) in `p`'s thread. */
export function imageTools(p: Project, key: string): ImageTools {
  return ({ src, alt, index, img }) => {
    const events = chat.threads.get(p.id) ?? [];
    const message = sourceAt(events, key, answererIn(p.id));
    if (!message) return null;
    const ref = imageReference(message, index, alt);
    const counts = imageReactions(folded(events), ref.source, index, viewerIn(p.id));
    let sending = false;
    const react = (reaction: Reaction) => async () => {
      if (sending || counts.mine === reaction) return;
      sending = true;
      buttons.forEach((b) => (b.disabled = true));
      let sent = false;
      try {
        sent = (await sendMessage(p, REACTION_TEXT[reaction], encodeReply(ref), false, REACTION_TEXT[reaction], [], true)) === true;
      } catch (e) {
        console.error("reaction failed", e);
      } finally {
        if (!sent && !chat.sendError.has(p.id)) chat.sendError.set(p.id, "Couldn't send your reaction. Try again.");
        sending = false;
        buttons.forEach((b) => (b.disabled = false));
        render();
      }
    };
    const buttons = (["up", "down"] as Reaction[]).map((r) => {
      const b = iconButton(r === "up" ? ThumbsUp : ThumbsDown, r === "up" ? "Thumbs up" : "Thumbs down", () => void react(r)(), "image-tool");
      b.setAttribute("aria-pressed", String(counts.mine === r));
      return b;
    });
    // Attaching a drawing is the host's: a guest's window attaches nothing.
    const annotate = roleIn(p.id) === "host"
      ? iconButton(CanvasIcon, "Annotate", () => void annotateImage(p, ref, src, img), "image-tool")
      : null;
    const bar = h("div", { class: "image-tools", role: "toolbar", "aria-label": `${alt || "Image"}: feedback` }, ...buttons, annotate);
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
  try {
    const data = imageRef(src) ? await imageData(src, p.id) : src;
    const size = img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : imageRef(src)?.size ?? await naturalSize(data);
    // Quoted only once the canvas opens on it: a sketch already under way keeps the composer as it was.
    if (!(await draw(p, annotationScene(data, size.width, size.height), channel))) return;
    replyTo(p, ref, channel);
    // The quote is in the image's thread, so the sketch goes there with it.
    moveSketch(p.id, openThread(p.id)?.root ?? "");
    render();
  } catch (e) {
    chat.sendError.set(p.id, "Couldn't open that image to annotate. Try again once it has loaded.");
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
