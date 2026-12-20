import { h } from "../dom";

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

export type HideSensitive = { element: HTMLElement; input: HTMLInputElement };

/** The one Hide sensitive data checkbox every share dialog shows for a link outside the project. */
export function hideSensitiveControl(onChange: (hide: boolean) => void): HideSensitive {
  const input = h("input", { type: "checkbox", class: "hide-sensitive-input", "aria-describedby": "hide-sensitive-help" });
  input.addEventListener("change", () => onChange(input.checked));
  const element = h("div", { class: "hide-sensitive" },
    h("label", { class: "hide-sensitive-label" }, input, "Hide sensitive data"),
    h("p", { class: "secret-share-muted", id: "hide-sensitive-help" }, HIDE_SENSITIVE_HELP));
  return { element, input };
}
