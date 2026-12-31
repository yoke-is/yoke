// Whether the one-key shortcuts (`key` in shortcuts.json) are on: they are, unless the person turned
// them off on this Mac.
import { focusKeyed, h } from "./dom";

const KEY = "yoke.oneKey";
/** Sent on `window` when the choice changes, for the key hints on screen. */
export const ONE_KEY_CHANGED = "yoke-one-key";
/** The choice while storage can't be written, so the window still follows it. */
let unsaved: boolean | null = null;

export function oneKeyOn(): boolean {
  if (unsaved !== null) return unsaved;
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function setOneKey(on: boolean) {
  unsaved = null;
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    unsaved = on;
  }
  // Settings and the shortcut sheet can both be on screen.
  for (const box of document.querySelectorAll<HTMLInputElement>('input[name="one-key"]')) box.checked = on;
  window.dispatchEvent(new Event(ONE_KEY_CHANGED));
}

/** The checkbox, for Settings and for the shortcut sheet, which someone without Settings can open. */
export function oneKeyChoice(place: "settings" | "sheet"): HTMLElement {
  const box = h("input", { type: "checkbox", name: "one-key" });
  box.checked = oneKeyOn();
  box.addEventListener("change", () => setOneKey(box.checked));
  return h("label", { class: "check" }, focusKeyed(box, `one-key-${place}`), "One-key shortcuts, when you aren't typing");
}
