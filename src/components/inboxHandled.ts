/** What the person, or Yoke, marked handled in the Inbox: the Undo offered right after, and the list
 *  to put items back from. */
import { button, focusKeyed, h } from "../dom";

export interface Handled {
  key: string;
  title: string;
  /** Its project, as the person reads it. */
  where: string;
  /** Why Yoke marked it handled on its own. */
  why?: string;
  /** The person approved it. That was sent, so putting it back only lists it again. */
  approved?: true;
  /** When it was marked handled, when that is known. */
  at?: number;
  putBack: () => void | Promise<void>;
}

/** The item marked handled last, while its Undo is offered. */
let latest: string | null = null;

/** Offer Undo for `key`, once it is marked handled, and move to it: the row that had focus is gone. */
export function offerUndo(key: string) {
  latest = key;
  queueMicrotask(focusHandledNote);
}

/** Move to the note's button, unless a card is open over it. */
export function focusHandledNote() {
  if (!document.querySelector("[aria-modal='true']")) document.querySelector<HTMLButtonElement>(".inbox-handled-note button")?.focus({ preventScroll: true });
}

/** The Undo ends once the person leaves the Inbox; Handled still lists the item. */
export function endHandledNote() {
  latest = null;
}

/** Put `item` back, and move to `next`, else its row, else the search when a filter or a closed
 *  section hides that. */
async function restore(item: Handled, next?: string) {
  if (latest === item.key) latest = null;
  await item.putBack();
  queueMicrotask(() => {
    const at = (key: string) => document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    for (const el of [next && at(next), at(`inbox-handle ${item.key}`), document.querySelector<HTMLElement>(".inbox-search")]) {
      if (!el) continue;
      el.focus();
      if (document.activeElement === el) return;
    }
  });
}

/** The note on screen, kept while it says the same so it is announced once. */
let note: { from: string; el: HTMLElement } | null = null;

/** The note after Mark handled or Approve; null once the item is no longer among `items`. */
export function handledNote(items: readonly Handled[]): HTMLElement | null {
  const item = items.find((i) => i.key === latest);
  if (!item) return (note = null);
  const from = JSON.stringify([item.key, item.title]);
  if (note?.from === from) return note.el;
  const undo = focusKeyed(button(item.approved ? "Put back" : "Undo", () => void restore(item), "link"), "inbox-handled-undo");
  undo.setAttribute("aria-label", `${item.approved ? "Put back" : "Undo"}: ${item.title}`);
  const el = h("p", { class: "inbox-handled-note", role: "status" }, item.approved ? `Approved “${item.title}”, so it left the list. ` : `Marked “${item.title}” handled. `, undo);
  note = { from, el };
  return el;
}

let listOpen = false;

/** What is handled, latest first, each with Put back; null when there is none. */
export function handledSection(items: readonly Handled[]): HTMLElement | null {
  if (!items.length) return null;
  const sorted = [...items].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const list = h("ul", { class: "inbox-items" }, ...sorted.map((item, n) => {
    const next = sorted[n + 1] ?? sorted[n - 1];
    const back = focusKeyed(button("Put back", () => void restore(item, next && `inbox-handled-back ${next.key}`), "link inbox-handled-back"), `inbox-handled-back ${item.key}`);
    back.setAttribute("aria-label", `Put back ${item.title}`);
    return h("li", { class: "inbox-handled-row" },
      h("span", { class: "inbox-project" }, item.where),
      h("span", { class: "inbox-handled-about" }, item.title, item.why ? h("span", { class: "hands-settled" }, `Yoke marked this handled: ${item.why}`) : item.approved ? h("span", { class: "hands-settled" }, "You approved this") : null),
      back);
  }));
  list.hidden = !listOpen;
  const toggle = focusKeyed(button(["Handled", " ", h("span", { class: "inbox-count" }, String(items.length))], () => {
    listOpen = !listOpen;
    list.hidden = !listOpen;
    toggle.setAttribute("aria-expanded", String(listOpen));
  }, "needs-toggle inbox-handled-toggle"), "inbox-handled-toggle");
  toggle.setAttribute("aria-expanded", String(listOpen));
  return h("section", { class: "inbox-section inbox-handled", "aria-label": "Handled" }, h("h2", {}, toggle), list);
}
