import { Library } from "lucide";
import type { CanvasAdapter, CanvasEditor } from "../canvas/adapter";
import { connectionPauseReason } from "../stopSignal";
import { button, h } from "../dom";
import { iconButton } from "./icons";
import "./inlineSketch.css";
import { carry } from "../carry";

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
  disposed = false;
  busy = false;
  empty = true;
  /** Opening: its saved draft hasn't been read yet. */
  starting = false;
  private editor: CanvasEditor | null = null;
  private adapter: CanvasAdapter | null = null;
  private revision = 0;
  private attached: SketchDraft | null = null;
  private queue = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly id: string, readonly io: SketchIO) {
    const keep = button("Keep draft", () => {
      this.open = false;
      if (this.editor) this.persist(true);
      io.changed();
    }, "btn");
    this.root = h("section", { class: "inline-sketch", "aria-label": "Sketch feedback", "data-draft": "" },
      h("header", {}, h("strong", {}, "Sketch a change"), keep), this.host,
      h("label", {}, "Note ", this.note), h("footer", {}, this.status, h("span", { class: "sketch-actions" }, this.snapshot, this.attach)));
    this.attach.disabled = this.snapshot.disabled = this.note.disabled = true;
    this.note.addEventListener("input", () => { this.revision++; this.persist(); });
    void this.start();
  }

  private async start() {
    this.status.textContent = "Opening your sketch…";
    this.starting = true;
    try {
      const brought = carriedSketches.get(this.id);
      carriedSketches.delete(this.id);
      const saved = brought ?? await this.io.load();
      this.adapter = await this.io.adapter();
      if (this.disposed) return;
      this.note.value = saved?.note ?? "";
      this.editor = this.adapter.mount(this.host, saved?.scene ?? null, scene => {
        this.empty = scene.empty;
        this.revision++;
        this.attach.disabled = this.busy || scene.empty;
        this.snapshot.disabled = scene.empty;
        this.persist();
      });
      this.empty = !hasDrawing(saved);
      this.note.disabled = false;
      this.attach.disabled = this.snapshot.disabled = this.empty;
      this.status.textContent = saved && !this.io.seeded ? "Draft reopened from this Mac." : "Draft · not attached. Undo and Clear are in the canvas tools.";
      if (brought) this.persist(true);
    } catch {
      if (this.disposed) return;
      this.status.replaceChildren("Couldn't open the saved sketch. ", button("Retry", () => void this.start(), "btn"));
    } finally {
      this.starting = false;
    }
  }

  /** The drawing and note as they are now, or null before its canvas opened. */
  unsent(): SketchDraft | null { return this.editor ? this.draft() : null; }

  private draft(): SketchDraft { return { scene: this.editor!.toScene(), note: this.note.value }; }

  private persist(immediate = false) {
    clearTimeout(this.timer);
    if (!this.editor || this.disposed) return;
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
    if (!this.editor || !adapter || this.empty) return;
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

  destroy() {
    this.disposed = true;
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
/** Sketches a reload carried, by project, opened in place of the saved draft: a project closed when
 *  it was drawn couldn't save its latest strokes. */
const carriedSketches = new Map<string, SketchDraft>();
/** Sketches a reload carried while that project's sketch was open: each waits behind it, and is the
 *  draft its next sketch opens with. */
const heldSketches = new Map<string, SketchDraft>();
carry("sketch", () => {
  const out = [...carriedSketches].map(([id, d]) => ({ project: id, place: "sketch", key: id, text: JSON.stringify(d) }));
  for (const [id, d] of heldSketches) out.push({ project: id, place: "sketch", key: `${id}#held`, text: JSON.stringify(d) });
  for (const [id, sketch] of sketches) {
    const d = sketch.unsent();
    if (d && draftInProgress(d)) out.push({ project: id, place: "sketch", key: id, text: JSON.stringify(d) });
  }
  return out;
}, (items) => {
  // A sketch already open keeps its strokes, and so does one carried first; any other waits behind.
  for (const c of [...items].sort((a, b) => Number(a.key.endsWith("#held")) - Number(b.key.endsWith("#held")))) {
    if (!c.project) continue;
    const d = JSON.parse(c.text) as SketchDraft;
    if (sketches.has(c.project) || carriedSketches.has(c.project)) {
      if (!heldSketches.has(c.project)) heldSketches.set(c.project, d);
    } else carriedSketches.set(c.project, d);
  }
});
/** Whether a saved draft holds work to keep: strokes or a note. */
export function draftInProgress(draft: SketchDraft | null): boolean {
  return hasDrawing(draft) || !!draft?.note?.trim();
}

/** Whether `id`'s sketch holds work to keep: strokes, a note, an attach under way, or a canvas
 *  still opening, whose saved draft it hasn't read yet. */
export function sketchInProgress(id: string): boolean {
  // One a reload carried, waiting to open, is a sketch started too.
  if (carriedSketches.has(id) || heldSketches.has(id)) return true;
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
  if (!sketch) {
    const held = heldSketches.get(id);
    if (held && !carriedSketches.has(id)) {
      carriedSketches.set(id, held);
      heldSketches.delete(id);
    }
    sketch = new Sketch(id, io);
    sketches.set(id, sketch);
  }
  sketch.open = true;
  io.changed();
}
export function inlineSketch(id: string): HTMLElement | null { const sketch = sketches.get(id); return sketch?.open ? sketch.root : null; }
export function hasSketchDrafts(): boolean { return carriedSketches.size > 0 || heldSketches.size > 0 || [...sketches.values()].some(sketch => sketch.open || sketch.busy || !sketch.empty || !!sketch.note.value); }
export function dropSketches(keep: Set<string>) { for (const [id, sketch] of sketches) if (!keep.has(id)) { sketch.destroy(); sketches.delete(id); } }
