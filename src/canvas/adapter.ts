// The canvas library sits behind this interface, so it can be swapped
// without touching the board. A scene is the library's own file text.

/** A scene to save: the file's text, and whether anything is drawn on it. */
export interface CanvasScene {
  text: string;
  empty: boolean;
}

export interface CanvasEditor {
  destroy(): void;
  /** What's drawn, as a PNG. */
  toPng(): Promise<Blob>;
}

/** A canvas shared live with a room: this window's edits go out, others' come in. */
export interface CanvasLink {
  /** The elements and files of this window's edit. */
  edit(elements: readonly unknown[], files: Record<string, unknown>): void;
  /** `f` gets elements and files someone else changed; returns a function that stops it. */
  onRemote(f: (elements: unknown[], files: Record<string, unknown>) => void): () => void;
}

export interface CanvasAdapter {
  /** Draw `initial` (null for a blank canvas) in `host`; `onChange` gets each edit, not cursor moves or selection.
   *  With `link`, edits are also shared and others' edits are drawn. */
  mount(host: HTMLElement, initial: string | null, onChange: (scene: CanvasScene) => void, link?: CanvasLink): CanvasEditor;
  /** A PNG of a scene's file text: at most `size` px on its longer side, else at full size. */
  preview(scene: string, size?: number): Promise<Blob>;
}

/** Fonts and other files the editor fetches, served from the app itself (see vite.config.ts). */
export const ASSET_PATH = "/excalidraw/";

/** The editor and its framework are loaded the first time a canvas opens. */
export async function loadAdapter(): Promise<CanvasAdapter> {
  (window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = ASSET_PATH;
  return (await import("./excalidraw")).adapter;
}
