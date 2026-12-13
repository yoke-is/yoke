// The canvas library sits behind this interface, so it can be swapped
// without touching the board. A scene is the library's own file text.

/** A scene to save: the file's text, and whether anything is drawn on it. */
export interface CanvasScene {
  text: string;
  empty: boolean;
}

export interface CanvasEditor {
  /** A PNG of what's drawn now, base64, for agents to look at; null when nothing is. */
  picture(): Promise<string | null>;
  destroy(): void;
}

export interface CanvasAdapter {
  /** Draw `initial` (null for a blank canvas) in `host`; `onChange` gets each edit, not cursor moves or selection. */
  mount(host: HTMLElement, initial: string | null, onChange: (scene: CanvasScene) => void): CanvasEditor;
  /** A small PNG of a saved scene, at most `size` px on its longer side. */
  preview(scene: string, size: number): Promise<Blob>;
}

/** Fonts and other files the editor fetches, served from the app itself (see vite.config.ts). */
export const ASSET_PATH = "/excalidraw/";

/** The editor and its framework are loaded the first time a canvas opens. */
export async function loadAdapter(): Promise<CanvasAdapter> {
  (window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = ASSET_PATH;
  return (await import("./excalidraw")).adapter;
}
