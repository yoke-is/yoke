import { Library, Maximize2, Minimize2, X } from "lucide";
import type { CanvasAdapter, CanvasEditor } from "../canvas/adapter";
import { connectionPauseReason } from "../stopSignal";
import { button, h } from "../dom";
import { confirmDialog } from "./confirmDialog";
import { icon, iconButton } from "./icons";
import "./inlineSketch.css";

export interface SketchDraft { scene: string; note: string }
export interface SketchIO {
  load(): Promise<SketchDraft | null>;
  save(draft: SketchDraft | null): Promise<unknown>;
  attach(draft: SketchDraft, png: Blob): Promise<void>;
  /** Put a picture of `draft` in the project's Library; it says how that went itself. */
  snapshot(draft: SketchDraft, png: () => Promise<Blob>): void;
  adapter(): Promise<CanvasAdapter>;
  changed(): void;
  running(): boolean;
  /** `load` gives a scene to start from (a picture to annotate), not a saved draft. */
  seeded?: boolean;
}

class Sketch {
  readonly host = h("div", { class: "inline-sketch-editor canvas-host" });
  readonly status = h("p", { role: "status" });
  readonly note = h("input", { "aria-label": "Sketch note", placeholder: "What should change?", maxlength: "1000" });
  readonly attach = button("Attach sketch", () => void this.publish(), "btn primary") as HTMLButtonElement;
  readonly snapshot = iconButton(Library, "Add snapshot to library", () => this.addSnapshot(), "sketch-snapshot");
  readonly root: HTMLElement;
  open = true;
  /** Drawn over the whole window instead of inline above the composer. */
  expanded = false;
  disposed = false;
  busy = false;
  /** Deleting its saved draft: no draft write starts meanwhile. */
  discarding = false;
  empty = true;
  /** Opening: its saved draft hasn't been read yet. */
  starting = false;
  private editor: CanvasEditor | null = null;
  private adapter: CanvasAdapter | null = null;
  private revision = 0;
  private attached: SketchDraft | null = null;
  private queue = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** While expanded, focus that lands behind the sketch comes back to it, so aria-modal stays true.
   *  What is drawn over it (the emergency-stop confirmation, the canvas's Export image, a picture's
   *  viewer) keeps its focus. */
  private readonly keepFocus = (e: FocusEvent) => {
    const target = e.target as Element;
    if (this.root.isConnected && !this.root.contains(target) && this.covers(target)) this.takeFocus();
  };
  /** Whether the expanded sketch is what shows where `target` is (or, when it is off the window, at
   *  the nearest edge): asked of the page, since overlays are drawn both above and below it. */
  private covers(target: Element): boolean {
    const r = target.getBoundingClientRect();
    const within = (at: number, size: number) => Math.min(Math.max(at, 0), size - 1);
    const shown = document.elementFromPoint(within(r.left + r.width / 2, innerWidth), within(r.top + r.height / 2, innerHeight));
    return !shown || this.root.contains(shown);
  }
  /** WebKit keeps a text box's caret when a button is focused, and typing then still goes into the
   *  box, so the caret goes too. */
  private takeFocus() {
    if (!this.root.contains(document.activeElement)) this.expander.focus();
    const caret = getSelection();
    if (caret?.anchorNode && !this.root.contains(caret.anchorNode)) caret.removeAllRanges();
  }
  private readonly expander = iconButton(Maximize2, "Expand sketch to the whole window", () => this.expand(!this.expanded), "btn sketch-expand");

  constructor(readonly id: string, readonly io: SketchIO) {
    const keep = button("Keep draft", () => {
      if (this.discarding) return;
      this.open = false;
      this.expand(false);
      if (this.editor) this.persist(true);
      io.changed();
    }, "btn");
    const discard: HTMLButtonElement = iconButton(X, "Discard sketch", () => {
      if (this.busy) return;
      if (this.editor && this.empty && !this.note.value.trim()) { void this.discard(); return; }
      confirmDialog({ title: "Discard this sketch?", detail: "Its drawing and note are deleted from this Mac.", yes: "Discard sketch", from: discard, act: () => void this.discard() });
    }, "sketch-discard");
    this.root = h("section", { class: "inline-sketch", "aria-label": "Sketch feedback", "data-draft": "" },
      h("header", {}, h("strong", {}, "Sketch a change"), h("span", { class: "inline-sketch-actions" }, this.expander, keep, discard)), this.host,
      h("label", {}, "Note ", this.note), h("footer", {}, this.status, h("span", { class: "sketch-actions" }, this.snapshot, this.attach)));
    this.attach.disabled = this.snapshot.disabled = this.note.disabled = true;
    this.note.addEventListener("input", () => { this.revision++; this.persist(); });
    // Escape on the drawing itself stays with the canvas, which cancels its tool or selection there.
    this.root.addEventListener("keydown", e => {
      if (e.key !== "Escape" || !this.expanded || e.isComposing || this.host.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      this.expand(false);
      this.expander.focus();
    });
    void this.start();
  }

  /** Same section and editor either way, so the drawing, note and draft carry over. */
  expand(on: boolean) {
    if (this.expanded === on) return;
    this.expanded = on;
    this.root.classList.toggle("expanded", on);
    if (on) document.addEventListener("focusin", this.keepFocus);
    else document.removeEventListener("focusin", this.keepFocus);
    // Over the whole window it is a modal view of its own; inline it is a section of the composer.
    if (on) { this.root.setAttribute("role", "dialog"); this.root.setAttribute("aria-modal", "true"); }
    else { this.root.removeAttribute("role"); this.root.removeAttribute("aria-modal"); }
    const label = on ? "Collapse sketch back above the message box" : "Expand sketch to the whole window";
    this.expander.replaceChildren(icon(on ? Minimize2 : Maximize2));
    this.expander.setAttribute("aria-label", label);
    this.expander.setAttribute("title", label);
    // WebKit doesn't focus a clicked button, so the message box may still have the focus.
    if (on) this.takeFocus();
  }

  private async start() {
    this.status.textContent = "Opening your sketch…";
    this.starting = true;
    try {
      const saved = await this.io.load();
      this.adapter = await this.io.adapter();
      if (this.disposed) return;
      this.note.value = saved?.note ?? "";
      this.editor = this.adapter.mount(this.host, saved?.scene ?? null, scene => {
        this.empty = scene.empty;
        this.revision++;
        this.attach.disabled = this.busy || scene.empty;
        this.snapshot.disabled = this.discarding || scene.empty;
        this.persist();
      });
      this.empty = !hasDrawing(saved);
      this.note.disabled = false;
      // A discard under way owns Attach, the snapshot button and the status until it ends.
      if (this.discarding) return;
      this.attach.disabled = this.snapshot.disabled = this.empty;
      this.status.textContent = saved && !this.io.seeded ? "Draft reopened from this Mac." : "Draft · not attached. Undo and Clear are in the canvas tools.";
    } catch {
      if (this.disposed) return;
      this.status.replaceChildren("Couldn't open the saved sketch. ", button("Retry", () => void this.start(), "btn"));
    } finally {
      this.starting = false;
    }
  }

  private draft(): SketchDraft { return { scene: this.editor!.toScene(), note: this.note.value }; }

  private persist(immediate = false) {
    clearTimeout(this.timer);
    if (!this.editor || this.disposed || this.discarding) return;
    this.status.textContent = "Keeping draft on this Mac…";
    const draft = this.draft();
    const at = this.revision;
    const save = () => {
      this.queue = this.queue.catch(() => {}).then(async () => {
        if (this.disposed) return;
        try {
          await this.io.save(draft);
          if (at === this.revision && !this.busy && this.status.textContent === "Keeping draft on this Mac…") this.status.textContent = "Draft kept on this Mac · not attached.";
        } catch {
          if (at === this.revision && this.status.textContent === "Keeping draft on this Mac…") this.status.textContent = "Couldn't keep this draft on disk. It is still here; try editing again after Resume.";
        }
      });
    };
    if (immediate) save(); else this.timer = setTimeout(save, 200);
  }

  /** The drawing as it is now, so strokes drawn while its picture is made aren't in it. */
  private addSnapshot() {
    const { adapter } = this;
    if (!this.editor || !adapter || this.empty || this.discarding) return;
    const draft = this.draft();
    this.io.snapshot(draft, () => adapter.preview(draft.scene));
  }

  private async publish() {
    if (!this.editor || !this.adapter || this.busy || this.empty) return;
    if (!this.io.running()) { this.status.textContent = connectionPauseReason("attaching"); return; }
    const draft = this.draft();
    const at = this.revision;
    this.persist(true);
    this.busy = true;
    this.attach.disabled = true;
    this.status.textContent = "Attaching this revision…";
    try {
      // Export the frozen scene, so later strokes cannot change just one half of the attachment.
      if (this.attached?.scene !== draft.scene || this.attached.note !== draft.note) {
        const png = await this.adapter.preview(draft.scene);
        if (this.disposed || !this.io.running()) throw new Error("stopped");
        await this.io.attach(draft, png);
        this.attached = draft;
      }
      if (!this.io.running()) throw new Error("stopped");
      if (this.revision === at) {
        this.queue = this.queue.catch(() => {}).then(async () => { if (this.revision === at) await this.io.save(null); });
        await this.queue;
      }
      if (this.revision === at) {
        this.destroy();
        sketches.delete(this.id);
        this.io.changed();
        return;
      }
      this.status.textContent = "Attached the revision you chose. Your later edits remain a draft.";
    } catch {
      this.queue = this.queue.catch(() => {});
      this.status.textContent = !this.io.running() ? (this.attached?.scene === draft.scene && this.attached.note === draft.note ? "Stopped. Sketch attached. Its saved draft remains here; Resume to finish." : connectionPauseReason("attaching")) : this.attached?.scene === draft.scene && this.attached.note === draft.note
        ? "Sketch attached. Couldn't clear its saved draft; retry to finish."
        : "Couldn't finish attaching. Your sketch remains here to retry.";
    } finally {
      this.busy = false;
      this.attach.disabled = this.empty;
    }
  }

  /** Delete the saved draft, after any write already queued, then close the sketch. When the
   *  delete fails the sketch stays open, so it never looks gone while its draft is still kept. */
  private async discard() {
    if (this.busy || this.disposed) return;
    clearTimeout(this.timer);
    this.busy = this.discarding = true;
    this.attach.disabled = this.snapshot.disabled = true;
    this.status.textContent = "Discarding this sketch…";
    try {
      this.queue = this.queue.catch(() => {}).then(async () => { await this.io.save(null); });
      await this.queue;
      this.destroy();
      sketches.delete(this.id);
      this.io.changed();
    } catch {
      this.queue = this.queue.catch(() => {});
      this.status.textContent = "Couldn't delete this sketch's saved draft. It is still here; try again.";
    } finally {
      this.busy = this.discarding = false;
      if (!this.disposed) {
        // From the sketch as it is now: its draft may have finished opening meanwhile.
        this.attach.disabled = this.snapshot.disabled = !this.editor || this.empty;
        // The draft stays, so save it as it is now: edits made just before the X, or while the
        // delete ran, were never written. The failure message stays; the save's own status
        // replaces only "Keeping draft…".
        if (this.editor) {
          const said = this.status.textContent;
          this.persist(true);
          this.status.textContent = said;
        }
      }
    }
  }

  destroy() {
    this.disposed = true;
    document.removeEventListener("focusin", this.keepFocus);
    clearTimeout(this.timer);
    this.editor?.destroy();
    this.root.remove();
  }
}

/** Whether `draft` has anything on its canvas. */
export function hasDrawing(draft: SketchDraft | null): boolean {
  return !!draft && !!JSON.parse(draft.scene).elements?.some((element: { isDeleted?: boolean }) => !element.isDeleted);
}

const sketches = new Map<string, Sketch>();
/** Whether a saved draft holds work to keep: strokes or a note. */
export function draftInProgress(draft: SketchDraft | null): boolean {
  return hasDrawing(draft) || !!draft?.note?.trim();
}

/** Whether `id`'s sketch holds work to keep: strokes, a note, an attach under way, or a canvas
 *  still opening, whose saved draft it hasn't read yet. */
export function sketchInProgress(id: string): boolean {
  const sketch = sketches.get(id);
  return !!sketch && (sketch.busy || sketch.starting || !sketch.empty || !!sketch.note.value.trim());
}

/** Close and forget `id`'s sketch, so the next one can start from something else. */
export function discardSketch(id: string) {
  sketches.get(id)?.destroy();
  sketches.delete(id);
}
export function openInlineSketch(id: string, io: SketchIO) {
  let sketch = sketches.get(id);
  if (!sketch) { sketch = new Sketch(id, io); sketches.set(id, sketch); }
  sketch.open = true;
  io.changed();
}
export function inlineSketch(id: string): HTMLElement | null { const sketch = sketches.get(id); return sketch?.open ? sketch.root : null; }
export function hasSketchDrafts(): boolean { return [...sketches.values()].some(sketch => sketch.open || sketch.busy || !sketch.empty || !!sketch.note.value); }
export function dropSketches(keep: Set<string>) { for (const [id, sketch] of sketches) if (!keep.has(id)) { sketch.destroy(); sketches.delete(id); } }
