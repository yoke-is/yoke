import { call } from "../app";
import type { ViewerActions } from "./attachmentViewer";
import { copyPng, PNG_URL } from "./imageClipboard";

/** Copy the image itself, or save it where the person chooses in the file picker. */
export function pngViewerActions(picture: string, name: string, chat?: () => void): ViewerActions {
  if (!picture.startsWith(PNG_URL) || picture.length === PNG_URL.length) throw new Error("The picture isn't a PNG.");
  const png = picture.slice(PNG_URL.length);
  return {
    async copy() { await copyPng(png); },
    async download() {
      return (await call<string | null>("canvas_export", { name, png })) !== null;
    },
    chat,
  };
}
