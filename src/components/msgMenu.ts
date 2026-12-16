// A message's "More" menu: open its text in the Grok or Codex desktop app.
import { Ellipsis } from "lucide";
import { call } from "../app";
import { button, h } from "../dom";
import { openInApp, type DesktopApp } from "../openInApp";
import { icon } from "./icons";
import { agentTypeIcon } from "./agentTypeIcon";
import { toast } from "./toast";
import { messagePill } from "./messageReference";
import { copyButton } from "./copyButton";
import "../reply.css";

const MENU_NAME: Record<DesktopApp, string> = { grok: "Grok", codex: "Codex" };
const deps = { call, copy: (t: string) => navigator.clipboard.writeText(t), toast };

/** Open `app` with `text`, telling the user what happened. */
export const openIn = (app: DesktopApp, text: string | null) => openInApp(app, text, deps);

/** Open `app` with what `text` gives once it's ready (a message's images are fetched first). */
async function draft(app: DesktopApp, text: string | Promise<string>) {
  let ready: string;
  try {
    ready = await text;
  } catch {
    toast("Couldn't load this message's images, so it wasn't drafted. Try again.");
    return;
  }
  await openIn(app, ready);
}

export interface MessageMenuReference {
  key: string;
  show: (key: string) => void;
}

export function msgMenu(text: () => string | Promise<string>, reference?: MessageMenuReference): HTMLElement {
  const item = (app: DesktopApp) => {
    const b = button(MENU_NAME[app], () => (close(), void draft(app, text())), "item");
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
  const summary = h("summary", { class: "more", "aria-label": "More", title: "More" }, icon(Ellipsis, 14));
  const items = h("div", { class: "items", role: "menu" }, item("grok"), item("codex"));
  const menu = h("details", { class: "msg-menu" }, summary, items) as HTMLDetailsElement;
  // A long thread has one menu per message; the rest of its markup is built on opening.
  menu.addEventListener("toggle", () => {
    if (!menu.open) return;
    if (!items.querySelector(".draft-label")) {
      items.prepend(h("p", { class: "draft-label", role: "none" }, "Draft in…"));
      for (const b of items.querySelectorAll<HTMLButtonElement>("button[data-app]")) b.prepend(agentTypeIcon(b.dataset.app as DesktopApp));
    }
    if (reference && !items.querySelector(".message-menu-id")) items.prepend(idRow(reference));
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
