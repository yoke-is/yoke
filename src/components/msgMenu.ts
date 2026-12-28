// A message's "More" menu contains Library, Delete and desktop draft actions.
import { Ellipsis, Library, Trash2 } from "lucide";
import { call } from "../app";
import { button, h } from "../dom";
import { openInApp, type DesktopApp } from "../openInApp";
import { icon } from "./icons";
import { agentTypeIcon } from "./agentTypeIcon";
import { toast } from "./toast";
import { messagePill } from "./messageReference";
import { copyButton, writeClipboard } from "./copyButton";
import "../reply.css";

const MENU_NAME: Record<DesktopApp, string> = { grok: "Grok", codex: "Codex" };
const deps = { call, copy: writeClipboard, toast };

/** Open `app` with `text`, telling the user what happened. */
export const openIn = (app: DesktopApp, text: string | Promise<string> | null) => openInApp(app, text, deps);

export interface MessageMenuReference {
  key: string;
  show: (key: string) => void;
  /** The message this one answers, as it is when the menu first opens. */
  answers?: () => string | null;
}

/** Delete in the menu: offered each time it opens while `allowed` says so. */
export interface MessageMenuDelete {
  allowed: () => boolean;
  run: () => void;
  /** What it says when it takes the message back rather than deleting it, and what that does. */
  cancels?: { label: string; title: string };
}

export function msgMenu(text: () => string | Promise<string>, reference?: MessageMenuReference, addToLibrary?: (() => void) | null, remove?: MessageMenuDelete | null): HTMLElement {
  const item = (app: DesktopApp) => {
    const b = button(MENU_NAME[app], () => (close(), void openIn(app, text())), "item");
    b.dataset.app = app;
    b.setAttribute("role", "menuitem");
    b.setAttribute("aria-label", `Draft in ${MENU_NAME[app]}`);
    b.title = "Prepares this message in the desktop app, for you to send there. Long messages go on your clipboard to paste there.";
    return b;
  };
  // The id row is built on first open: a long thread has a menu per message.
  const idRow = (ref: MessageMenuReference) => {
    const idPill = messagePill(ref.key, (key) => { close(); ref.show(key); });
    const copyId = copyButton(() => `msg-${ref.key.split("#")[0]}`, "Copy message id");
    idPill.setAttribute("role", "menuitem");
    copyId.setAttribute("role", "menuitem");
    return h("div", { class: "message-menu-id", role: "none" }, idPill, copyId);
  };
  const answersRow = (ref: MessageMenuReference) => {
    const to = ref.answers?.();
    if (!to) return null;
    const pill = messagePill(to, (key) => { close(); ref.show(key); });
    pill.setAttribute("role", "menuitem");
    return h("div", { class: "message-menu-answers", role: "none" }, "In reply to ", pill);
  };
  const summary = h("summary", { class: "more", "aria-label": "More", title: "More" }, icon(Ellipsis, 14));
  // WebKit doesn't focus a pressed button but what holds it: without a tabindex here that is a thread's
  // whole list, and the focusout below would close the menu before the click lands.
  const items = h("div", { class: "items", role: "menu", "aria-label": "More", tabindex: "-1" }, item("grok"), item("codex"));
  const menu = h("details", { class: "msg-menu" }, summary, items) as HTMLDetailsElement;
  // A long thread has one menu per message; the rest of its markup is built on opening.
  menu.addEventListener("toggle", () => {
    if (!menu.open) return;
    if (!items.querySelector(".draft-label")) {
      items.prepend(h("p", { class: "draft-label", role: "none" }, "Draft in…"));
      for (const b of items.querySelectorAll<HTMLButtonElement>("button[data-app]")) b.prepend(agentTypeIcon(b.dataset.app as DesktopApp));
      if (remove) {
        const del = button([icon(Trash2, 14), remove.cancels?.label ?? "Delete"], () => { close(); if (remove.allowed()) remove.run(); }, "item delete-message");
        del.setAttribute("role", "menuitem");
        del.title = remove.cancels?.title ?? "Deletes this message for everyone in the project, and stops the agent answering it.";
        items.prepend(del);
      }
      if (addToLibrary) {
        const library = button([icon(Library, 14), "Add to Library"], () => { close(); addToLibrary(); }, "item");
        library.setAttribute("role", "menuitem");
        items.prepend(library);
      }
    }
    // Once an agent has replied, deleting is no longer offered.
    const del = items.querySelector<HTMLButtonElement>("button.delete-message");
    if (del && remove) del.hidden = !remove.allowed();
    if (reference && !items.querySelector(".message-menu-id")) items.prepend(...[idRow(reference), answersRow(reference)].filter((row) => row !== null));
    // From its button, focus goes in with the menu.
    if (document.activeElement === summary) items.querySelector<HTMLElement>('[role="menuitem"]:not([hidden])')?.focus();
  });
  const close = () => (menu.open = false);
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu.open) {
      e.stopPropagation();
      close();
      summary.focus();
    }
  });
  // Tabbing to something outside closes it. A null target isn't that: WebKit doesn't focus a
  // clicked button, so pressing an item blurs to nothing before its click lands.
  menu.addEventListener("focusout", (e) => {
    if (e.relatedTarget instanceof Node && !menu.contains(e.relatedTarget)) close();
  });
  return menu;
}

// One menu open at a time; a click anywhere else closes it.
document.addEventListener("click", (e) => {
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.msg-menu[open]")) {
    if (!(e.target instanceof Node && m.contains(e.target))) m.open = false;
  }
});
