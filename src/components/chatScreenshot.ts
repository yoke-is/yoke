import { selectedProject } from "../app";
import { PNG_URL } from "../base64";
import { openPopover } from "../drag/popover";
import { attachQuestionImage } from "../drag/questionImage";
import { contextBlock } from "../drag/selection";
import type { Project } from "../logic";
import { openViewer, type Viewed } from "./attachmentViewer";
import { markedAs } from "./modal";
import { pngViewerActions } from "./pngViewerActions";
import { toast } from "./toast";
import { stepFailed, type Step } from "./viewerSteps";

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

export function openChatScreenshot(project: Project, message: string, image: Viewed, opener: () => HTMLElement | null, step: Step | null = null): void {
  const display = (png: string) => {
    if (selectedProject()?.id !== project.id || !opener()?.isConnected) {
      if (step) stepFailed(step);
      return;
    }
    openViewer({ ...image, picture: png }, opener, pngViewerActions(image.name, (picture) => {
      const current = selectedProject();
      const anchor = opener();
      if (current?.id !== project.id || !anchor?.isConnected) return;
      // The room may have compressed the original to fit its message limit.
      const roomPicture = picture === png ? image.picture : undefined;
      const block = contextBlock([{ kind: "region", text: `${image.name} from msg-${message}` }], current.name, "screenshot");
      const popover = openPopover(current, anchor.getBoundingClientRect(), block, () => {
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", escape, true);
        opener()?.focus();
      }, (text) => attachQuestionImage(current, text, image.name, picture, roomPicture), "screenshot");
      markedAs(anchor, popover.el.querySelector<HTMLElement>(".sel-tag")!);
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
    }), step);
  };
  if (image.picture.startsWith(PNG_URL)) display(image.picture);
  else void asPng(image.picture).then(display).catch(() => {
    toast("Couldn't prepare the screenshot.");
    if (step) stepFailed(step);
  });
}
