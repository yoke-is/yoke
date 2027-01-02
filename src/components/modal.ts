// What every full-window overlay needs to be modal: the dialog role, aria-modal (which the
// command palette and shortcuts check before opening over it), Tab and Shift-Tab kept inside,
// Escape, and focus given back on close. Only the overlay on top answers keys, so a native
// <dialog> opened above it (a confirm) keeps its own Tab and Escape. 'On top' is the last modal
// overlay in the page, so an overlay is appended to the end of <body> when it opens.

import { HOST_ONLY } from "../imessageLogic";

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** What a recording makes blank (blankWhileRecording.css). */
const BLANK = `[data-blank-host-only] :is([${HOST_ONLY}], [data-repeats-host-only])`;

/** Whether `el` is there to see. Its own visibility says so: a view's Close is visible in a blank view.
 *  `blankToo`: also while a recording makes it blank, as a blank view is still open. */
function shown(el: Element, blankToo = false): boolean {
  let from: Element | null = el;
  // Visibility is inherited, so what is around the blank part has what `el` would have.
  if (blankToo) for (let blank; (blank = from?.closest(BLANK)); ) from = blank.parentElement;
  if (from && getComputedStyle(from).visibility === "hidden") return false;
  for (let at: Element | null = el; at; at = at.parentElement) {
    if (at.hasAttribute("hidden") || getComputedStyle(at).display === "none") return false;
  }
  return true;
}

/** Inline drawing controls can call themselves modal; the editor owns them. Its real dialogs
 *  are portalled outside the canvas host and remain app overlays. */
export function isAppModal(el: Element): boolean {
  return !el.closest(".canvas-host") && shown(el, true);
}

/** Open app overlays, one that a recording makes blank too, excluding inline drawing controls that
 *  the editor owns. Callers retain their native-dialog policy through the selector. */
export function appModals(selector = '[aria-modal="true"]'): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(selector)].filter(isAppModal);
}

/** The overlay on top: the last open modal one in the page. */
function top(): Element | undefined {
  return appModals('[aria-modal="true"], dialog[open]').at(-1);
}

/** Where something drawn over the window goes: inside the dialog `showModal()` has open on top, since
 *  the browser draws that above all of <body> and lets nothing outside it be pressed; else <body>. */
export function topLayer(): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('dialog[open]:not([aria-modal="false"])')].at(-1) ?? document.body;
}

/** Give `view`, which opens over the window, the `HOST_ONLY` of the row that `from` is in: it shows what that
 *  row holds. While a video records it is then blank too, but for `close`. Whatever opens a view calls this.
 *  Where the row is gone, as for a kept sketch, `from` says whether only the host saw it. */
export function markedAs<T extends HTMLElement>(from: Element | boolean | null | undefined, view: T, close?: HTMLElement): T {
  view.toggleAttribute(HOST_ONLY, typeof from === "boolean" ? from : !!from?.closest(`[${HOST_ONLY}]`));
  close?.setAttribute("data-stays", "");
  return view;
}

/** Make `el` modal until the returned release is called. `escape` runs on Escape while `el` is
 *  on top; release gives focus back to `from` when it is still on the page. `keepKey` leaves
 *  keys owned by embedded editors or menus to their own handlers. `close` is its Close button. */
export function modal(el: HTMLElement, o: { escape?: () => void; from?: HTMLElement | null; keepKey?: (e: KeyboardEvent) => boolean; close?: HTMLElement } = {}): (refocus?: boolean) => void {
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  markedAs(o.from, el, o.close);
  const key = (e: KeyboardEvent) => {
    // Taken off the page some other way: its keys are no longer its own.
    if (!el.isConnected) return document.removeEventListener("keydown", key, true);
    if (top() !== el || e.defaultPrevented || o.keepKey?.(e)) return;
    if (e.key === "Escape" && o.escape) {
      e.preventDefault();
      e.stopImmediatePropagation();
      o.escape();
    } else if (e.key === "Tab") {
      const stops = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (s) => s.tabIndex >= 0 && shown(s) && !s.matches(":disabled") && !s.closest("[hidden], [inert], fieldset[disabled]"),
      );
      if (!stops.length) return;
      e.preventDefault();
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length;
      stops[next].focus();
    }
  };
  document.addEventListener("keydown", key, true);
  let released = false;
  return (refocus = true) => {
    if (released) return;
    released = true;
    document.removeEventListener("keydown", key, true);
    el.removeAttribute("aria-modal");
    el.removeAttribute("role");
    if (refocus && o.from?.isConnected) o.from.focus();
  };
}
