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
  /** What's drawn, as `.excalidraw` file text. */
  toScene(): string;
  /** Whether Escape pressed in the canvas has something of its own to end: a tool, an unfinished shape or
   *  text, or an open menu or popup. Something selected isn't: Escape leaves it selected. Without it, never. */
  takesEscape?(): boolean;
}

/** A canvas shared live with a room: this window's edits go out, others' come in. */
export interface CanvasLink {
  /** The elements and files of this window's edit. */
  edit(elements: readonly unknown[], files: Record<string, unknown>): void;
  /** `f` gets elements and files someone else changed; returns a function that stops it. */
  onRemote(f: (elements: unknown[], files: Record<string, unknown>) => void): () => void;
  /** Who else is on the canvas: this window's pointer goes out, others' come in. */
  presence?: CanvasPresence;
  /** A Viewer's canvas: it shows others' edits and takes none. */
  viewOnly?: boolean;
}

/** Someone else on a shared canvas, in the canvas's own coordinates. */
export interface CanvasPeer {
  id: string;
  name: string;
  x: number;
  y: number;
  /** The ids of the elements they have selected. */
  sel: string[];
}

export interface CanvasPresence {
  /** This window's pointer moved, or its selection changed. */
  move(x: number, y: number, sel: readonly string[]): void;
  /** The pointer left the canvas, or the window went to the background: the others take it down until it moves again. */
  away(): void;
  /** `f` hears who else is on the canvas, now and each time that changes; returns a function that stops it. */
  onPeers(f: (peers: CanvasPeer[]) => void): () => void;
}

export interface CanvasAdapter {
  /** Draw `initial` (null for a blank canvas) in `host`; `onChange` gets each edit, not cursor moves or selection.
   *  With `link`, edits are also shared and others' edits are drawn. */
  mount(host: HTMLElement, initial: string | null, onChange: (scene: CanvasScene) => void, link?: CanvasLink): CanvasEditor;
  /** A PNG of a scene's file text: at most `size` px on its longer side, else at full size. */
  preview(scene: string, size?: number): Promise<Blob>;
}

/** Whether Escape pressed at `at` belongs to the canvas in `host` or to one of its popups, which open
 *  outside it, rather than to the dialog around it. */
export function canvasKeepsEscape(host: HTMLElement, editor: CanvasEditor | null | undefined, at: Element): boolean {
  if (host.contains(at)) return !!editor?.takesEscape?.();
  return !!at.closest(".excalidraw-modal-container, .excalidraw-eye-dropper-container");
}

/** Fonts and other files the editor fetches, served from the app itself (see vite.config.ts). */
export const ASSET_PATH = "/excalidraw/";

/** The editor and its framework are loaded the first time a canvas opens. */
export async function loadAdapter(): Promise<CanvasAdapter> {
  (window as unknown as { EXCALIDRAW_ASSET_PATH: string }).EXCALIDRAW_ASSET_PATH = ASSET_PATH;
  return (await import("./excalidraw")).adapter;
}
