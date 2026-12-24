// The canvas adapter for Excalidraw (MIT). It runs in its own React root,
// loaded only when a canvas opens.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { CaptureUpdateAction, Excalidraw, exportToBlob, MainMenu, reconcileElements, restore, restoreElements, serializeAsJSON } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { CanvasAdapter, CanvasPeer } from "./adapter";
import { merge, type El } from "./canvasSync";
import { darkNow, THEME_CHANGED } from "../theme";

type Elements = Parameters<typeof serializeAsJSON>[0];
type Files = Parameters<typeof serializeAsJSON>[2];
type Api = Parameters<NonNullable<Parameters<typeof Excalidraw>[0]["excalidrawAPI"]>>[0];

/** A PNG of the scene on its own background, as the editor shows it. */
function png(elements: Elements, appState: Partial<Parameters<typeof serializeAsJSON>[1]>, files: Files, maxWidthOrHeight?: number): Promise<Blob> {
  const drawn = elements.filter((e) => !e.isDeleted);
  return exportToBlob({ elements: drawn, appState: { ...appState, exportBackground: true, exportWithDarkMode: false }, files, mimeType: "image/png", maxWidthOrHeight, exportPadding: 16 });
}

/** What a save would change: element versions, image ids and the background. Cursor moves and selection leave it alone. */
function editKey(elements: Elements, files: Files, background: string): string {
  return `${background}|${elements.map((e) => `${e.id}:${e.version}`).join(",")}|${Object.keys(files).sort().join(",")}`;
}

/** What Escape would end in the editor, as text to compare; empty when there is nothing. */
function escapable(s: ReturnType<Api["getAppState"]>): string {
  return [
    s.activeTool.type !== "selection" && s.activeTool.type, s.newElement && "drawing", s.multiElement && "line",
    s.editingTextElement && "text", s.editingLinearElement && "points", s.croppingElementId && "crop",
    s.showHyperlinkPopup === "editor" && "link", s.contextMenu && "context menu", s.openMenu, s.openPopup, s.openDialog?.name, s.openSidebar?.name,
  ].filter(Boolean).join();
}

export const adapter: CanvasAdapter = {
  mount(host, initial, onChange, link) {
    const data = initial ? restore(JSON.parse(initial), null, null) : null;
    let last = data ? editKey(data.elements, data.files, data.appState.viewBackgroundColor) : editKey([], {}, "#ffffff");
    // The editor measures where it sits only on mount and window resizes; the board's panes move it without either.
    let api: Api | null = null;
    const refresh = () => api?.refresh();
    // What was open when Escape last came. If it is still open, the editor doesn't end that one on
    // Escape (a docked sidebar), so the next Escape isn't the editor's.
    let tried = "";
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && api) tried = escapable(api.getAppState());
    };
    host.addEventListener("keydown", onEscape, true);
    // Others' edits that came before the editor had loaded its first scene, which would draw over them.
    let early: { elements: unknown[]; files: Record<string, unknown> }[] = [];
    let loaded = false;
    const remote = (elements: unknown[], files: Record<string, unknown>) => {
      if (!api || !loaded) return void early.push({ elements, files });
      if (Object.keys(files).length) api.addFiles(Object.values(files) as Parameters<Api["addFiles"]>[0]);
      const view = api.getSceneElementsIncludingDeleted();
      type Remote = Parameters<typeof reconcileElements>[1];
      // Excalidraw's own merge: the same version rule, plus z-order and the element being edited here.
      // Restored first, as a loaded file is, so a field another peer left out gets its default.
      const restored = restoreElements(elements as Parameters<typeof restoreElements>[0], null) as unknown as Remote;
      const merged = reconcileElements(view, restored, api.getAppState());
      // Never on this window's undo stack: undo takes back only what was drawn here.
      api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
      // What this window holds that beats the document goes back into it, so every peer ends the same.
      const { writeBack } = merge(view as unknown as El[], elements as El[]);
      if (writeBack.length) link?.edit(writeBack, {});
    };
    const stopRemote = link?.onRemote(remote);
    // This window's pointer, in the canvas's coordinates, and what it has selected.
    let pointer: { x: number; y: number } | null = null;
    let selected: string[] = [];
    const presence = link?.presence;
    // Others' pointers and selections, drawn by the editor as collaborators.
    let peers: CanvasPeer[] = [];
    const drawPeers = () => {
      if (!api || !loaded) return;
      type Collaborators = NonNullable<Parameters<Api["updateScene"]>[0]["collaborators"]>;
      const collaborators = new Map(
        peers.map((p) => [
          p.id,
          { id: p.id, username: p.name, pointer: { x: p.x, y: p.y, tool: "pointer" as const }, selectedElementIds: Object.fromEntries(p.sel.map((s) => [s, true as const])) },
        ]),
      ) as unknown as Collaborators;
      api.updateScene({ collaborators, captureUpdate: CaptureUpdateAction.NEVER });
    };
    // Out of the canvas, or in another app: not shown where it last was.
    const away = () => {
      pointer = null;
      presence?.away();
    };
    if (presence) {
      host.addEventListener("pointerleave", away);
      window.addEventListener("blur", away);
    }
    const stopPeers = presence?.onPeers((p) => {
      peers = p;
      drawPeers();
    });
    const resized = new ResizeObserver(refresh);
    resized.observe(host);
    host.addEventListener("pointerenter", refresh);
    const root = createRoot(host);
    const draw = () => root.render(
      createElement(
        Excalidraw,
        {
          theme: darkNow() ? "dark" : "light",
          excalidrawAPI: (a) => (api = a as unknown as Api),
          initialData: data
            ? { elements: data.elements, appState: { viewBackgroundColor: data.appState.viewBackgroundColor }, files: data.files, scrollToContent: data.elements.length > 0 }
            : null,
          // A pasted video or page link stays a link: an embed would be an iframe the CSP refuses.
          validateEmbeddable: false,
          viewModeEnabled: !!link?.viewOnly,
          onPointerUpdate: presence
            ? ({ pointer: p }) => {
                pointer = { x: p.x, y: p.y };
                presence.move(p.x, p.y, selected);
              }
            : undefined,
          UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: false, toggleTheme: null } },
          onChange: (elements, appState, files) => {
            if (escapable(appState) !== tried) tried = "";
            if (!loaded && !appState.isLoading) {
              loaded = true;
              for (const r of early.splice(0)) remote(r.elements, r.files);
              drawPeers();
            }
            if (presence) {
              const sel = Object.keys(appState.selectedElementIds).filter((k) => appState.selectedElementIds[k]).sort();
              if (sel.join() !== selected.join()) {
                selected = sel;
                if (pointer) presence.move(pointer.x, pointer.y, selected);
              }
            }
            // While drawing a new element, Excalidraw can change its geometry without bumping its version.
            if (appState.newElement) return;
            const key = editKey(elements, files, appState.viewBackgroundColor);
            if (key === last) return;
            last = key;
            const text = serializeAsJSON(elements, appState, files, "local");
            onChange({ text, empty: !elements.some((e) => !e.isDeleted) });
            link?.edit(elements, files);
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
    draw();
    window.addEventListener(THEME_CHANGED, draw);
    // Text is measured in the hand-drawn face as it is typed: have it ready before the first word, not after.
    requestAnimationFrame(() => void document.fonts.load("20px Excalifont").catch(() => {}));
    return {
      toPng: () => (api ? png(api.getSceneElements(), api.getAppState(), api.getFiles()) : Promise.reject(new Error("The canvas isn't ready yet."))),
      toScene: () => {
        if (!api) throw new Error("The canvas isn't ready yet.");
        return serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), "local");
      },
      takesEscape: () => {
        const open = api ? escapable(api.getAppState()) : "";
        return !!open && open !== tried;
      },
      destroy: () => {
        host.removeEventListener("keydown", onEscape, true);
        window.removeEventListener(THEME_CHANGED, draw);
        stopRemote?.();
        stopPeers?.();
        host.removeEventListener("pointerleave", away);
        window.removeEventListener("blur", away);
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
