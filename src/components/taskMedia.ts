import { chat } from "../chat";
import { h } from "../dom";
import { hostOnlyMark } from "../imessageLogic";
import { pagePreview, type PageAccess } from "./pagePreview";
import type { TaskMedia } from "../taskMediaLogic";
import { messageImage } from "./messageImage";
import { messagePill } from "./messageReference";
import "../taskMedia.css";

/** All of a task's pictures in one labeled grid, using the shared image viewer. */
export function taskMediaGrid(images: TaskMedia[], project: string, access: PageAccess): HTMLElement | null {
  if (!images.length) return null;
  return h("section", { class: "task-media" }, h("h3", {}, "Media"), h("div", { class: "task-media-grid" }, ...images.map((image) => {
    const source = image.source?.message, show = access.show;
    const tile = image.kind === "page" ? pagePreview(image, access) : messageImage(image.src, image.alt, project, source && show ? () => {
      const pill = messagePill(source, show);
      if (image.source?.author) {
        pill.title += ` · From ${image.source.author}`;
        pill.setAttribute("aria-label", `${pill.textContent}. ${pill.title}`);
      }
      return pill;
    } : undefined);
    for (const mark in hostOnlyMark(chat.threads.get(project), source ?? "")) tile.setAttribute(mark, "");
    return tile;
  })));
}
