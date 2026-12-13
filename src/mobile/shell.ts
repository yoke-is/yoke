// The phone app's frame: a title, where it is connected to, the current tab's page, and the tab bar.

import { button, h } from "../dom";
import { emptyState, linkLine, TABS, type Link, type Tab } from "./shellLogic";

export interface ShellState {
  tab: Tab;
  link: Link;
  version: string | null;
}

export function shellView(s: ShellState, go: (tab: Tab) => void): HTMLElement {
  const title = TABS.find((t) => t.id === s.tab)!.label;
  return h(
    "div",
    { class: "phone" },
    h("header", { class: "phone-head" }, h("h1", {}, title), h("p", { class: `link ${s.link.kind}` }, linkLine(s.link))),
    h("main", { class: "phone-page" }, page(s)),
    h(
      "nav",
      { class: "tabs", "aria-label": "Tabs" },
      ...TABS.map((t) => {
        const b = button(t.label, () => go(t.id), t.id === s.tab ? "tab on" : "tab");
        if (t.id === s.tab) b.setAttribute("aria-current", "page");
        return b;
      }),
    ),
  );
}

function page(s: ShellState): HTMLElement {
  const empty = emptyState(s.tab, s.link);
  if (empty) return h("section", { class: "empty" }, h("h2", {}, empty.title), h("p", {}, empty.body));
  return h(
    "section",
    { class: "settings" },
    h("h2", {}, "This phone"),
    h("p", {}, linkLine(s.link)),
    s.version ? h("p", { class: "version" }, `Yoke ${s.version}`) : null,
  );
}
