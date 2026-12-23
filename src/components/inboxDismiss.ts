/** Dismiss on an Inbox item, the Undo offered right after, and the list to put items back from. */
import { button, focusKeyed, h } from "../dom";
import { dismiss, dismissNotice, putBack } from "../inboxDismissed";
import type { DismissItem } from "../inboxDismissLogic";

/** Dismiss at a row's right: shown while the pointer or the keyboard is on the row. */
export function dismissButton(item: DismissItem): HTMLButtonElement {
  const b = focusKeyed(button("Dismiss", () => dismissItem(item), "link inbox-dismiss"), `inbox-dismiss ${item.key}`);
  b.setAttribute("aria-label", `Dismiss ${item.title}`);
  b.title = "Hide this from your Inbox. Nothing is answered or changed.";
  return b;
}

/** Dismiss `item` and move to its Undo: the row that had focus is gone. */
export function dismissItem(item: DismissItem) {
  dismiss(item);
  queueMicrotask(() => document.querySelector<HTMLButtonElement>(".inbox-dismissed-note button")?.focus({ preventScroll: true }));
}

/** Put `item` back, and move to `next` or its row, else, when a filter or a closed section hides that,
 *  to the search. */
function restore(item: DismissItem, next?: string) {
  putBack(item);
  queueMicrotask(() => {
    const at = (key: string) => document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    for (const el of [next && at(next), at(`inbox-dismiss ${item.key}`), document.querySelector<HTMLElement>(".inbox-search")]) {
      if (!el) continue;
      el.focus();
      if (document.activeElement === el) return;
    }
  });
}

/** The note after a dismissal, kept while it says the same so it is announced once. */
let note: { from: string; el: HTMLElement } | null = null;

export function dismissedNote(): HTMLElement | null {
  const { latest, problem } = dismissNotice();
  if (!latest && !problem) return (note = null);
  const from = JSON.stringify([latest?.key, latest?.title, problem]);
  if (note?.from === from) return note.el;
  const undo = latest ? focusKeyed(button("Undo", () => restore(latest), "link"), "inbox-dismiss-undo") : null;
  const el = h("p", { class: "inbox-dismissed-note", role: "status" }, problem || `Dismissed “${latest!.title}”.`, undo ? " " : null, undo);
  note = { from, el };
  return el;
}

let listOpen = false;

/** What is dismissed and still waiting, each with Put back; null when there is none. */
export function dismissedSection(items: readonly DismissItem[]): HTMLElement | null {
  if (!items.length) return null;
  const list = h("ul", { class: "inbox-items" }, ...items.map((item, n) => {
    const next = items[n + 1] ?? items[n - 1];
    const back = focusKeyed(button("Put back", () => restore(item, next && `inbox-put-back ${next.key}`), "link inbox-put-back"), `inbox-put-back ${item.key}`);
    back.setAttribute("aria-label", `Put back ${item.title}`);
    return h("li", { class: "inbox-dismissed-row" }, h("span", { class: "inbox-project" }, item.where), h("span", { class: "inbox-text" }, item.title), back);
  }));
  list.hidden = !listOpen;
  const toggle = focusKeyed(button(["Dismissed", " ", h("span", { class: "inbox-count" }, String(items.length))], () => {
    listOpen = !listOpen;
    list.hidden = !listOpen;
    toggle.setAttribute("aria-expanded", String(listOpen));
  }, "needs-toggle inbox-dismissed-toggle"), "inbox-dismissed-toggle");
  toggle.setAttribute("aria-expanded", String(listOpen));
  return h("section", { class: "inbox-section inbox-dismissed", "aria-label": "Dismissed" }, h("h2", {}, toggle), list);
}
