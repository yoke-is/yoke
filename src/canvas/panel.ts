// A bead's canvas, open beside the board. It loads the scene from the project
// folder, draws it with the canvas adapter, and saves each edit back.
import "./canvas.css";
import { loadAdapter, type CanvasAdapter, type CanvasEditor } from "./adapter";
import { SaveQueue, type SaveState } from "./canvasLogic";

export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type Saved = "skipped" | "linked" | "updated";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

function message(e: unknown): string {
  return e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
}

export class CanvasPanel {
  readonly el: HTMLElement;
  private readonly host = h("div", { class: "canvas-host" });
  private readonly status = h("p", { class: "canvas-status", role: "status" }, "Saved in the project folder.");
  private readonly queue: SaveQueue;
  private editor: CanvasEditor | null = null;
  private closed = false;
  private closing: Promise<boolean> | null = null;
  /** A last save before the app or page goes away. */
  private readonly leaving = () => void this.queue.flush();

  constructor(
    readonly bead: string,
    private readonly projectId: string,
    private readonly call: Call,
    head: HTMLElement,
    /** The bead has the `canvas` label already. */
    private linked: boolean,
    /** A save linked the canvas from the bead. */
    private readonly onLinked: () => void = () => {},
    /** "Close without saving" after a final save failed. */
    private readonly onDiscard: () => void = () => {},
    private readonly adapter: () => Promise<CanvasAdapter> = loadAdapter,
  ) {
    this.queue = new SaveQueue((s) => this.save(s.text, s.empty), (s) => this.show(s));
    this.el = h("aside", { class: "canvas-panel", "aria-label": `Canvas for ${bead}` }, head, this.status, this.host);
    window.addEventListener("pagehide", this.leaving);
  }

  /** Load the scene and the editor. A scene that can't be read is never drawn, so it can't be saved over. */
  async start() {
    this.host.append(h("p", { class: "canvas-note" }, "Opening the canvas…"));
    try {
      const [adapter, scene] = await Promise.all([this.adapter(), this.call<string | null>("canvas_load", { id: this.projectId, bead: this.bead })]);
      if (this.closed) return;
      this.host.replaceChildren();
      this.editor = adapter.mount(this.host, scene, (s) => this.queue.push(s));
    } catch (e) {
      if (this.closed) return;
      this.host.replaceChildren(h("p", { class: "canvas-note error" }, `Couldn't open this canvas: ${message(e)}`));
    }
  }

  /** Save what's unsaved, then take the editor down. If that save fails the
   *  canvas stays open with the reason, unless `discard` says to drop it. */
  close(discard = false): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    this.closing ??= (async () => {
      await this.queue.flush();
      if (this.queue.unsaved && !discard) {
        const drop = h("button", { type: "button", class: "discard" }, "Close without saving");
        drop.addEventListener("click", () => this.onDiscard());
        this.status.append(" ", drop);
        this.closing = null;
        return false;
      }
      this.closed = true;
      window.removeEventListener("pagehide", this.leaving);
      this.editor?.destroy();
      this.editor = null;
      this.el.remove();
      return true;
    })();
    return this.closing;
  }

  private async save(scene: string, empty: boolean) {
    const saved = await this.call<Saved>("canvas_save", { id: this.projectId, bead: this.bead, scene, empty, linked: this.linked });
    if (saved === "linked") {
      this.linked = true;
      this.onLinked();
    }
  }

  private show(s: SaveState) {
    this.status.textContent = s.kind === "saving" ? "Saving…" : s.kind === "saved" ? "Saved in the project folder." : `Couldn't save: ${s.message}`;
    this.status.classList.toggle("error", s.kind === "failed");
  }
}
