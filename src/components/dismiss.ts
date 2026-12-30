// How a dialog over the window is left: Escape, or a click outside its box. Either one asks first
// when leaving would lose something, such as words typed into it. Only the dialog on top answers.
import { confirmDialog } from "./confirmDialog";
import { topModal } from "./modal";

export interface Leaving {
  close: () => void;
  /** Whether closing now loses something; without it, whether the person typed something still there. */
  unsaved?: () => boolean;
  /** What to ask then, when it isn't about typed words. */
  question?: () => { title: string; detail: string; yes: string };
  /** Whether what was asked about is still open once the person answers; without it, whether this
   *  layer is still on the page. For a dialog whose redraws replace the layer. */
  stillOpen?: () => boolean;
  /** Closes something open inside the dialog, which Escape does before leaving it; true when it did. */
  inner?: () => boolean;
  /** Whether Escape belongs to something inside the dialog, such as a name being edited. */
  keepsEscape?: (target: Element) => boolean;
}

const TYPED = { title: "Discard what you typed?", detail: "Closing this now loses it.", yes: "Discard" };
const MARK = "data-dismissible";
const ways = new WeakMap<HTMLElement, Leaving>();

const BOXES = 'input, textarea, [contenteditable="true"]';
const isField = (t: EventTarget | null): t is HTMLElement =>
  t instanceof HTMLElement && t.matches(BOXES) && !(t instanceof HTMLInputElement && ["checkbox", "radio", "range", "file", "search"].includes(t.type));
const isBox = (t: HTMLElement): t is HTMLInputElement | HTMLTextAreaElement => t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;
const wordsIn = (field: HTMLElement) => (isBox(field) ? field.value : field.textContent ?? "");
/** What the person typed: what the field held before their first edit, and after their last. */
const typed = new WeakMap<HTMLElement, { before: string; after: string }>();
/** Forms that know better than their fields whether they hold unsaved words. */
const forms = new WeakMap<HTMLElement, () => boolean>();

/** Lets `form`, whose redraws replace its fields, say itself whether it holds unsaved words. */
export function holdsUnsaved<T extends HTMLElement>(form: T, unsaved: () => boolean): T {
  form.setAttribute("data-holds-unsaved", "");
  forms.set(form, unsaved);
  return form;
}

/** Marks a field whose words outlast the dialog, so closing it loses nothing. */
export function keptField<T extends HTMLElement>(field: T): T {
  field.setAttribute("data-kept", "");
  return field;
}

/** Whether the person typed words into `layer` that are still there. A field the code has filled
 *  or emptied since, as after a save, holds none of theirs. */
export function typedIn(layer: HTMLElement): boolean {
  if ([...layer.querySelectorAll<HTMLElement>("[data-holds-unsaved]")].some((form) => forms.get(form)?.())) return true;
  return [...layer.querySelectorAll<HTMLElement>(BOXES)].some((field) => {
    const words = typed.get(field);
    return !!words && wordsIn(field) === words.after && !!words.after.trim() && words.after !== words.before && !field.closest("[data-kept], [data-holds-unsaved]");
  });
}

/** Leave `layer`, asking first when that loses something. For a close button that should ask as
 *  Escape and a click outside do. */
export function leave(layer: HTMLElement) {
  const way = ways.get(layer)!;
  if (!(way.unsaved ? way.unsaved() : typedIn(layer))) return way.close();
  const at = document.activeElement;
  confirmDialog({
    ...(way.question?.() ?? TYPED),
    from: at instanceof HTMLElement && at !== document.body ? at : null,
    // It may have closed some other way while the question was up.
    act: () => { if (way.stillOpen ? way.stillOpen() : layer.isConnected) way.close(); },
  });
}

function escape(layer: HTMLElement) {
  if (!ways.get(layer)!.inner?.()) leave(layer);
}

/** Whether a press at `e` is outside the dialog's box: on the shade around it, or, for a native
 *  dialog, which is its own shade, past its edges. */
function outside(layer: HTMLElement, e: MouseEvent): boolean {
  if (e.target !== layer) return false;
  if (!(layer instanceof HTMLDialogElement)) return true;
  const box = layer.getBoundingClientRect();
  return e.clientX < box.left || e.clientX >= box.right || e.clientY < box.top || e.clientY >= box.bottom;
}

/** Whether Escape pressed at `target` is for `layer`, not something inside it or an Ask window over it. */
function escapes(layer: HTMLElement, target: EventTarget | null): boolean {
  return !(target instanceof Element) || !(target.closest(".yk-pop") || ways.get(layer)!.keepsEscape?.(target));
}

/** Make `layer` close on Escape and on a click outside: the shade around a dialog, or a native
 *  `<dialog>`. Call it once, when the layer is built. */
export function dismissible<T extends HTMLElement>(layer: T, way: Leaving): T {
  ways.set(layer, way);
  layer.setAttribute(MARK, "");
  // Text selected by dragging from the dialog out of it, or into it, isn't a click outside.
  let touchedInside = false;
  layer.addEventListener("pointerdown", (e) => { touchedInside = !outside(layer, e); });
  layer.addEventListener("pointerup", (e) => { touchedInside ||= !outside(layer, e); });
  layer.addEventListener("click", (e) => {
    const go = !touchedInside && outside(layer, e);
    touchedInside = false;
    if (go) leave(layer);
  });
  if (layer instanceof HTMLDialogElement) {
    // The browser gives a native dialog its keys. Taken here first: it closes one by itself on a
    // second Escape, whatever the cancel event is told.
    layer.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented || !escapes(layer, e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) escape(layer);
    });
    layer.addEventListener("cancel", (e) => {
      if (e.target !== layer) return;
      e.preventDefault();
      leave(layer);
    });
  }
  return layer;
}

function noteBefore(e: Event) {
  if (isField(e.target) && !typed.has(e.target)) typed.set(e.target, { before: wordsIn(e.target), after: wordsIn(e.target) });
}

function noteAfter(e: Event) {
  if (isField(e.target)) typed.set(e.target, { before: typed.get(e.target)?.before ?? (isBox(e.target) ? e.target.defaultValue : ""), after: wordsIn(e.target) });
}

function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
  const top = topModal();
  const layer = top?.closest<HTMLElement>(`[${MARK}]`);
  if (!layer || !ways.has(layer) || !escapes(layer, e.target)) return;
  // A native dialog takes the keys pressed inside it itself. One pressed outside, as when its focused
  // button was disabled, would close it whatever it says.
  if (layer instanceof HTMLDialogElement && (layer !== top || (e.target instanceof Node && layer.contains(e.target)))) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  // A held key leaves one dialog, not each one under it.
  if (!e.repeat) escape(layer);
}

/** Hears Escape on the window too, ahead of what listens there later: a sketch's search, once open,
 *  stops it before the document. Called after the person card and drag-to-chat, which may be over a dialog. */
export function installDismiss() {
  window.addEventListener("keydown", onKey, true);
}

// Listening from the start and in capture: before the window's own Escape, which would go on to
// close what is under the dialog. Code run without a page has nothing to listen to.
if (typeof document !== "undefined") {
  document.addEventListener("beforeinput", noteBefore, true);
  document.addEventListener("input", noteAfter, true);
  document.addEventListener("keydown", onKey, true);
}
