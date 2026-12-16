import { call } from "../app";
import { pngBase64 } from "../base64";
import type { ViewerActions } from "./attachmentViewer";

/** Copy the image itself, or save it where the person chooses in the file picker. */
export function pngViewerActions(name: string, chat: ViewerActions["chat"], requiresAnnotationToChat = false): ViewerActions {
  return {
    async copy(picture) {
      const bytes = Uint8Array.from(atob(pngBase64(picture)), (c) => c.charCodeAt(0));
      const image = new Blob([bytes], { type: "image/png" });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
    },
    async download(picture) {
      return (await call<string | null>("canvas_export", { name, png: pngBase64(picture) })) !== null;
    },
    chat,
    requiresAnnotationToChat,
  };
}
