// The sidebar's bottom row: who is signed in (or Sign up / Sign in), and a menu above it with
// Settings, Help, Sign out and Yoke's version and updates.
import { ChevronDown, ChevronRight } from "lucide";
import { render, setMode, state } from "../app";
import { button, h } from "../dom";
import { clearWelcome, openAccount, shownName, signedInPerson, signOut, startSignIn, welcomeLine, type Person } from "../signin";
import { openHelp } from "./helpCard";
import { icon, iconButton } from "./icons";
import { updateMenuItems, updateReady } from "./versionLabel";

let open = false;
/** The signed-in header's own actions (Remove this Mac, Delete account), folded until it is clicked. */
let accountShown = false;
let outside: AbortController | null = null;

function setOpen(on: boolean) {
  open = on;
  accountShown = false;
  outside?.abort();
  outside = null;
  if (on) {
    // A press anywhere outside the menu and its row closes it.
    outside = new AbortController();
    document.addEventListener("pointerdown", (e) => {
      if (!(e.target instanceof Element && e.target.closest(".account"))) close();
    }, { capture: true, signal: outside.signal });
  }
  render();
}

const close = () => setOpen(false);

/** Escape, from the app's one Escape handler (shortcuts.ts). True when the menu was open. */
export function escapeAccountMenu(): boolean {
  if (!open) return false;
  close();
  return true;
}

/** For tests: a closed menu and no listener. */
export function resetAccountMenu() {
  open = accountShown = false;
  outside?.abort();
  outside = null;
}

function avatar(p: Person): HTMLElement {
  return h("span", { class: "avatar", "aria-hidden": "true" }, (shownName(p)[0] ?? "?").toUpperCase());
}

function item(label: string, onClick: () => void): HTMLButtonElement {
  const b = button(label, onClick, "item");
  b.setAttribute("role", "menuitem");
  return b;
}

function menu(p: Person | null): HTMLElement {
  const then = (go: () => void) => () => { close(); go(); };
  const head = p
    ? button([avatar(p), h("span", { class: "who" }, h("b", {}, shownName(p)), h("span", { class: "sub" }, p.org_name || p.email)), icon(ChevronRight, 16)], () => {
        accountShown = !accountShown;
        render();
      }, "item menu-head")
    : null;
  head?.setAttribute("aria-expanded", String(accountShown));
  const updates = updateMenuItems(close);
  return h(
    "div",
    { class: "account-menu", role: "menu", "aria-label": "Account" },
    head,
    p && accountShown
      ? h(
          "div",
          { class: "account-actions" },
          item("Remove this Mac", then(() => openAccount("remove", p.user_id))),
          item("Delete account", then(() => openAccount("delete", p.user_id))),
        )
      : null,
    // Settings (bots, tool paths) are the host's (D9).
    state.role === "guest" ? null : item("Settings", then(() => setMode({ kind: "settings" }))),
    item("Help", then(openHelp)),
    p ? item("Sign out", then(() => void signOut())) : null,
    updates.length ? h("hr", {}) : null,
    ...updates,
  );
}

/** The account row and, while open, its menu. */
export function accountMenu(): HTMLElement {
  const p = signedInPerson();
  const caret = icon(ChevronDown, 16);
  let row: HTMLElement;
  if (p) {
    const b = button([avatar(p), h("span", { class: "name" }, shownName(p)), caret], () => {
      clearWelcome();
      setOpen(!open);
    }, "account-row");
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", String(open));
    row = b;
  } else {
    const more = iconButton(ChevronDown, "Settings and updates", () => setOpen(!open), "account-more");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", String(open));
    row = h("div", { class: "account-row signed-out" }, button("Sign up / Sign in", () => { close(); startSignIn(); }, "btn sign-in"), more);
  }
  // A ready update marks the row, so it is seen without opening the menu.
  if (updateReady()) row.append(h("span", { class: "update-dot", role: "img", "aria-label": "Update ready" }));
  return h("div", { class: "account" }, welcomeLine(), open ? menu(p) : null, row);
}
