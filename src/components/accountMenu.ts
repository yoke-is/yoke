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

/** `byPointer`: a press outside closed it, and the press puts focus where it landed. */
function setOpen(on: boolean, byPointer = false) {
  const was = open;
  const inside = !byPointer && !!document.activeElement?.closest(".account");
  open = on;
  accountShown = false;
  outside?.abort();
  outside = null;
  if (on) {
    // A press anywhere outside the menu and its row closes it.
    outside = new AbortController();
    document.addEventListener("pointerdown", (e) => {
      if (!(e.target instanceof Element && e.target.closest(".account"))) setOpen(false, true);
    }, { capture: true, signal: outside.signal });
  }
  render();
  // Keyboard focus goes into the menu when it opens and back to the row when it closes.
  if (on && !was) document.querySelector<HTMLElement>(".account-menu .item")?.focus();
  else if (!on && was && inside) document.querySelector<HTMLElement>(".account button.account-row, .account .account-more")?.focus();
}

/** After a render rebuilds the open menu, put focus back on the item that had it, so the
 *  arrow keys keep working. Called while the old menu is still in the page. */
function keepFocus() {
  const old = document.activeElement?.closest(".account-menu");
  if (!old) return;
  const at = [...old.querySelectorAll(".item")].indexOf(document.activeElement as Element);
  queueMicrotask(() => document.querySelectorAll<HTMLElement>(".account-menu .item")[at]?.focus());
}

/** Up and Down move between the menu's items, wrapping at the ends. */
function arrows(e: KeyboardEvent) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(".item")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const down = e.key === "ArrowDown";
  const next = at < 0 ? (down ? 0 : items.length - 1) : (at + (down ? 1 : items.length - 1)) % items.length;
  items[next]?.focus();
  e.preventDefault();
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
  const first = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(shownName(p))[Symbol.iterator]().next().value?.segment;
  return h("span", { class: "avatar", "aria-hidden": "true" }, (first ?? "?").toUpperCase());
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
  keepFocus();
  const updates = updateMenuItems(close);
  const el = h(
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
    updates.length ? h("hr", { role: "separator" }) : null,
    ...updates,
  );
  el.addEventListener("keydown", arrows);
  return el;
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
