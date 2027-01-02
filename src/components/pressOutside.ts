// A menu's rule for a press outside it: the menu closes once that press is done, not on the press.

/** How long after a tap's release its click can still come, while the browser rules out a double tap.
 *  A mouse's click comes in the same task as its release. */
const TAP_CLICK_MS = 400;

/**
 * Calls `close` after a press outside `kept` ends, once the press's own handlers and default action
 * have run: closing sooner draws the page again, and the click misses what it landed on (a submit
 * button sends its form). A press ends in a click (the main button), an auxclick (another) or a
 * context menu (a right-click, or Ctrl-click on the Mac), or in none of them: a disabled control
 * gets no click, nor does an element a redraw replaced during the press, and a drag to select
 * swallows its own. Then the release ends it. A click with detail 0 (Enter or Space, a script's or
 * assistive technology's) isn't that press.
 *
 * `pressing()` is true from a pointerdown until the press ends. WebKit's context menu takes the
 * release, so no pointerup follows it: a contextmenu ends the press too.
 */
export function closeOnPressOutside(kept: (t: EventTarget | null) => boolean, close: () => void, signal?: AbortSignal): { pressing: () => boolean } {
  const listen = { capture: true, signal };
  let pressing = false;
  let pressedOutside = false;
  let released: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener("pointerdown", (e) => {
    clearTimeout(released);
    pressing = true;
    pressedOutside = !kept(e.target);
  }, listen);
  document.addEventListener("pointerup", (e) => {
    pressing = false;
    if (!pressedOutside) return;
    released = setTimeout(() => {
      if (!pressedOutside) return;
      pressedOutside = false;
      close();
    }, e.pointerType === "mouse" ? 0 : TAP_CLICK_MS);
  }, listen);
  document.addEventListener("pointercancel", () => (pressing = pressedOutside = false), listen);
  // A key between presses (Shift-F10 or the Menu key opening a context menu) isn't that press's
  // end; a key held during a press (Shift-click) leaves it be.
  document.addEventListener("keydown", () => {
    if (!pressing) pressedOutside = false;
  }, listen);
  const ended = (e: MouseEvent) => {
    const pressed = pressedOutside;
    pressedOutside = false;
    if (e.type === "contextmenu") pressing = false;
    if (pressed && (e.type === "contextmenu" || e.detail !== 0)) setTimeout(close);
  };
  for (const type of ["click", "auxclick", "contextmenu"] as const) document.addEventListener(type, ended, listen);
  return { pressing: () => pressing };
}
