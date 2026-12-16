import { call, selectedProject } from "../app";
import { withAttachments, type Attachment } from "../attachLogic";
import { openPopover } from "../drag/popover";
import { contextBlock } from "../drag/selection";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import { openViewer, type Viewed } from "./attachmentViewer";
import { pngViewerActions } from "./pngViewerActions";
import { toast } from "./toast";

const PNG = "data:image/png;base64,";

/** Room delivery can re-encode a kept screenshot. The shared viewer saves and copies PNG. */
async function asPng(picture: string): Promise<string> {
  const image = new Image();
  image.src = picture;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Couldn't convert the screenshot.");
  context.drawImage(image, 0, 0);
  return canvas.toDataURL("image/png");
}

async function withScreenshot(project: Project, text: string, image: Viewed, png: string): Promise<string> {
  // The room can shrink an image to fit its message limit. Reuse those bytes in invited Chat.
  if (isGuestIn(project.id)) return `${text}\n\n![Screenshot](${image.picture})`;
  const path = await call<string>("drawing_save", { png: png.slice(PNG.length) });
  const file = await call<Attachment>("chat_attach", { id: project.id, path });
  return withAttachments(text, [{ ...file, name: image.name }]);
}

export function openChatScreenshot(project: Project, message: string, image: Viewed, opener: () => HTMLElement | null): void {
  const display = (png: string) => {
    if (selectedProject()?.id !== project.id || !opener()?.isConnected) return;
    openViewer({ ...image, picture: png }, opener, pngViewerActions(png, image.name, () => {
      const current = selectedProject();
      const anchor = opener();
      if (current?.id !== project.id || !anchor?.isConnected) return;
      const block = contextBlock([{ kind: "region", text: `${image.name} from msg-${message}` }], current.name, "screenshot");
      const popover = openPopover(current, anchor.getBoundingClientRect(), block, () => {
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", escape, true);
        opener()?.focus();
      }, (text) => withScreenshot(current, text, image, png));
      const outside = (event: PointerEvent) => {
        if (event.target instanceof Node && !popover.el.contains(event.target)) void popover.close();
      };
      const escape = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        void popover.close();
      };
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", escape, true);
    }));
  };
  if (image.picture.startsWith(PNG)) display(image.picture);
  else void asPng(image.picture).then(display).catch(() => toast("Couldn't prepare the screenshot."));
}
