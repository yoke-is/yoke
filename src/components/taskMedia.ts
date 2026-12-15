import { h } from "../dom";
import { pagePreview, type PageAccess } from "./pagePreview";
import type { TaskMedia } from "../taskMediaLogic";
import { messageImage } from "./messageImage";
import "../taskMedia.css";

/** All of a task's pictures in one labeled grid, using the shared image viewer. */
export function taskMediaGrid(images: TaskMedia[], access: PageAccess): HTMLElement | null {
  if (!images.length) return null;
  return h("section", { class: "task-media" }, h("h3", {}, "Media"), h("div", { class: "task-media-grid" }, ...images.map((image) => {
    if (image.kind === "page") return pagePreview(image, access);
    const preview = messageImage(image.src, image.alt);
    if (image.source?.message && access.show) {
      const source = h("button", {type:"button",class:"btn media-source"}, image.source.author ? `From ${image.source.author}` : "Show source");
      source.addEventListener("click", () => access.show?.(image.source!.message!));preview.append(source);
    }
    return preview;
  })));
}
