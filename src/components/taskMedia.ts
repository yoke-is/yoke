import { h } from "../dom";
import type { ChatImage } from "../taskMediaLogic";
import { messageImage } from "./messageImage";
import "../taskMedia.css";

/** All of a task's pictures in one labeled grid, using the shared image viewer. */
export function taskMediaGrid(images: ChatImage[]): HTMLElement | null {
  if (!images.length) return null;
  return h("section", { class: "task-media" }, h("h3", {}, "Media"), h("div", { class: "task-media-grid" }, ...images.map((image) => {
    const preview = messageImage(image.src, image.alt);
    if (image.alt) preview.append(h("span", { class: "media-caption" }, image.alt));
    return preview;
  })));
}
