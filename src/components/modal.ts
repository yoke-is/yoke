// What every full-window overlay needs to be modal: the dialog role, aria-modal (which the
// command palette and shortcuts check before opening over it), Tab and Shift-Tab kept inside,
// and focus given back on close. Escape and a click outside are dismiss.ts's. Only the overlay on
// top answers keys, so a native <dialog> opened above it (a confirm) keeps its own Tab. 'On top' is
// the last modal overlay in the page, so an overlay is appended to the end of <body> when it opens.

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function shown(el: Element): boolean {
  for (let at: Element | null = el; at; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (at.hasAttribute("hidden") || style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** Inline drawing controls can call themselves modal; the editor owns them. Its real dialogs
 *  are portalled outside the canvas host and remain app overlays. */
export function isAppModal(el: Element): boolean {
  return !el.closest(".canvas-host") && shown(el);
}

/** Visible app overlays, excluding inline drawing controls that the editor owns. Callers retain
 *  their native-dialog policy through the selector. */
export function appModals(selector = '[aria-modal="true"]'): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(selector)].filter(isAppModal);
}

/** The overlay on top: the last visible modal one in the page. */
export function topModal(): Element | undefined {
  return appModals('[aria-modal="true"]:not(dialog:not([open])), dialog[open]:not([aria-modal="false"])').at(-1);
}

/** Where something drawn over the window goes: inside the dialog `showModal()` has open on top, since
 *  the browser draws that above all of <body> and lets nothing outside it be pressed; else <body>. */
export function topLayer(): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('dialog[open]:not([aria-modal="false"])')].at(-1) ?? document.body;
}

/** Make `el` modal until the returned release is called, which gives focus back to `from` when it is
 *  still on the page. A dialog is left through dismiss.ts; `escape`, run on Escape while `el` is on top,
 *  is for one that fills the window and keeps its work, so has nothing outside it or to ask. `keepKey`
 *  leaves keys owned by embedded editors or menus to their own handlers. */
export function modal(el: HTMLElement, o: { escape?: () => void; from?: HTMLElement | null; keepKey?: (e: KeyboardEvent) => boolean } = {}): (refocus?: boolean) => void {
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  const key = (e: KeyboardEvent) => {
    // Taken off the page some other way: its keys are no longer its own.
    if (!el.isConnected) return document.removeEventListener("keydown", key, true);
    if (topModal() !== el || e.defaultPrevented || o.keepKey?.(e)) return;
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
