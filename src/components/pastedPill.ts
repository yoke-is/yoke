// A long paste shown as a pill: in the message box before sending, and in the thread after.
// Clicking it opens the whole text, with Show as regular text and Copy.
import { read } from "../messageReads";
import { ClipboardList, Copy, FileText, X } from "lucide";
import { h } from "../dom";
import { lineCount, summarize } from "../pasteLogic";
import { icon, iconButton } from "./icons";
import { modal } from "./modal";
import "../pastedPill.css";

export interface PillActions {
  /** Puts the text where the pill was, as ordinary words. */
  asText: () => void;
  /** Takes the paste out of the message (composer only). */
  remove?: () => void;
}

/** What the `n`th paste is called: the file it came from, when it names one. */
const title = (n: number, name?: string) => name || `Pasted text #${n}`;
const face = (name: string | undefined, size: number) => icon(name ? FileText : ClipboardList, size);

/** The pill for the `n`th paste (from 1). `name`: the file it came from. */
export function pastedPill(text: string, n: number, actions: PillActions, name?: string): HTMLElement {
  const { start, lines } = summarize(text);
  const open = h(
    "button",
    { type: "button", class: "paste-open", "aria-haspopup": "dialog", "aria-label": `Open ${title(n, name)}, ${lineCount(lines)}` },
    face(name, 15),
    h("span", { class: "paste-text" }, h("span", { class: "paste-title" }, title(n, name), h("span", { class: "paste-lines" }, ` · ${lineCount(lines)}`)), h("span", { class: "paste-start" }, start)),
  ) as HTMLButtonElement;
  open.addEventListener("click", () => showPasted(text, n, actions.asText, open, name));
  const remove = actions.remove ? iconButton(X, `Remove ${title(n, name)}`, actions.remove, "attach-x") : null;
  return h("span", { class: "paste-pill", "data-paste": String(n) }, open, remove);
}

/** Closes the paste dialog that is open, if one is. */
let closeOpen: ((refocus?: boolean) => void) | null = null;

/** The whole paste over the window. Escape, a click outside or Close puts focus back on `from`. */
export function showPasted(text: string, n: number, asText: () => void, from?: HTMLElement, name?: string) {
  // A dialog this one replaces leaves focus to this one.
  closeOpen?.(false);
  const close = (refocus = true) => {
    release(refocus);
    scrim.remove();
    if (closeOpen === close) closeOpen = null;
  };
  closeOpen = close;
  const regular = h("button", { type: "button", class: "btn" }, "Show as regular text");
  regular.addEventListener("click", () => {
    close(false);
    asText();
  });
  const copy = h("button", { type: "button", class: "btn paste-copy" }, icon(Copy, 14), h("span", {}, "Copy")) as HTMLButtonElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  copy.addEventListener("click", () => {
    const say = (words: string) => {
      copy.lastElementChild!.textContent = words;
      clearTimeout(timer);
      timer = setTimeout(() => (copy.lastElementChild!.textContent = "Copy"), 1500);
    };
    navigator.clipboard.writeText(text).then(() => say("Copied"), () => say("Copy failed"));
  });
  const dismiss = iconButton(X, "Close", () => close(), "paste-close");
  const body = h("div", { class: "paste-body", tabindex: "0", "aria-label": `${title(n, name)}, ${lineCount(summarize(text).lines)}` }, text);
  const dialog = h(
    "div",
    { class: "paste-dialog", "aria-label": title(n, name) },
    h("div", { class: "paste-head" }, face(name, 18), h("h2", {}, title(n, name)), h("span", { class: "paste-lines" }, lineCount(summarize(text).lines)), dismiss),
    h("div", { class: "paste-actions" }, regular, copy),
    body,
  );
  const scrim = h("div", { class: "paste-scrim" }, dialog);
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  const release = modal(dialog, { escape: () => close(), from });
  document.body.append(scrim);
  regular.focus();
}

/** Sent pastes shown as regular text, by message and position, so a redraw keeps them open. */
const expanded = new Set<string>();

/** A sent message's `n`th paste: the pill, or the text itself once asked for. `scope` names the
 *  message, so a redraw keeps it shown as text; without one it is kept only until the next redraw. */
export function sentPaste(text: string, n: number, scope: string, name?: string): HTMLElement {
  const key = scope ? `${scope}#${n}` : null;
  let open = false;
  const isOpen = () => (key ? read(() => expanded.has(key)) : open);
  const setOpen = (on: boolean) => {
    if (!key) open = on;
    else if (on) expanded.add(key);
    else expanded.delete(key);
  };
  const slot = h("div", { class: "paste-sent" });
  const draw = () => {
    if (!isOpen()) {
      slot.replaceChildren(pastedPill(text, n, { asText: () => (setOpen(true), draw(), slot.querySelector<HTMLElement>(".paste-fold")?.focus()) }, name));
      return;
    }
    const fold = h("button", { type: "button", class: "paste-fold" }, face(name, 14), h("span", {}, `${title(n, name)} · Show as a pill`));
    fold.addEventListener("click", () => {
      setOpen(false);
      draw();
      slot.querySelector<HTMLElement>(".paste-open")?.focus();
    });
    slot.replaceChildren(fold, h("div", { class: "paste-plain" }, text));
  };
  draw();
  return slot;
}
