// A long paste shown as a pill: in the message box before sending, and in the thread after.
// Clicking it opens the whole text, with Show as regular text and Copy.
import { ClipboardList, Copy, X } from "lucide";
import { h } from "../dom";
import { lineCount, summarize } from "../pasteLogic";
import { icon, iconButton } from "./icons";
import "../pastedPill.css";

export interface PillActions {
  /** Puts the text where the pill was, as ordinary words. */
  asText: () => void;
  /** Takes the paste out of the message (composer only). */
  remove?: () => void;
}

const title = (n: number) => `Pasted text #${n}`;

/** The pill for the `n`th paste (from 1). */
export function pastedPill(text: string, n: number, actions: PillActions): HTMLElement {
  const { start, lines } = summarize(text);
  const open = h(
    "button",
    { type: "button", class: "paste-open", "aria-haspopup": "dialog", "aria-label": `Open ${title(n)}, ${lineCount(lines)}` },
    icon(ClipboardList, 15),
    h("span", { class: "paste-text" }, h("span", { class: "paste-title" }, title(n), h("span", { class: "paste-lines" }, ` · ${lineCount(lines)}`)), h("span", { class: "paste-start" }, start)),
  ) as HTMLButtonElement;
  open.addEventListener("click", () => showPasted(text, n, actions.asText, open));
  const remove = actions.remove ? iconButton(X, `Remove ${title(n)}`, actions.remove, "attach-x") : null;
  return h("span", { class: "paste-pill", "data-paste": String(n) }, open, remove);
}

/** The whole paste over the window. Escape, a click outside or Close puts focus back on `from`. */
export function showPasted(text: string, n: number, asText: () => void, from?: HTMLElement) {
  document.querySelector(".paste-scrim")?.remove();
  const close = () => {
    document.removeEventListener("keydown", key, true);
    scrim.remove();
    if (from?.isConnected) from.focus();
  };
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };
  const regular = h("button", { type: "button", class: "btn" }, "Show as regular text");
  regular.addEventListener("click", () => {
    close();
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
  const dismiss = iconButton(X, "Close", close, "paste-close");
  const body = h("div", { class: "paste-body", tabindex: "0", "aria-label": `${title(n)}, ${lineCount(summarize(text).lines)}` }, text);
  const dialog = h(
    "div",
    { class: "paste-dialog", role: "dialog", "aria-modal": "true", "aria-label": title(n) },
    h("div", { class: "paste-head" }, icon(ClipboardList, 18), h("h2", {}, title(n)), h("span", { class: "paste-lines" }, lineCount(summarize(text).lines)), dismiss),
    h("div", { class: "paste-actions" }, regular, copy),
    body,
  );
  const scrim = h("div", { class: "paste-scrim" }, dialog);
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  // Tab stays inside the dialog.
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const stops: HTMLElement[] = [dismiss, regular, copy, body];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    stops[(at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
  });
  document.addEventListener("keydown", key, true);
  document.body.append(scrim);
  regular.focus();
}

/** Sent pastes shown as regular text, by message and position, so a redraw keeps them open. */
const expanded = new Set<string>();

/** A sent message's `n`th paste: the pill, or the text itself once asked for. */
export function sentPaste(text: string, n: number, scope: string): HTMLElement {
  const key = `${scope}#${n}`;
  const slot = h("div", { class: "paste-sent" });
  const draw = () => {
    if (!expanded.has(key)) {
      slot.replaceChildren(pastedPill(text, n, { asText: () => (expanded.add(key), draw(), slot.querySelector<HTMLElement>(".paste-fold")?.focus()) }));
      return;
    }
    const fold = h("button", { type: "button", class: "paste-fold" }, icon(ClipboardList, 14), h("span", {}, `${title(n)} · Show as a pill`));
    fold.addEventListener("click", () => {
      expanded.delete(key);
      draw();
      slot.querySelector<HTMLElement>(".paste-open")?.focus();
    });
    slot.replaceChildren(fold, h("div", { class: "paste-plain" }, text));
  };
  draw();
  return slot;
}
