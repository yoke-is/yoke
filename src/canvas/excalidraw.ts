// The canvas adapter for Excalidraw (MIT). It runs in its own React root,
// loaded only when a canvas opens.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Excalidraw, exportToBlob, MainMenu, restore, serializeAsJSON } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { CanvasAdapter } from "./adapter";

type Elements = Parameters<typeof serializeAsJSON>[0];
type Files = Parameters<typeof serializeAsJSON>[2];
type Api = { refresh(): void; getSceneElements(): Elements; getAppState(): Parameters<typeof serializeAsJSON>[1]; getFiles(): Files };

/** A PNG of the scene on its own background, as the editor shows it. */
function png(elements: Elements, appState: Partial<Parameters<typeof serializeAsJSON>[1]>, files: Files, maxWidthOrHeight?: number): Promise<Blob> {
  const drawn = elements.filter((e) => !e.isDeleted);
  return exportToBlob({ elements: drawn, appState: { ...appState, exportBackground: true, exportWithDarkMode: false }, files, mimeType: "image/png", maxWidthOrHeight, exportPadding: 16 });
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** What a save would change: element versions, image ids and the background. Cursor moves and selection leave it alone. */
function editKey(elements: Elements, files: Files, background: string): string {
  return `${background}|${elements.map((e) => `${e.id}:${e.version}`).join(",")}|${Object.keys(files).sort().join(",")}`;
}

export const adapter: CanvasAdapter = {
  mount(host, initial, onChange) {
    const data = initial ? restore(JSON.parse(initial), null, null) : null;
    let last = data ? editKey(data.elements, data.files, data.appState.viewBackgroundColor) : editKey([], {}, "#ffffff");
    // The editor measures where it sits only on mount and window resizes; the board's panes move it without either.
    let api: Api | null = null;
    const refresh = () => api?.refresh();
    const resized = new ResizeObserver(refresh);
    resized.observe(host);
    host.addEventListener("pointerenter", refresh);
    const root = createRoot(host);
    root.render(
      createElement(
        Excalidraw,
        {
          excalidrawAPI: (a) => (api = a as unknown as Api),
          initialData: data
            ? { elements: data.elements, appState: { viewBackgroundColor: data.appState.viewBackgroundColor }, files: data.files, scrollToContent: data.elements.length > 0 }
            : null,
          // A pasted video or page link stays a link: an embed would be an iframe the CSP refuses.
          validateEmbeddable: false,
          UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: false, toggleTheme: null } },
          onChange: (elements, appState, files) => {
            const key = editKey(elements, files, appState.viewBackgroundColor);
            if (key === last) return;
            last = key;
            const text = serializeAsJSON(elements, appState, files, "local");
            onChange({ text, empty: !elements.some((e) => !e.isDeleted) });
          },
        },
        createElement(
          MainMenu,
          null,
          createElement(MainMenu.DefaultItems.SaveAsImage),
          createElement(MainMenu.DefaultItems.ChangeCanvasBackground),
          createElement(MainMenu.DefaultItems.ClearCanvas),
        ),
      ),
    );
    // Text is measured in the hand-drawn face as it is typed: have it ready before the first word, not after.
    requestAnimationFrame(() => void document.fonts.load("20px Excalifont").catch(() => {}));
    return {
      picture: async () => {
        const a = api;
        if (!a || !a.getSceneElements().some((e) => !e.isDeleted)) return null;
        return base64(await png(a.getSceneElements(), a.getAppState(), a.getFiles()));
      },
      destroy: () => {
        resized.disconnect();
        host.removeEventListener("pointerenter", refresh);
        root.unmount();
      },
    };
  },
  preview(scene, size) {
    const data = restore(JSON.parse(scene), null, null);
    return png(data.elements, { viewBackgroundColor: data.appState.viewBackgroundColor }, data.files, size);
  },
};
