// The phone app's frame: a title, where it is connected to, the current tab's page, and the tab bar.

import { button, h } from "../dom";
import { accountView, type Account, type Pending } from "./accountLogic";
import { emptyState, linkLine, TABS, type Link, type Tab } from "./shellLogic";

export interface ShellState {
  tab: Tab;
  link: Link;
  version: string | null;
  /** The camera is up behind the page, looking for the Mac's code. */
  scanning: boolean;
  /** Why the last pairing didn't happen. */
  pairError: string | null;
  /** Who is signed in; null until the app has read it. */
  account: Account | null;
  /** A sign-in or sign-out under way. */
  pending: Pending;
  /** Why the last sign-in or sign-out didn't happen. */
  accountError: string | null;
}

export interface ShellActions {
  go(tab: Tab): void;
  scan(): void;
  cancelScan(): void;
  unpair(): void;
  signIn(): void;
  signOut(): void;
}

export function shellView(s: ShellState, act: ShellActions): HTMLElement {
  if (s.scanning) return scanView(act);
  const title = TABS.find((t) => t.id === s.tab)!.label;
  return h(
    "div",
    { class: "phone" },
    h("header", { class: "phone-head" }, h("h1", {}, title), h("p", { class: `link ${s.link.kind}` }, linkLine(s.link))),
    h("main", { class: "phone-page" }, page(s, act)),
    h(
      "nav",
      { class: "tabs", "aria-label": "Tabs" },
      ...TABS.map((t) => {
        const b = button(t.label, () => act.go(t.id), t.id === s.tab ? "tab on" : "tab");
        if (t.id === s.tab) b.setAttribute("aria-current", "page");
        return b;
      }),
    ),
  );
}

/** Over the camera: the page is see-through but for a hint and Cancel. */
function scanView(act: ShellActions): HTMLElement {
  return h(
    "div",
    { class: "scan" },
    h("p", { class: "scan-hint" }, "Point the camera at the code on your Mac."),
    h("div", { class: "scan-frame", "aria-hidden": "true" }),
    button("Cancel", act.cancelScan, "scan-cancel"),
  );
}

function page(s: ShellState, act: ShellActions): HTMLElement {
  const empty = emptyState(s.tab, s.link);
  if (empty) return h("section", { class: "empty" }, h("h2", {}, empty.title), h("p", {}, empty.body));
  const unpaired = s.link.kind === "unpaired";
  return h(
    "section",
    { class: "settings" },
    h("h2", {}, "Your Mac"),
    h("p", {}, linkLine(s.link)),
    unpaired
      ? h("p", { class: "hint" }, "On your Mac, open Yoke, then Settings, Your phone, Pair iPhone, and scan the code it shows.")
      : null,
    s.pairError ? h("p", { class: "error", role: "alert" }, s.pairError) : null,
    unpaired ? button("Scan the code", act.scan, "action") : button("Unpair", act.unpair, "action"),
    ...accountSection(s, act),
    h("h2", {}, "This phone"),
    s.version ? h("p", { class: "version" }, `Yoke ${s.version}`) : null,
  );
}

function accountSection(s: ShellState, act: ShellActions): (HTMLElement | null)[] {
  const v = accountView(s.account, s.pending);
  let action: HTMLElement | null = null;
  if (v.action) {
    const b = button(v.action.label, v.action.does === "sign_in" ? act.signIn : act.signOut, "action");
    (b as HTMLButtonElement).disabled = v.action.busy;
    action = b;
  }
  return [
    h("h2", {}, "Your account"),
    ...v.lines.map((line) => h("p", { class: "account" }, line)),
    s.accountError ? h("p", { class: "error", role: "alert" }, s.accountError) : null,
    action,
  ];
}
