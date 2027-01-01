import { h } from "../dom";

export interface KeyField { el: HTMLInputElement; value(): string; clear(): void }

/** A field to paste a key into. What it holds is never shown, drafted or remembered: only `value`
 *  gives it, for the call that saves it, and whoever drew it calls `clear` once it goes. A pasted or
 *  dropped key of several lines (a PEM file), which a password field would run together, is kept beside
 *  it as it is until something else is typed. `onChange` runs on each change. */
export function keyField(onChange: () => void): KeyField {
  let lines: string | undefined;
  const el = h("input", { type: "password", "aria-label": "Key value", placeholder: "Paste the key", autocomplete: "off", spellcheck: "false", autocapitalize: "off", required: "" });
  const take = (e: Event, from: DataTransfer | null) => {
    const text = from?.getData("text/plain").trim() ?? "";
    if (el.readOnly || !/[\r\n]/.test(text)) return;
    e.preventDefault();
    el.value = text.replace(/\s+/g, " ");
    lines = text;
    onChange();
  };
  el.addEventListener("input", () => { lines = undefined; onChange(); });
  el.addEventListener("paste", e => take(e, e.clipboardData));
  el.addEventListener("drop", e => take(e, e.dataTransfer));
  return { el, value: () => lines ?? el.value, clear: () => { el.value = ""; lines = undefined; } };
}
