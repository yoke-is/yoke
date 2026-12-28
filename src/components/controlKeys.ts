// Keyboard behaviour every menu, tab list and modal window shares, by role, from one place. The
// window is drawn anew on each change, so this listens on the document and looks at what is on the
// page now; a control only needs its ARIA role to have it. docs/accessible-controls.md has the rules.

import { focusAgain } from "../dom";
import "./controlKeys.css";

const FOCUSABLE = 'button, a[href], input, select, textarea, summary, iframe, audio[controls], video[controls], [tabindex], [contenteditable="true"]';

const usable = (el: HTMLElement) => !el.matches(":disabled") && !el.closest("[hidden], [inert], fieldset[disabled]") && (el.checkVisibility?.() ?? true);

/** The modal window on top, or null when none is open or a native dialog, which the browser keeps
 *  focus in, is above it. */
function topWindow(): HTMLElement | null {
  const top = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"], dialog[open]:not([aria-modal="false"])')].filter((el) => !el.closest("[hidden]")).at(-1);
  return top && !(top instanceof HTMLDialogElement) ? top : null;
}

/** Whether `el` is in something drawn over `top`, such as a picker or a page's live preview on <body>. */
function over(top: HTMLElement, el: Element | null): boolean {
  const own = el?.closest('[role="dialog"], [role="menu"], [role="listbox"], dialog[open]');
  return !!own && !own.contains(top) && !!(top.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** Tab goes round the window on top. Every step is taken here, not only the ones at its ends: WebKit
 *  skips buttons on Tab unless a macOS setting is on. */
function tab(e: KeyboardEvent) {
  const top = topWindow();
  const at = document.activeElement as HTMLElement | null;
  // The expanded sketch keeps focus itself, and its drawing surface has its own use for Tab.
  if (!top || top.matches(".inline-sketch") || over(top, at)) return;
  const stops = [...top.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.tabIndex < 0 || !usable(el)) return false;
    // A radio group is one stop: its checked radio, or any while none is.
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || el.checked || el === at) return true;
    return ![...top.querySelectorAll<HTMLInputElement>('input[type="radio"]')].some((r) => r.name === el.name && r.checked);
  });
  e.preventDefault();
  if (!stops.length) return top.focus();
  const i = stops.indexOf(at!);
  stops.at(i < 0 ? (e.shiftKey ? -1 : 0) : (i + (e.shiftKey ? -1 : 1)) % stops.length)!.focus();
}

/** The arrows, Home and End move between a menu's items or a tab list's tabs. */
function move(e: KeyboardEvent) {
  const target = e.target instanceof Element ? e.target : null;
  const list = target?.closest<HTMLElement>('[role="menu"], [role="tablist"]');
  // A field or a set of choices inside a menu has its own use for these keys.
  if (!list || target!.closest('input, select, textarea, [role="radiogroup"]')) return;
  const menu = list.getAttribute("role") === "menu";
  const [back, on] = menu ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  if (![back, on, "Home", "End"].includes(e.key)) return;
  const items = [...list.querySelectorAll<HTMLElement>(menu ? '[role^="menuitem"], .menu-head' : '[role="tab"]')].filter(usable);
  if (!items.length) return;
  e.preventDefault();
  const at = items.findIndex((i) => i.contains(document.activeElement));
  const to = e.key === "Home" ? 0 : e.key === "End" ? -1 : at < 0 ? (e.key === on ? 0 : -1) : (at + (e.key === on ? 1 : -1)) % items.length;
  items.at(to)!.focus();
}

/** Listen for them, for as long as the page is open. */
export function installControlKeys() {
  document.addEventListener("keydown", (e) => {
    // Handled already, or ends an input method's word.
    if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Tab") tab(e);
    else if (!e.shiftKey) move(e);
  });
}

/** What has focus in the page itself, not in a window over it; null for nothing. */
export function pageFocus(): HTMLElement | null {
  const at = document.activeElement;
  return at instanceof HTMLElement && at !== document.body && !at.closest('[aria-modal="true"], dialog[open]:not([aria-modal="false"])') ? at : null;
}

/** What had focus in the page when a window opened over it. */
let opener: HTMLElement | null = null;
let shown = false;

/**
 * Called after each draw, with the `pageFocus` from `before` it. A modal window that has just opened takes
 * focus, unless it gave it to one of its fields, and focus goes back once the last one closes, unless
 * something else took it. The window itself is focused and not its first button, so a screen reader
 * starts with its name and a key meant for the page behind presses nothing.
 */
export function followModal(before: HTMLElement | null) {
  const top = topWindow();
  // A native dialog opened over the window: that one still has the opener to go back to.
  const closed = !top && shown && !document.querySelector('dialog[open]:not([aria-modal="false"])');
  // What had focus as the window opened is behind it, wherever it is drawn.
  const behind = shown ? null : before;
  if (top) {
    if (before && (behind || !over(top, before))) opener = before;
    shown = true;
  }
  const back = closed ? opener : null;
  if (closed) {
    shown = false;
    opener = null;
  }
  // Focus moves once what drew this is done: it may place focus itself, there or in a microtask of its own.
  if (top || back) queueMicrotask(() => settle(back, behind));
}

function settle(back: HTMLElement | null, behind: HTMLElement | null) {
  const top = topWindow();
  const at = document.activeElement;
  if (!top) {
    if (back && (!at || at === document.body)) focusAgain(back);
    return;
  }
  if (top.contains(at) || (at !== behind && over(top, at)) || top.matches(".inline-sketch")) return;
  if (!top.hasAttribute("tabindex")) top.tabIndex = -1;
  top.focus({ preventScroll: true });
}
