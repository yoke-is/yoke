// Which key sends from a message box, picked once for every box in this window and kept on this Mac
// (or in this browser): Return, with Shift+Return for a new line, or ⌘Return, with Return for one.
import "./sendKey.css";
import { h } from "./dom";
import { browserGuest } from "./platform";

export const SEND_KEY = "yoke.send-key";
const CMD = "cmd-return";

/** ⌘ on a Mac; a browser on another system has Ctrl in its place. */
export const cmdReturn = (): string =>
  browserGuest && !/Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "Ctrl+Return" : "⌘Return";

let cmd = false;
try { cmd = globalThis.localStorage?.getItem(SEND_KEY) === CMD; } catch { /* storage is blocked: Return sends */ }

/** The page's root carries the choice, so sendKey.css can show the right half of every hint. */
const mark = () => globalThis.document?.documentElement.toggleAttribute("data-cmd-return-sends", cmd);
mark();

/** Whether ⌘Return sends and Return adds a line. */
export const cmdReturnSends = (): boolean => cmd;

export function setCmdReturnSends(on: boolean): void {
  cmd = on;
  mark();
  try { localStorage.setItem(SEND_KEY, on ? CMD : "return"); } catch { /* kept until the window closes */ }
}

/** Whether an input method (Japanese, Chinese) has this key press, say the Return that takes its word.
 *  WebKit on a Mac sends that one after the word is in, with `isComposing` already false: only its
 *  key code still tells it from a Return for the page. */
export const composing = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;

/** Whether this key press sends the words in a message box. Any other Return is the box's own: a new line. */
export function sendsNow(e: KeyboardEvent): boolean {
  if (e.key !== "Enter" || e.shiftKey || composing(e)) return false;
  return !cmd || e.metaKey || e.ctrlKey;
}

/** The line under a message box that names the keys. It follows the choice without a redraw. */
export function sendKeyHint(does = "send"): HTMLElement {
  return h("p", { class: "send-key-hint" },
    h("span", { class: "return-sends" }, `Return to ${does}, Shift+Return for a new line`),
    h("span", { class: "cmd-return-sends" }, `${cmdReturn()} to ${does}, Return for a new line`));
}

/** The choice in Settings. */
export function sendKeySection(): HTMLElement {
  const choice = (on: boolean, label: string) => {
    const radio = h("input", { type: "radio", name: "send_key" });
    radio.checked = cmd === on;
    radio.addEventListener("change", () => { if (radio.checked) setCmdReturnSends(on); });
    return h("label", { class: "check" }, radio, label);
  };
  return h("section", {},
    h("h2", {}, "Sending messages"),
    h("div", { role: "radiogroup", "aria-label": "Key that sends a message" },
      choice(false, "Return sends"),
      choice(true, `${cmdReturn()} sends, Return adds a line`)),
    h("p", { class: "help" }, "For every box you write a message in, on this Mac."));
}
