import { call } from "../app";
import { pngBase64 } from "../base64";
import type { ViewerActions } from "./attachmentViewer";
import { copyPng } from "./imageClipboard";

/** Copy the image itself, or save it where the person chooses in the file picker. */
export function pngViewerActions(name: string, chat: ViewerActions["chat"], requiresAnnotationToChat = false, video?: ViewerActions["video"]): ViewerActions {
  return {
    async copy(picture) { await copyPng(pngBase64(picture)); },
    async download(picture) {
      return (await call<string | null>("canvas_export", { name, png: pngBase64(picture) })) !== null;
    },
    chat,
    requiresAnnotationToChat,
    video,
  };
}
