import { h, pressKeepsFocus } from "../dom";
import { HelpAskIcon } from "./helpAsk";
import { iconButton } from "./icons";

/** What the checkbox promises, no more: Yoke hides what it can recognize, and can miss some. */
export const HIDE_SENSITIVE_HELP =
  "Hides what Yoke can recognize: emails, phone numbers, street addresses, keys, links, and the names of people in this project. It can miss some.";

/** Who can open a link outside the project: only they are offered Hide sensitive data. Members see
 *  everything in the app already, so their links have no checkbox at all. */
export function hideSensitiveShown(visibility: string): boolean {
  return visibility === "anyone" || visibility === "domain";
}

const hideKey = "yoke.secret-share.hide";

/** The host's last choice for `visibility`: checked until they untick it. */
export function defaultHide(visibility: string): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(hideKey) ?? "{}") as Record<string, unknown>;
    return saved[visibility] !== false;
  } catch { return true; }
}

export function rememberHide(visibility: string, hide: boolean) {
  try {
    const saved = JSON.parse(localStorage.getItem(hideKey) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(hideKey, JSON.stringify({ ...saved, [visibility]: hide }));
  } catch { /* storage may be unavailable */ }
}

/** `closeNote` hides what the ? opened; true when it was on screen. */
export type HideSensitive = { element: HTMLElement; input: HTMLInputElement; closeNote: () => boolean };

/** The one Hide sensitive data checkbox every share dialog shows for a link outside the project, with
 *  what it hides behind the ? beside it. */
export function hideSensitiveControl(onChange: (hide: boolean) => void): HideSensitive {
  const input = h("input", { type: "checkbox", class: "hide-sensitive-input", "aria-describedby": "hide-sensitive-help" });
  input.addEventListener("change", () => onChange(input.checked));
  // Hidden or not, it stays the checkbox's description for a screen reader.
  const note = h("p", { class: "hide-sensitive-note", id: "hide-sensitive-help", hidden: "" }, HIDE_SENSITIVE_HELP);
  const why = iconButton(HelpAskIcon, "What Hide sensitive data hides", () => show(note.hidden), "hide-sensitive-why");
  pressKeepsFocus(why);
  why.setAttribute("aria-expanded", "false");
  why.setAttribute("aria-controls", note.id);
  const element = h("div", { class: "hide-sensitive" },
    h("label", { class: "hide-sensitive-label" }, input, "Hide sensitive data"), why, note);

  function show(open: boolean) {
    note.hidden = !open;
    why.setAttribute("aria-expanded", String(open));
    const listen = open ? document.addEventListener : document.removeEventListener;
    listen.call(document, "pointerdown", pressed as EventListener, true);
    listen.call(document, "keydown", key as EventListener, true);
  }
  function pressed(e: PointerEvent) {
    if (!(e.target instanceof Node) || !element.contains(e.target)) show(false);
  }
  function key(e: KeyboardEvent) {
    // Gone with its dialog or its visibility: Escape is no longer its own.
    const here = element.isConnected;
    if (!here || e.key === "Escape") show(false);
    // The dialog under it stays open.
    if (here && e.key === "Escape") e.preventDefault();
  }
  // Tabbed past: it doesn't stay over the controls below.
  element.addEventListener("focusout", (e) => {
    if (e.relatedTarget instanceof Node && !element.contains(e.relatedTarget)) show(false);
  });
  const closeNote = () => {
    const open = !note.hidden && element.isConnected;
    if (open) show(false);
    return open;
  };
  return { element, input, closeNote };
}
