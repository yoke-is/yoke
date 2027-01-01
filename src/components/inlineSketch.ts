import { Library, Maximize2, Minimize2, X } from "lucide";
import type { CanvasAdapter, CanvasEditor } from "../canvas/adapter";
import { connectionPauseReason } from "../stopSignal";
import { captionOf } from "../attachLogic";
import { button, h } from "../dom";
import { confirmDialog } from "./confirmDialog";
import { icon, iconButton } from "./icons";
import { SketchDmPicker } from "./sketchDmPicker";
import type { DmGroup, DmPerson } from "../sketchDm";
import "./inlineSketch.css";
import { Trash2 } from "lucide";

const ASK_NAME = "Name this sketch to save it as a draft.";

/** `name` is what the person called the sketch; drafts kept before sketches had names have none.
 *  `entry`: the history entry this draft was kept as, so keeping it again updates that one unless it is attached or removed. */
export interface SketchDraft { scene: string; note: string; name?: string; entry?: string }
/** A sketch kept in the project's history: a draft someone kept, or one they attached. One kept
 *  before sketches had names has no `note`: its `name` is the note it had. */
export interface SketchHistoryItem { id: string; name: string; note?: string; kind: "draft" | "attached"; at: number; thumb: string | null; channel?: string }
/** One taken out of the history, which has no picture to show. */
export type RemovedSketch = Omit<SketchHistoryItem, "thumb">;
export interface SketchHistory {
  list(): Promise<SketchHistoryItem[]>;
  /** Keep `scene` as entry `id`, or as a new one when `id` is null, attached or removed; `thumb` is a small PNG of it. */
  keep(keep: { id: string | null; name: string; note: string; kind: SketchHistoryItem["kind"]; scene: string; channel?: string }, thumb: Blob): Promise<{ id: string }>;
  scene(id: string): Promise<string>;
  /** Take an entry out; `restore` brings it back for a day. */
  remove(id: string): Promise<unknown>;
  restore(id: string): Promise<unknown>;
  /** The entries `restore` can still bring back, last removed first. */
  removed(): Promise<RemovedSketch[]>;
}
export interface SketchIO {
  load(): Promise<SketchDraft | null>;
  save(draft: SketchDraft | null): Promise<unknown>;
  attach(draft: SketchDraft, png: Blob): Promise<void>;
  /** Put a picture of `draft` in the project's Library; it says how that went itself. */
  snapshot(draft: SketchDraft, png: () => Promise<Blob>): void;
  adapter(): Promise<CanvasAdapter>;
  changed(): void;
  /** The sketch was attached and has closed: show where it went, and send it. */
  attached?(draft: SketchDraft): void;
  /** Who a sketch can go to as a direct message, and sending it to them. `send` throws a sentence
   *  that says who it didn't reach; `sent` follows once the sketch has closed. */
  dm?: { people(): DmPerson[]; groups(people: DmPerson[]): DmGroup[]; send(draft: SketchDraft, png: Blob, to: DmPerson[]): Promise<void>; sent(to: DmPerson[]): void };
  /** The channel it will attach to, as people read it; null while nobody knows. */
  place?(): string | null;
  /** What the note above the message box says went wrong: over the whole window the sketch covers it. */
  problem?(): string | null;
  /** The sketch has closed and nothing has the keyboard: put it where the person writes. */
  closed?(): void;
  running(): boolean;
  /** `load` gives a scene to start from (a picture to annotate), not a saved draft. */
  seeded?: boolean;
  /** Where kept and attached sketches are listed, to reopen one. */
  history?: SketchHistory;
  /** The channel the open sketch was drawn in; none when nobody knows. */
  channel?(): string | undefined;
  /** `item` has just taken the place of the sketch that was open; its draft is saved next. */
  reopened?(item: SketchHistoryItem): void;
}

/** The longer side of a history thumbnail, in pixels. */
const THUMB = 240;
const UNTITLED = "Untitled sketch";
/** A sketch's name for the line about a removed one, cut so that a long one doesn't take the drawing's room. */
const shortName = (name: string) => {
  const letters = [...name];
  return letters.length > 40 ? `${letters.slice(0, 39).join("").trimEnd()}…` : name;
};

/** What a kept sketch is called where it is listed: its name, else its note. */
const titleOf = (item: RemovedSketch) => item.name || item.note || UNTITLED;
/** Entry `item` as the draft it was kept from. */
const draftOf = (item: RemovedSketch, scene: string): SketchDraft =>
  item.note === undefined ? { scene, note: item.name, name: "" } : { scene, note: item.note, name: item.name };

class Sketch {
  readonly host = h("div", { class: "inline-sketch-editor canvas-host" });
  readonly status = h("p", { role: "status" });
  readonly note = h("input", { "aria-label": "Sketch note", placeholder: "What should change?", maxlength: "1000" });
  /** The panel's title: the sketch's name, edited in place (100 characters stay under the 400 bytes a draft keeps). */
  readonly name = h("input", { class: "inline-sketch-name", "aria-label": "Sketch name", placeholder: "Sketch a change", maxlength: "100", title: "Rename this sketch" });
  readonly attach = button("Send to chat", () => void this.publish(), "btn primary") as HTMLButtonElement;
  private readonly byDm: HTMLButtonElement = button("or Send as a DM", () => this.pickPeople(this.picker.el.hidden), "btn sketch-by-dm") as HTMLButtonElement;
  private readonly picker = new SketchDmPicker((to) => void this.publish(to), () => { this.pickPeople(false); this.byDm.focus(); });
  readonly snapshot = iconButton(Library, "Add snapshot to library", () => this.addSnapshot(), "sketch-snapshot");
  readonly root: HTMLElement;
  private readonly place = h("span", { class: "sketch-place" });
  private readonly problem = h("p", { class: "sketch-problem", role: "alert" });
  readonly history = h("div", { class: "sketch-history", role: "list", "aria-label": "Your sketches" });
  /** What was removed from the history last, with its Undo, or why a Remove or an Undo failed. */
  readonly removed = h("p", { class: "sketch-history-removed", "aria-live": "polite" });
  open = true;
  /** Drawn over the whole window, as it opens, instead of inline above the composer. */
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
  /** Who `attached` went to: member ids for a DM, "" for the chat. */
  private wentTo = "";
  /** The history entry this sketch is a draft of; null until it's kept, or once it's attached. One
   *  the person removed stays here: Undo brings it back, and keeping makes a new entry instead. */
  private entry: string | null = null;
  private keeping: Promise<unknown> = Promise.resolve();
  /** Counts reads of the history, so an older answer never redraws a removed sketch. */
  private listing = 0;
  /** The history as last read, with each Remove and Undo since: a list that can't be read again
   *  stays as it is known. */
  private items: SketchHistoryItem[] = [];
  /** What Undo can bring back, last removed first. */
  private gone: RemovedSketch[] = [];
  /** Entries with a Remove or an Undo under way: another press of the same button does nothing. */
  private readonly changing = new Set<string>();
  /** Why the last Remove or Undo didn't go through, until the next one. */
  private failure = "";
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
      h("header", {}, h("span", { class: "sketch-title" }, this.name, this.place), h("span", { class: "inline-sketch-actions" }, this.expander, keep, discard)), this.problem, this.host,
      h("label", {}, "Note ", this.note), h("footer", {}, this.status, h("span", { class: "sketch-actions" }, this.snapshot, this.attach, this.io.dm ? this.byDm : null)), this.picker.el, this.history);
    this.byDm.setAttribute("aria-expanded", "false");
    this.history.hidden = true;
    this.root.append(this.removed);
    this.removed.hidden = true;
    this.canSend(false);
    this.snapshot.disabled = this.note.disabled = this.name.disabled = true;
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
    this.resized.observe(this.host);
    void this.start();
  }

  private readonly resized = new ResizeObserver(() => this.placeToast());
  /** Tell inlineSketch.css how far the drawing's bottom edge is from the window's, for the toast: what
   *  is under it (the note, a footer that may wrap, kept sketches, a removed one) varies. */
  private placeToast() {
    if (this.expanded) document.body.style.setProperty("--sketch-floor", `${Math.round(innerHeight - this.host.getBoundingClientRect().bottom)}px`);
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
    this.keep();
    this.leave();
  }

  /** Close it with its drawing kept, to go on with later. Named or not: the Chat tab closes it this way too. */
  keep() {
    if (this.discarding) return;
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

  /** Say where Attach takes the sketch, and what went wrong outside it. On every draw: a channel can be renamed or go. */
  refresh() {
    const place = this.io.place?.();
    // Only when it changed, so a screen reader doesn't read the same words again.
    const put = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };
    put(this.place, place ? `for ${place}` : "");
    put(this.problem, this.io.problem?.() ?? "");
    if (!this.picker.el.hidden && this.io.dm) {
      const people = this.io.dm.people();
      this.picker.show(people, this.io.dm.groups(people));
    }
  }

  private pickPeople(on: boolean) {
    this.picker.el.hidden = !on;
    this.byDm.setAttribute("aria-expanded", String(on));
    this.refresh();
    this.placeToast();
    if (on) this.picker.focus();
  }

  /** Whether the sketch can go anywhere now: to the chat or as a DM. */
  private canSend(on: boolean) {
    this.attach.disabled = !on;
    this.picker.block(!on);
  }

  /** Closing took the focus with it, unless the person has moved it elsewhere. */
  private leave() {
    const at = document.activeElement;
    if (!at || at === document.body || this.root.contains(at)) this.io.closed?.();
  }

  /** Over the whole window, the keyboard with it once it is drawn: opening it leaves the focus on what it covers. */
  openFull() {
    this.expand(true);
    requestAnimationFrame(() => { if (this.expanded && this.root.isConnected) this.takeFocus(); });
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
    this.placeToast();
  }

  private async start() {
    this.status.textContent = "Opening your sketch…";
    this.starting = true;
    try {
      const saved = await this.io.load();
      this.adapter = await this.io.adapter();
      if (this.disposed) return;
      this.refresh();
      this.note.value = saved?.note ?? "";
      this.name.value = saved?.name ?? "";
      // A draft read from disk may hold edits newer than its history entry: it isn't counted as kept.
      this.entry = (!this.io.seeded && saved?.entry) || null;
      this.mount(saved?.scene ?? null);
      this.empty = !hasDrawing(saved);
      this.note.disabled = this.name.disabled = false;
      // A discard under way owns Attach, the snapshot button and the status until it ends.
      if (this.discarding) return;
      this.canSend(!this.empty);
      this.snapshot.disabled = this.empty;
      this.status.textContent = saved && !this.io.seeded ? "Draft reopened from this Mac." : "Draft · not sent. Undo and Clear are in the canvas tools.";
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
      this.canSend(!this.busy && !scene.empty);
      this.snapshot.disabled = this.discarding || scene.empty;
      this.persist();
    });
  }

  private draft(): SketchDraft {
    return { scene: this.editor!.toScene(), note: this.note.value, name: this.name.value, ...(this.entry ? { entry: this.entry } : {}) };
  }

  /** Draw the project's kept and attached sketches under the panel, each a button that reopens it,
   *  and under them the last one removed. `next`: where focus goes when the button pressed went
   *  with its sketch. */
  private async showHistory(next?: () => HTMLElement | null | undefined) {
    const history = this.io.history;
    if (!history || this.disposed) return;
    const turn = ++this.listing;
    const [listed, gone] = await Promise.all([history.list().catch(() => null), history.removed().catch(() => null)]);
    if (this.disposed || turn !== this.listing) return;
    if (Array.isArray(listed)) this.items = listed;
    if (Array.isArray(gone)) this.gone = gone;
    const { items } = this;
    this.history.replaceChildren(...items.map(item => {
      const name = titleOf(item);
      const kind = item.kind === "attached" ? "Attached" : "Draft";
      const open = button([
        item.thumb ? h("img", { src: item.thumb, alt: "" }) : h("span", { class: "sketch-history-blank" }),
        h("span", { class: "sketch-history-name" }, name),
        h("span", { class: "sketch-history-kind" }, kind),
      ], () => void this.reopen(item), "sketch-history-item");
      open.title = `${name} · ${kind}`;
      open.setAttribute("aria-label", `Open ${kind.toLowerCase()} sketch ${name}`);
      if (item.id === this.entry) open.setAttribute("aria-current", "true");
      const remove = iconButton(Trash2, `Remove sketch ${name}`, () => void this.remove(item), "sketch-history-remove");
      return h("div", { role: "listitem", class: "sketch-history-entry", "data-entry": item.id }, open, remove);
    }));
    this.showRemoved();
    // Shown while focus moves: it can't go into a hidden row, as after Undo of the only sketch.
    this.history.hidden = false;
    if (!document.activeElement || document.activeElement === document.body) next?.()?.focus();
    this.history.hidden = items.length === 0;
    // The button pressed to open a sketch was drawn again, and its focus went with it.
    if (this.expanded && (!document.activeElement || document.activeElement === document.body)) this.takeFocus();
  }

  /** Keep `draft` in the history as `kind`: as entry `id`, else as this sketch's own entry once the
   *  keeps before it finish (so a second Keep updates the entry the first one made). */
  private remember(kind: SketchHistoryItem["kind"], draft: SketchDraft, id?: string | null): Promise<boolean> {
    // Read now: by the time the keeps before it finish, another sketch can be open.
    const channel = this.io.channel?.();
    const keeping = this.keeping.then(async () => {
      const history = this.io.history;
      if (!history || !this.adapter) return false;
      const entry = id === undefined ? this.entry : id;
      try {
        const thumb = await this.adapter.preview(draft.scene, THUMB);
        const kept = await history.keep({ id: entry, name: draft.name?.trim() ?? "", note: draft.note.trim(), kind, scene: draft.scene, channel }, thumb);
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
      // A Remove under way may be about to say this drawing is the one removed.
      await this.keeping;
      // A draft read from disk whose entry was removed: what the entry held tells whether it changed.
      // One opened from an attached sketch names no entry, so any removed one of its title may be it.
      const open = this.draft();
      const title = open.name?.trim() || open.note.trim();
      const removed = this.kept ? [] : this.gone.filter(gone => this.entry ? gone.id === this.entry : gone.kind === "attached" && (gone.name || gone.note || "") === title);
      for (const item of removed) {
        const scene = await history.scene(item.id).catch(() => null);
        if (this.disposed) return false;
        const held = scene && draftOf(item, scene);
        if (held && !this.kept && unchanged(this.draft(), held)) this.kept = held;
      }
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
    // Removed, or being removed, since it was pressed.
    if (this.changing.has(item.id) || !this.items.some(kept => kept.id === item.id)) return;
    clearTimeout(this.timer);
    this.editor.destroy();
    this.host.replaceChildren();
    // An attached sketch stays as it was sent: editing it again makes a new draft.
    this.entry = item.kind === "draft" ? item.id : null;
    this.attached = null;
    this.kept = draftOf(item, scene);
    this.note.value = this.kept.note;
    this.name.value = this.kept.name ?? "";
    this.mount(scene);
    this.empty = !hasDrawing(this.kept);
    this.canSend(!this.empty);
    this.snapshot.disabled = this.empty;
    this.revision++;
    this.io.reopened?.(item);
    this.refresh();
    this.persist(true, { ...this.kept, ...(this.entry ? { entry: this.entry } : {}) });
    void this.showHistory();
  }

  /** Say why the last change failed, if it did, and which sketch was removed last, with its Undo. */
  private showRemoved() {
    const last = this.gone[0];
    const said = [this.failure, last && `Removed ${shortName(titleOf(last))}. You can undo this for a day.`].filter(Boolean).join(" ");
    this.removed.replaceChildren(said, ...(last ? [" ", button("Undo", () => void this.restore(last.id), "link sketch-history-undo")] : []));
    this.removed.hidden = !said;
  }

  private rows() {
    return [...this.history.querySelectorAll<HTMLElement>("[data-entry]")];
  }

  /** Take `item` out of the history, after any keep already under way. What is open in the editor
   *  stays there. Opening another sketch doesn't keep it again unless it changed since it was
   *  kept: the person has just removed that drawing. */
  private async remove(item: SketchHistoryItem) {
    const history = this.io.history;
    if (!history) return;
    const at = this.rows().findIndex(row => row.dataset.entry === item.id);
    await this.change(item.id, async () => {
      await history.remove(item.id);
      this.items = this.items.filter(kept => kept.id !== item.id);
      this.gone = [item, ...this.gone];
    }, `Couldn't remove ${shortName(titleOf(item))}`, () => {
      const rows = this.rows();
      return (rows[Math.min(at, rows.length - 1)] ?? this.removed).querySelector<HTMLElement>(".sketch-history-remove, .sketch-history-undo");
    });
  }

  private async restore(id: string) {
    const history = this.io.history;
    if (!history) return;
    await this.change(id, async () => {
      await history.restore(id);
      const back = this.gone.find(item => item.id === id);
      this.gone = this.gone.filter(item => item !== back);
      if (back) this.items = [...this.items, { thumb: null, ...back }].sort((a, b) => b.at - a.at);
    }, "Couldn't bring that sketch back",
      () => (this.rows().find(row => row.dataset.entry === id) ?? this.removed).querySelector<HTMLElement>("button"));
  }

  /** Make one change to entry `id` in turn with the keeps, then draw the history again. */
  private async change(id: string, make: () => Promise<unknown>, failed: string, next: () => HTMLElement | null) {
    if (this.changing.has(id)) return;
    this.changing.add(id);
    const changing = this.keeping.then(async () => {
      try {
        await make();
        this.failure = "";
      } catch (e) {
        this.failure = `${failed}: ${(e as { message?: string }).message ?? String(e)}`;
      }
      await this.showHistory(next);
      this.changing.delete(id);
    });
    this.keeping = changing;
    await changing;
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
          if (at === this.revision && !this.busy && this.status.textContent === "Keeping draft on this Mac…") this.status.textContent = "Draft kept on this Mac · not sent.";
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

  /** Put the sketch in the chat, or send it to `people` as a DM. */
  private async publish(people?: DmPerson[]) {
    if (!this.editor || !this.adapter || this.busy || this.empty) return;
    if (!this.io.running()) { this.status.textContent = connectionPauseReason(people ? "sending" : "attaching"); return; }
    const draft = this.draft();
    const at = this.revision;
    const to = people?.map(x => x.id).sort().join() ?? "";
    /** This revision already went there: only closing the sketch is left. */
    const went = () => this.wentTo === to && this.isAttached(draft);
    this.persist(true);
    this.busy = true;
    this.canSend(false);
    this.status.textContent = people ? "Sending this revision…" : "Attaching this revision…";
    try {
      // Export the frozen scene, so later strokes cannot change just one half of the attachment.
      if (!went()) {
        const png = await this.adapter.preview(draft.scene);
        if (this.disposed || !this.io.running()) throw new Error("stopped");
        await (people ? this.io.dm!.send(draft, png, people) : this.io.attach(draft, png));
        this.attached = draft;
        this.wentTo = to;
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
        if (people) this.io.dm!.sent(people);
        else this.io.attached?.(draft);
        this.leave();
        return;
      }
      this.status.textContent = `${people ? "The revision you chose is on its way." : "The revision you chose is in the message box, not sent."} Your later edits remain a draft.`;
    } catch (e) {
      this.queue = this.queue.catch(() => {});
      const done = people ? "Sketch on its way" : "Sketch attached";
      this.status.textContent = !this.io.running() ? (went() ? `Stopped. ${done}. Its saved draft remains here; Resume to finish.` : people && e instanceof Error && e.message !== "stopped" ? e.message : connectionPauseReason(people ? "sending" : "attaching")) : went()
        ? `${done}. Couldn't clear its saved draft; retry to finish.`
        : people && e instanceof Error ? e.message : "Couldn't finish attaching. Your sketch remains here to retry.";
    } finally {
      this.busy = false;
      this.canSend(!this.empty);
    }
  }

  /** Delete the saved draft, after any write already queued, then close the sketch. When the
   *  delete fails the sketch stays open, so it never looks gone while its draft is still kept. */
  private async discard() {
    if (this.busy || this.disposed) return;
    clearTimeout(this.timer);
    this.busy = this.discarding = true;
    this.canSend(false);
    this.snapshot.disabled = true;
    this.status.textContent = "Discarding this sketch…";
    try {
      this.queue = this.queue.catch(() => {}).then(async () => { await this.io.save(null); });
      await this.queue;
      this.destroy();
      sketches.delete(this.id);
      this.io.changed();
      this.leave();
    } catch {
      this.queue = this.queue.catch(() => {});
      this.status.textContent = "Couldn't delete this sketch's saved draft. It is still here; try again.";
    } finally {
      this.busy = this.discarding = false;
      if (!this.disposed) {
        // From the sketch as it is now: its draft may have finished opening meanwhile.
        this.snapshot.disabled = !this.editor || this.empty;
        this.canSend(!this.snapshot.disabled);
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
    this.resized.disconnect();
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

/** The name and note of the attached sketch drawn as `scene` and listed as `title`, or as a sent
 *  message captions it. Its history entry tells them apart; without one, `title` is its note. Known
 *  limit: one drawing attached twice under one name opens with the later note. */
export async function namedAs(history: SketchHistory, title: string, scene: string): Promise<{ name: string; note: string }> {
  const lists = await Promise.all([history.list().catch(() => null), history.removed().catch(() => null)]);
  for (const item of lists.flatMap((list): RemovedSketch[] => list ?? [])) {
    if (item.kind !== "attached" || !item.name || captionOf(item.name) !== captionOf(title)) continue;
    const { note, name = "" } = draftOf(item, scene);
    const held = await history.scene(item.id).catch(() => null);
    if (held && unchanged({ scene, note, name }, { scene: held, note, name })) return { name, note };
  }
  return { name: "", note: title };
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
  sketch.openFull();
}
export function inlineSketch(id: string): HTMLElement | null { const sketch = sketches.get(id); if (!sketch?.open) return null; sketch.refresh(); return sketch.root; }
/** Close `id`'s open sketch as its Save as draft button does, named or not. */
export function keepInlineSketch(id: string) { const sketch = sketches.get(id); if (sketch?.open) sketch.keep(); }
export function hasSketchDrafts(): boolean { return [...sketches.values()].some(sketch => sketch.open || sketch.busy || !sketch.empty || !!sketch.note.value || !!sketch.name.value); }
export function dropSketches(keep: Set<string>) { for (const [id, sketch] of sketches) if (!keep.has(id)) { sketch.destroy(); sketches.delete(id); } }
