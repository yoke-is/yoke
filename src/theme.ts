// Light or dark: this Mac's (or browser's) own setting unless the person chose one, kept in this
// window's storage. src/theme.css holds the colours; <html data-theme> picks between them.
import { h } from "./dom";

export const THEMES = ["system", "light", "dark"] as const;
export type Theme = (typeof THEMES)[number];
export const themeName = (t: Theme) => ({ system: "System", light: "Light", dark: "Dark" })[t];

const KEY = "yoke.theme";
/** Sent on `window` when the colours on screen changed, for what draws its own (terminal, canvas). */
export const THEME_CHANGED = "yoke-theme";

/** The choice while storage can't be written, so the window still follows it. */
let unsaved: Theme | null = null;
const systemDark = () => matchMedia("(prefers-color-scheme: dark)");

export function theme(): Theme {
  if (unsaved) return unsaved;
  try {
    const saved = localStorage.getItem(KEY);
    return THEMES.find((t) => t === saved) ?? "system";
  } catch {
    return "system";
  }
}

export const darkNow = () => document.documentElement.dataset.theme === "dark";

function show() {
  const chosen = theme();
  const shown = chosen === "system" ? (systemDark().matches ? "dark" : "light") : chosen;
  if (document.documentElement.dataset.theme === shown) return;
  document.documentElement.dataset.theme = shown;
  window.dispatchEvent(new Event(THEME_CHANGED));
}

/** Told each choice: the Mac's title bar and its own menus and dialogs follow it too. */
let tellWindow: (t: Theme) => void = () => {};

export function chooseTheme(next: Theme) {
  unsaved = null;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    unsaved = next;
  }
  show();
  tellWindow(next);
}

let following = false;
/** Show the theme before the first draw, and follow the system's setting as it changes. The web
 *  app starts it before the app itself loads, so a second call only adds who to tell. */
export function startTheme(tell?: (t: Theme) => void) {
  if (tell) {
    tellWindow = tell;
    if (theme() !== "system") tell(theme());
  }
  show();
  if (following) return;
  following = true;
  systemDark().addEventListener("change", show);
  // Another tab of the web app chose.
  window.addEventListener("storage", (e) => { if (e.key === KEY || e.key === null) show(); });
}

/** The three choices, for Settings and for the account menu of someone who has no Settings. */
export function themeChoices(): HTMLElement {
  const box = h("div", { class: "modes theme-choices", role: "radiogroup", "aria-label": "Theme" });
  const buttons = THEMES.map((t) => {
    const b = h("button", { type: "button", role: "radio" }, themeName(t));
    b.addEventListener("click", () => pick(t));
    return b;
  });
  const mark = () => buttons.forEach((b, i) => {
    const on = THEMES[i] === theme();
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  });
  const pick = (t: Theme) => { chooseTheme(t); mark(); };
  box.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const at = (THEMES.indexOf(theme()) + step + THEMES.length) % THEMES.length;
    pick(THEMES[at]!);
    buttons[at]!.focus();
  });
  mark();
  box.append(...buttons);
  return box;
}
