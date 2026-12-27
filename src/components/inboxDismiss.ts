/** Dismiss on an Inbox item, the Undo offered right after, and the list to put items back from. */
import { render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { HOST_ONLY } from "../imessageLogic";
import { dismiss, dismissNotice, INBOX, named, putBack } from "../inboxDismissed";
import type { DismissItem } from "../inboxDismissLogic";

/** `HOST_ONLY` where the words of `shown` are drawn, when only the host sees one of them. */
const privateMark = (shown: readonly DismissItem[]): Record<string, string> => (shown.some((i) => i.hostOnly) ? { [HOST_ONLY]: "" } : {});

/** What each Dismiss button dismisses. */
const items = new WeakMap<Element, DismissItem>();

/** Dismiss on a row in `at`. In the Inbox it shows at the row's right while the pointer or the keyboard is on it. */
export function dismissButton(item: DismissItem, at = INBOX): HTMLButtonElement {
  const b = focusKeyed(button("Dismiss", () => dismissItems([item], at), "link inbox-dismiss"), `inbox-dismiss ${item.key}`);
  b.setAttribute("aria-label", `Dismiss ${item.title}`);
  b.title = "Hide this from your Inbox. Nothing is answered or changed.";
  items.set(b, item);
  return b;
}

/** Dismiss all: every item `sections` list, each once, and none that a filter leaves out. */
export function dismissAllButton(sections: readonly HTMLElement[], filtered: boolean): HTMLButtonElement {
  const all = new Map<string, DismissItem>();
  for (const s of sections) for (const b of s.querySelectorAll(".inbox-dismiss")) {
    const item = items.get(b);
    if (item) all.set(item.key, item);
  }
  const b = button(filtered ? "Dismiss all shown" : "Dismiss all", () => dismissItems([...all.values()]), "link");
  b.title = "Hide every item listed here. Nothing is answered or changed.";
  b.disabled = !all.size;
  return b;
}

/** Dismiss `gone` and move to the Undo: the row or button that had focus is gone. */
export function dismissItems(gone: readonly DismissItem[], at = INBOX) {
  dismiss(gone, at);
  queueMicrotask(() => document.querySelector<HTMLButtonElement>(".inbox-dismissed-note button")?.focus({ preventScroll: true }));
}

/** Put `back` in the Inbox, and move to `next` or the first one's row, else, when a filter or a closed
 *  section hides that, to the search. */
async function restore(back: readonly DismissItem[], next?: string) {
  // Nothing is left to undo: only the note goes.
  if (!back.length) return render();
  await putBack(back);
  queueMicrotask(() => {
    const at = (key: string) => document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    for (const el of [next && at(next), at(`inbox-dismiss ${back[0].key}`), document.querySelector<HTMLElement>(".inbox-search")]) {
      if (!el) continue;
      el.focus();
      if (document.activeElement === el) return;
    }
  });
}

/** The note after a dismissal, kept while it says the same so it is announced once. */
let note: { from: string; el: HTMLElement } | null = null;

export function dismissedNote(at = INBOX): HTMLElement | null {
  const { problem, back, undo: last } = dismissNotice(at);
  if (!back.length && !problem) return null;
  const from = JSON.stringify([at, back.map((i) => [i.key, i.title, !!i.hostOnly]), problem]);
  if (note?.from === from) return note.el;
  const undo = back.length ? focusKeyed(button(last ? "Undo" : "Put back", () => void restore(dismissNotice(at).back), "link"), "inbox-dismiss-undo") : null;
  const el = h("p", { class: "inbox-dismissed-note", role: "status", ...privateMark(back) }, [problem, last && back.length ? `Dismissed ${named(back)}.` : ""].filter(Boolean).join(" "), undo ? " " : null, undo);
  note = { from, el };
  return el;
}

const SHOW_KEY = "yoke.inbox.showDismissed";
/** Whether the Inbox lists what was dismissed too: read from storage once, then kept here, so it works
 *  even when storage doesn't. */
let showing: boolean | null = null;

export function showsDismissed(): boolean {
  if (showing !== null) return showing;
  try {
    return (showing = localStorage.getItem(SHOW_KEY) === "true");
  } catch {
    return (showing = false);
  }
}

/** The dropdown that picks what the Inbox lists. */
export function dismissedPicker(): HTMLSelectElement {
  const pick = h("select", { class: "inbox-filter-dismissed", "aria-label": "Show", title: "Unread is everything here you haven't dismissed" },
    h("option", { value: "" }, "Unread"),
    h("option", { value: "dismissed" }, "Unread and dismissed")) as HTMLSelectElement;
  pick.value = showsDismissed() ? "dismissed" : "";
  pick.addEventListener("change", () => {
    showing = pick.value === "dismissed";
    try {
      localStorage.setItem(SHOW_KEY, String(showing));
    } catch {
      // Kept for this window only.
    }
    render();
  });
  return pick;
}

/** What is off the list and still waiting, each with Put back; null when there is none. */
export function dismissedSection(gone: readonly DismissItem[]): HTMLElement | null {
  if (!gone.length) return null;
  return h("section", { class: "inbox-section inbox-dismissed", "aria-label": "Dismissed" },
    h("h2", {}, "Dismissed", h("span", { class: "inbox-count" }, String(gone.length))),
    h("ul", { class: "inbox-items" }, ...gone.map((item, n) => {
      const next = gone[n + 1] ?? gone[n - 1];
      const back = focusKeyed(button("Put back", () => void restore([item], next && `inbox-put-back ${next.key}`), "link inbox-put-back"), `inbox-put-back ${item.key}`);
      back.setAttribute("aria-label", `Put back ${item.title}`);
      return h("li", { class: "inbox-dismissed-row", ...privateMark([item]) },
        h("span", { class: "inbox-project" }, item.where),
        h("span", { class: "inbox-text" }, item.title, item.why ? h("span", { class: "inbox-dismissed-why" }, item.why) : null),
        back);
    })));
}
