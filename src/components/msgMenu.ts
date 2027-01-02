// A message's "More" menu contains Library, Delete and desktop draft actions.
import { Ellipsis, FolderInput, Library, Trash2 } from "lucide";
import { call } from "../app";
import { button, focusKeyed, h, pressKeepsFocus } from "../dom";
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
  /** Drawn in the open thread, whose first message the channel shows too. */
  inPanel?: boolean;
}

/** Delete in the menu: offered each time it opens while `allowed` says so. */
export interface MessageMenuDelete {
  allowed: () => boolean;
  run: () => void;
  /** Set when no agent has the message to answer. */
  noAgent?: boolean;
  /** What it says when it takes the message back rather than deleting it, and what that does. */
  cancels?: { label: string; title: string };
}

/** Move to channel in the menu: `to` lists where the message can go, asked each time it opens. */
export interface MessageMenuMove {
  to: () => readonly { id: string; name: string }[];
  run: (channel: string) => void;
}

export function msgMenu(text: () => string | Promise<string>, reference?: MessageMenuReference, addToLibrary?: (() => void) | null, remove?: MessageMenuDelete | null, move?: MessageMenuMove | null): HTMLElement {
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
  // A redraw that replaces the menu hands focus to the same control in the new one.
  const focusKey = reference && `msg-menu ${reference.inPanel ? "thread " : ""}${reference.key}`;
  const summary = h("summary", { class: "more", "aria-label": "More", title: "More" }, icon(Ellipsis, 14));
  const items = h("div", { class: "items", role: "menu", "aria-label": "More" }, item("grok"), item("codex"));
  const menu = h("details", { class: "msg-menu" }, summary, items) as HTMLDetailsElement;
  pressKeepsFocus(items);
  if (focusKey) focusKeyed(summary, focusKey);
  // Each opening starts over, here and not in the late "toggle", which can come after Move to channel was pressed.
  summary.addEventListener("click", () => {
    menu.querySelector(".move-channels")?.remove();
    items.classList.remove("choosing");
  });
  // A long thread has one menu per message; the rest of its markup is built on opening.
  menu.addEventListener("toggle", () => {
    if (!menu.open) return void again.delete(menu);
    if (!items.querySelector(".draft-label")) {
      items.prepend(h("p", { class: "draft-label", role: "none" }, "Draft in…"));
      for (const b of items.querySelectorAll<HTMLButtonElement>("button[data-app]")) b.prepend(agentTypeIcon(b.dataset.app as DesktopApp));
      if (remove) {
        const del = button([icon(Trash2, 14), remove.cancels?.label ?? "Delete"], () => { close(); if (remove.allowed()) remove.run(); }, "item delete-message");
        del.setAttribute("role", "menuitem");
        del.title = remove.cancels?.title ?? `Deletes this message for everyone in the project${remove.noAgent ? "" : ", and stops the agent answering it"}.`;
        items.prepend(del);
      }
      if (move) {
        const to = button([icon(FolderInput, 14), "Move to channel…"], () => chooseChannel(true), "item move-message");
        to.setAttribute("role", "menuitem");
        to.title = "Moves this message and its replies to another channel.";
        items.prepend(to);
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
    if (move) items.querySelector<HTMLButtonElement>("button.move-message")!.hidden = !move.to().length;
    if (reference && !items.querySelector(".message-menu-id")) items.prepend(idRow(reference));
    if (focusKey) for (const b of items.querySelectorAll<HTMLButtonElement>("button:not(.move-channel)")) focusKeyed(b, `${focusKey} ${b.getAttribute("aria-label") ?? b.textContent}`, focusKey);
    const scrolled = again.get(menu) ?? null;
    if (scrolled !== null && move?.to().length && !items.querySelector(".move-channels")) {
      chooseChannel(false);
      items.querySelector(".move-channels")!.scrollTop = scrolled;
    }
    // From its button, focus goes in with the menu, unless a redraw opened it again.
    if (!again.has(menu) && document.activeElement === summary) items.querySelector<HTMLElement>('[role="menuitem"]:not([hidden])')?.focus();
  });
  const close = () => (menu.open = false);
  // The channels take the other items' place, which stay in the menu: a click on one that had left it would close it.
  const chooseChannel = (focus: boolean) => {
    const channels = move!.to().map((c) => {
      const b = button(`#${c.name}`, () => { close(); move!.run(c.id); }, "item move-channel");
      b.setAttribute("role", "menuitem");
      return focusKey ? focusKeyed(b, `${focusKey} to ${c.id}`, focusKey) : b;
    });
    items.classList.add("choosing");
    items.append(h("div", { class: "move-channels", role: "group", "aria-label": "Move to channel" }, h("p", { class: "draft-label", role: "none" }, "Move to…"), ...channels));
    if (focus) channels[0]?.focus();
  };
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

/** The menus a redraw opened again, until they close, and how far the channels to move to were scrolled: null when they weren't showing. */
const again = new WeakMap<HTMLDetailsElement, number | null>();

/** Open the menu that a redraw put in an open one's place, filled in at once: the browser's own
 *  toggle event comes after the redraw has given focus back, when the item that had it isn't there yet. */
export function openAgain(menu: HTMLDetailsElement, scrolled: number | null) {
  again.set(menu, scrolled);
  menu.open = true;
  menu.dispatchEvent(new Event("toggle"));
}

// One menu open at a time; a click anywhere else closes it.
document.addEventListener("click", (e) => {
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.msg-menu[open]")) {
    if (!(e.target instanceof Node && m.contains(e.target))) m.open = false;
  }
});
