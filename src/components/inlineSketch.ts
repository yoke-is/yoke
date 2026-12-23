import { Library, Maximize2, Minimize2, X } from "lucide";
import type { CanvasAdapter, CanvasEditor } from "../canvas/adapter";
import { connectionPauseReason } from "../stopSignal";
import { button, h } from "../dom";
import { confirmDialog } from "./confirmDialog";
import { icon, iconButton } from "./icons";
import "./inlineSketch.css";

const ASK_NAME = "Name this sketch to save it as a draft.";

/** `name` is what the person called the sketch; drafts kept before sketches had names have none.
 *  `entry`: the history entry this draft was kept as, so keeping it again updates that one unless it is attached. */
export interface SketchDraft { scene: string; note: string; name?: string; entry?: string }
/** A sketch kept in the project's history: a draft someone kept, or one they attached. One kept
 *  before sketches had names has no `note`: its `name` is the note it had. */
export interface SketchHistoryItem { id: string; name: string; note?: string; kind: "draft" | "attached"; at: number; thumb: string | null }
export interface SketchHistory {
  list(): Promise<SketchHistoryItem[]>;
  /** Keep `scene` as entry `id`, or as a new one when `id` is null or attached; `thumb` is a small PNG of it. */
  keep(keep: { id: string | null; name: string; note: string; kind: SketchHistoryItem["kind"]; scene: string }, thumb: Blob): Promise<{ id: string }>;
  scene(id: string): Promise<string>;
}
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
  /** Where kept and attached sketches are listed, to reopen one. */
  history?: SketchHistory;
  /** One of them has just taken the place of the sketch that was open; its draft is saved next. */
  reopened?(): void;
}

/** The longer side of a history thumbnail, in pixels. */
const THUMB = 240;
const UNTITLED = "Untitled sketch";

class Sketch {
  readonly host = h("div", { class: "inline-sketch-editor canvas-host" });
  readonly status = h("p", { role: "status" });
  readonly note = h("input", { "aria-label": "Sketch note", placeholder: "What should change?", maxlength: "1000" });
  /** The panel's title: the sketch's name, edited in place (100 characters stay under the 400 bytes a draft keeps). */
  readonly name = h("input", { class: "inline-sketch-name", "aria-label": "Sketch name", placeholder: "Sketch a change", maxlength: "100", title: "Rename this sketch" });
  readonly attach = button("Attach sketch", () => void this.publish(), "btn primary") as HTMLButtonElement;
  readonly snapshot = iconButton(Library, "Add snapshot to library", () => this.addSnapshot(), "sketch-snapshot");
  readonly root: HTMLElement;
  readonly history = h("div", { class: "sketch-history", role: "list", "aria-label": "Your sketches" });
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
  /** The history entry this sketch is a draft of; null until it's kept, or once it's attached. */
  private entry: string | null = null;
  private keeping: Promise<unknown> = Promise.resolve();
  /** What the editor held when it was last opened from or kept in the history: switching away
   *  from it unchanged keeps nothing. */
  private kept: SketchDraft | null = null;
  private queue = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Save as draft was pressed on an unnamed sketch: Enter in the name finishes saving. */
  private naming = false;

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
    const keep = button("Save as draft", () => this.saveAsDraft(), "btn inline-sketch-save");
    const discard: HTMLButtonElement = iconButton(X, "Discard sketch", () => {
      if (this.busy) return;
      if (this.editor && this.empty && !this.note.value.trim() && !this.name.value.trim()) { void this.discard(); return; }
      // Discard deletes the working draft; a copy kept in the history, as a draft or attached, stays.
      // Said even when none is known of: the history may not have been read, or a keep may be under way.
      const detail = "Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.";
      confirmDialog({ title: "Discard this sketch?", detail, yes: "Discard sketch", from: discard, act: () => void this.discard() });
    }, "sketch-discard");
    this.root = h("section", { class: "inline-sketch", "aria-label": "Sketch feedback", "data-draft": "" },
      h("header", {}, this.name, h("span", { class: "inline-sketch-actions" }, this.expander, keep, discard)), this.host,
      h("label", {}, "Note ", this.note), h("footer", {}, this.status, h("span", { class: "sketch-actions" }, this.snapshot, this.attach)), this.history);
    this.history.hidden = true;
    this.attach.disabled = this.snapshot.disabled = this.note.disabled = this.name.disabled = true;
    this.note.addEventListener("input", () => { this.revision++; this.persist(); });
    this.name.addEventListener("input", () => {
      this.root.classList.toggle("naming", this.naming && !this.name.value.trim());
      this.revision++;
      this.persist();
    });
    // Leaving the title without saving lets Enter go back to ending a rename.
    this.name.addEventListener("blur", () => {
      this.naming = false;
      this.root.classList.remove("naming");
      if (this.status.textContent === ASK_NAME) this.status.textContent = "";
    });
    this.name.addEventListener("keydown", e => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      if (this.naming) this.saveAsDraft(); else this.name.blur();
    });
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

  /** Saving a draft takes a name: an unnamed sketch with strokes or a note asks for one in its title
   *  first. An untouched sketch, or a canvas still opening or that couldn't open, has nothing to keep,
   *  so it just hides. */
  private saveAsDraft() {
    if (this.discarding) return;
    if (this.editor && !this.name.value.trim() && (!this.empty || this.note.value.trim())) {
      this.naming = true;
      this.root.classList.add("naming");
      this.status.textContent = ASK_NAME;
      this.name.focus();
      return;
    }
    this.naming = false;
    this.root.classList.remove("naming");
    this.open = false;
    this.expand(false);
    if (this.editor) {
      const draft = this.draft();
      this.persist(true);
      if (draftInProgress(draft)) void this.remember("draft", draft);
    }
    this.io.changed();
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
      this.name.value = saved?.name ?? "";
      // A draft read from disk may hold edits newer than its history entry: it isn't counted as kept.
      this.entry = (!this.io.seeded && saved?.entry) || null;
      this.mount(saved?.scene ?? null);
      this.empty = !hasDrawing(saved);
      this.note.disabled = this.name.disabled = false;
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
    void this.showHistory();
  }

  /** Whether `draft` is the revision already attached, its name included. */
  private isAttached(draft: SketchDraft) {
    return this.attached?.scene === draft.scene && this.attached.note === draft.note && this.attached.name === draft.name;
  }

  private mount(scene: string | null) {
    this.editor = this.adapter!.mount(this.host, scene, scene => {
      this.empty = scene.empty;
      this.revision++;
      this.attach.disabled = this.busy || scene.empty;
      this.snapshot.disabled = this.discarding || scene.empty;
      this.persist();
    });
  }

  private draft(): SketchDraft {
    return { scene: this.editor!.toScene(), note: this.note.value, name: this.name.value, ...(this.entry ? { entry: this.entry } : {}) };
  }

  /** Draw the project's kept and attached sketches under the panel, each a button that reopens it. */
  private async showHistory() {
    const history = this.io.history;
    if (!history || this.disposed) return;
    let items: SketchHistoryItem[];
    try {
      items = await history.list();
    } catch {
      return;
    }
    if (this.disposed || !Array.isArray(items)) return;
    this.history.replaceChildren(...items.map(item => {
      const name = item.name || item.note || UNTITLED;
      const kind = item.kind === "attached" ? "Attached" : "Draft";
      const open = button([
        item.thumb ? h("img", { src: item.thumb, alt: "" }) : h("span", { class: "sketch-history-blank" }),
        h("span", { class: "sketch-history-name" }, name),
        h("span", { class: "sketch-history-kind" }, kind),
      ], () => void this.reopen(item), "sketch-history-item");
      open.title = `${name} · ${kind}`;
      open.setAttribute("aria-label", `Open ${kind.toLowerCase()} sketch ${name}`);
      if (item.id === this.entry) open.setAttribute("aria-current", "true");
      return h("div", { role: "listitem" }, open);
    }));
    this.history.hidden = items.length === 0;
    // The button pressed to open a sketch was drawn again, and its focus went with it.
    if (this.expanded && (!document.activeElement || document.activeElement === document.body)) this.takeFocus();
  }

  /** Keep `draft` in the history as `kind`: as entry `id`, else as this sketch's own entry once the
   *  keeps before it finish (so a second Keep updates the entry the first one made). */
  private remember(kind: SketchHistoryItem["kind"], draft: SketchDraft, id?: string | null): Promise<boolean> {
    const keeping = this.keeping.then(async () => {
      const history = this.io.history;
      if (!history || !this.adapter) return false;
      const entry = id === undefined ? this.entry : id;
      try {
        const thumb = await this.adapter.preview(draft.scene, THUMB);
        const kept = await history.keep({ id: entry, name: draft.name?.trim() ?? "", note: draft.note.trim(), kind, scene: draft.scene }, thumb);
        if (kind === "draft" && !this.disposed && this.entry === entry) {
          this.entry = kept.id;
          this.kept = draft;
          this.persist(true);
        }
        void this.showHistory();
        return true;
      } catch {
        if (!this.disposed) this.status.textContent = "Couldn't add this sketch to your sketches on this Mac.";
        return false;
      }
    });
    this.keeping = keeping;
    return keeping;
  }

  /** Open `item` here to keep editing it, after keeping what's drawn now as a draft. */
  private async reopen(item: SketchHistoryItem) {
    const history = this.io.history;
    if (!history || !this.editor || this.busy || this.starting) return;
    if (item.kind === "draft" && item.id === this.entry) return;
    // Keep what's drawn now, and again if it changed while that was being kept or the sketch read.
    const keepCurrent = async () => {
      const current = this.draft();
      return !draftInProgress(current) || unchanged(current, this.kept) || await this.remember("draft", current);
    };
    if (!(await keepCurrent())) return;
    let scene: string;
    try {
      scene = await history.scene(item.id);
    } catch (e) {
      this.status.textContent = `Couldn't open that sketch: ${(e as { message?: string }).message ?? String(e)}`;
      return;
    }
    // Keep until a keep finishes with nothing drawn during it; someone still drawing stays put.
    for (let round = 0; ; round++) {
      if (this.disposed || this.busy) return;
      const now = this.draft();
      if (!draftInProgress(now) || unchanged(now, this.kept)) break;
      if (round === 3 || !(await keepCurrent())) return;
    }
    clearTimeout(this.timer);
    this.editor.destroy();
    this.host.replaceChildren();
    // An attached sketch stays as it was sent: editing it again makes a new draft.
    this.entry = item.kind === "draft" ? item.id : null;
    this.attached = null;
    this.kept = item.note === undefined ? { scene, note: item.name, name: "" } : { scene, note: item.note, name: item.name };
    this.note.value = this.kept.note;
    this.name.value = this.kept.name ?? "";
    this.mount(scene);
    this.empty = !hasDrawing(this.kept);
    this.attach.disabled = this.snapshot.disabled = this.empty;
    this.revision++;
    this.io.reopened?.();
    this.persist(true, { ...this.kept, ...(this.entry ? { entry: this.entry } : {}) });
    void this.showHistory();
  }

  /** `given`: the draft to keep, for an editor that has just mounted and can't be read yet. */
  private persist(immediate = false, given?: SketchDraft) {
    clearTimeout(this.timer);
    if (!this.editor || this.disposed || this.discarding) return;
    this.status.textContent = "Keeping draft on this Mac…";
    const draft = given ?? this.draft();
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
      if (!this.isAttached(draft)) {
        const png = await this.adapter.preview(draft.scene);
        if (this.disposed || !this.io.running()) throw new Error("stopped");
        await this.io.attach(draft, png);
        this.attached = draft;
        // The draft it was kept as is now the attached sketch; later edits start a new draft.
        const entry = this.entry;
        this.entry = null;
        void this.remember("attached", draft, entry);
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
      this.status.textContent = !this.io.running() ? (this.isAttached(draft) ? "Stopped. Sketch attached. Its saved draft remains here; Resume to finish." : connectionPauseReason("attaching")) : this.isAttached(draft)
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

/** Whether `draft` holds the same drawing, note and name as `kept`. The editor writes a scene out again
 *  when it opens one, so this compares the drawn elements' ids and versions, not the text. */
function unchanged(draft: SketchDraft, kept: SketchDraft | null): boolean {
  if (!kept || draft.note.trim() !== kept.note.trim() || (draft.name ?? "").trim() !== (kept.name ?? "").trim()) return false;
  const drawn = (scene: string) => JSON.stringify((JSON.parse(scene).elements ?? [])
    .filter((e: { isDeleted?: boolean }) => !e.isDeleted)
    .map((e: { id?: string; version?: number }) => [e.id, e.version ?? 0]));
  try { return drawn(draft.scene) === drawn(kept.scene); } catch { return false; }
}

/** Whether `draft` has anything on its canvas. */
export function hasDrawing(draft: SketchDraft | null): boolean {
  return !!draft && !!JSON.parse(draft.scene).elements?.some((element: { isDeleted?: boolean }) => !element.isDeleted);
}

const sketches = new Map<string, Sketch>();
/** Whether a saved draft holds work to keep: strokes, a note or a name. */
export function draftInProgress(draft: SketchDraft | null): boolean {
  return hasDrawing(draft) || !!draft?.note?.trim() || !!draft?.name?.trim();
}

/** Whether `id`'s sketch holds work to keep: strokes, a note, a name, an attach under way, or a canvas
 *  still opening, whose saved draft it hasn't read yet. */
export function sketchInProgress(id: string): boolean {
  const sketch = sketches.get(id);
  return !!sketch && (sketch.busy || sketch.starting || !sketch.empty || !!sketch.note.value.trim() || !!sketch.name.value.trim());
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
export function hasSketchDrafts(): boolean { return [...sketches.values()].some(sketch => sketch.open || sketch.busy || !sketch.empty || !!sketch.note.value || !!sketch.name.value); }
export function dropSketches(keep: Set<string>) { for (const [id, sketch] of sketches) if (!keep.has(id)) { sketch.destroy(); sketches.delete(id); } }
