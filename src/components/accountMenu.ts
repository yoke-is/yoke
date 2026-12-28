// The sidebar's bottom row: who is signed in (or Sign up or log in), and a menu above it with
// Settings, Sign out and Yoke's version and updates.
import { Check, ChevronDown, ChevronRight, CloudOff, LogIn } from "lucide";
import { call, render, setMode, state } from "../app";
import { button, focusKeyed, h } from "../dom";
import { avatar } from "../photos";
import { openProfile, ownPhoto } from "../profile";
import { clearWelcome, openAccount, askSignOut, recheckSignIn, shownName, signedInPerson, signInUnchecked, startSignIn, welcomeLine, type Person } from "../signin";
import { icon, iconButton } from "./icons";
import { updateMenuItems, updateReady } from "./versionLabel";
import { menuFocusKey, menuKey } from "./menuFocus";
import { closeOnPressOutside } from "./pressOutside";
import { browserGuest } from "../platform";
import { guestWindow } from "../role";
import { dragCaptureOn, setDragCapture } from "../drag/capturePreference";
import { themeChoices } from "../theme";
import { askForNotifications, mayAskForNotifications } from "../web/attention";
import { cmdReturn, cmdReturnSends, setCmdReturnSends } from "../sendKey";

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
    const ctl = new AbortController();
    outside = ctl;
    closeOnPressOutside((t) => t instanceof Element && !!t.closest(".account"), () => {
      if (open && outside === ctl) setOpen(false, true);
    }, ctl.signal);
  }
  render();
  // Keyboard focus goes into the menu when it opens and back to the row when it closes.
  if (on && !was) document.querySelector<HTMLElement>(".account-menu .item")?.focus();
  else if (!on && was && inside) document.querySelector<HTMLElement>(".account button.account-row, .account .account-more")?.focus();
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

/** Close the menu without a redraw: while one is under way, or between tests. */
export function resetAccountMenu() {
  open = accountShown = false;
  outside?.abort();
  outside = null;
}

function item(label: string, onClick: () => void): HTMLButtonElement {
  const b = button(label, onClick, "item");
  b.setAttribute("role", "menuitem");
  return menuFocusKey(b, label);
}

/** An invited person has no Settings, so what they can switch is switched here, with the menu left open. */
function checkItem(label: string, key: string, on: boolean, set: (on: boolean) => void): HTMLButtonElement {
  const b = button([h("span", { class: "tick" }, on ? icon(Check, 14) : null), label], () => {
    set(!on);
    render();
  }, "item check-item");
  b.setAttribute("role", "menuitemcheckbox");
  b.setAttribute("aria-checked", String(on));
  return menuFocusKey(b, key);
}

function menu(p: Person | null): HTMLElement {
  const then = (go: () => void) => () => { close(); go(); };
  const head = p
    ? button([avatar(shownName(p), ownPhoto()), h("span", { class: "who" }, h("b", {}, shownName(p)), h("span", { class: "sub" }, p.org_name || p.email)), icon(ChevronRight, 16)], () => {
        accountShown = !accountShown;
        render();
      }, "item menu-head")
    : null;
  head?.setAttribute("aria-expanded", String(accountShown));
  if (head) menuFocusKey(head, "account");
  const updates = updateMenuItems(close);
  const el = h(
    "div",
    { class: "account-menu", role: "menu", "aria-label": "Account" },
    head,
    p && accountShown
      ? h(
          "div",
          { class: "account-actions" },
          browserGuest
            ? item("Forget this browser's projects", then(() => void call("web_forget")))
            : item("Remove this Mac", then(() => openAccount("remove", p.user_id))),
          item("Delete account", then(() => openAccount("delete", p.user_id))),
        )
      : null,
    p ? item("Edit profile", then(openProfile)) : null,
    // Settings (bots, tool paths) are the host's (D9).
    guestWindow() ? checkItem(`Send messages with ${cmdReturn()}`, "send-key", cmdReturnSends(), setCmdReturnSends) : item("Settings", then(() => setMode({ kind: "settings" }))),
    guestWindow() ? h("div", { class: "menu-theme" }, h("span", {}, "Theme"), themeChoices()) : null,
    // The web app has no drag to capture.
    guestWindow() && !browserGuest ? checkItem("Drag to capture", "drag-capture", dragCaptureOn(), setDragCapture) : null,
    // The browser's banners need the person's yes, which the browser asks only from a click.
    browserGuest && mayAskForNotifications() ? item("Turn on notifications", then(() => void askForNotifications().then(render))) : null,
    p ? item("Sign out", then(() => void (browserGuest ? call("auth_sign_out") : askSignOut(p.user_id)))) : null,
    updates.length ? h("hr", { role: "separator" }) : null,
    ...updates,
  );
  el.addEventListener("keydown", arrows);
  return menuKey(el);
}

/** The account row and, while open, its menu. */
export function accountMenu(): HTMLElement {
  const p = signedInPerson();
  // Asked for while signed out too, which drops the last person's, so the next sign-in reads it
  // afresh. Reading it is also how the app learns the address it shares with people invited.
  const photo = ownPhoto();
  const caret = icon(ChevronDown, 16);
  // The web app has no version or updates, so signed out there can be nothing to choose from:
  // then there is no caret, and a menu open until now closes.
  const empty = !p && browserGuest && state.role === "guest" && !mayAskForNotifications();
  if (empty) {
    // What had focus there goes with it, so the redraw (dom.ts keepingFocus) hands focus to the sign-in button.
    const had = document.activeElement;
    if (had instanceof HTMLElement && had.closest(".account-menu, .account-more")) had.dataset.focusFallback = "account-sign-in";
    resetAccountMenu();
  }
  let row: HTMLElement;
  if (p) {
    const b = focusKeyed(button([avatar(shownName(p), photo), h("span", { class: "name" }, shownName(p)), caret], () => {
      clearWelcome();
      setOpen(!open);
    }, "account-row"), "account-sign-in");
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", String(open));
    row = b;
  } else {
    const more = empty ? null : iconButton(ChevronDown, browserGuest ? "More" : "Settings and updates", () => setOpen(!open), "account-more");
    more?.setAttribute("aria-haspopup", "menu");
    more?.setAttribute("aria-expanded", String(open));
    // The saved sign-in couldn't be checked: it may well still work, so this doesn't offer a new one.
    const main = signInUnchecked()
      ? withTitle(button([icon(CloudOff), h("span", { class: "label" }, "Couldn't reach sign-in")], () => { close(); void recheckSignIn(); }, "btn sign-in-unchecked"), "Try again")
      : focusKeyed(button([icon(LogIn), h("span", { class: "label" }, "Sign up or log in")], () => { close(); startSignIn(); }, "btn sign-in"), "account-sign-in");
    row = h("div", { class: "account-row signed-out" }, main, more);
  }
  // A ready update marks the row, so it is seen without opening the menu.
  if (updateReady()) row.append(h("span", { class: "update-dot", role: "img", "aria-label": "Update ready" }));
  return h("div", { class: "account" }, welcomeLine(), open ? menu(p) : null, row);
}

function withTitle(el: HTMLElement, title: string): HTMLElement {
  el.title = title;
  return el;
}
