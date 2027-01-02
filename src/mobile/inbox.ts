import { button, focusKeyed, h } from "../dom";
import type { PhoneInboxItem } from "../phoneInboxLogic";
import type { InboxState } from "./inboxLogic";

export interface InboxActions {
  openItem(id: string): void;
  closeItem(): void;
  draft(text: string): void;
  inboxAction(action: string): void;
  withdrawInbox(): void;
}

export function inboxView(items: readonly PhoneInboxItem[], s: InboxState, act: InboxActions): HTMLElement {
  items = items.filter((i) => i.listed !== false);
  const item = s.selected;
  if (!item) return h("div", { class: "phone-inbox" }, ...[...new Set(items.map((i) => i.section))].map((section) => h(
    "section", {}, h("h2", {}, section), h("ul", { class: "rows" },
      ...items.filter((i) => i.section === section).map((i) => h("li", { "data-inbox-item": i.id },
        button([h("span", { class: "row-title" }, i.title), h("span", { class: "row-detail" }, i.project)], () => act.openItem(i.id), "inbox-row"))),
    ),
  )));
  const back = button("Back to Inbox", act.closeItem, "inbox-back");
  const box = focusKeyed(h("textarea", { rows: "4", "aria-label": "Comment", placeholder: "Write a comment…" }), `phone-inbox-comment:${item.id}`);
  box.value = s.draft;
  box.disabled = s.busy && !s.reading;
  const actions = item.actions.filter((a) => !["open", "close", "seen", "keep"].includes(a.id)).map((a) => {
    const b = button(a.label, () => act.inboxAction(a.id), "action");
    if (a.text) b.dataset.needsText = "true";
    b.disabled = s.busy || (!!a.text && !s.draft.trim());
    return b;
  });
  box.addEventListener("input", () => {
    act.draft(box.value);
    box.closest(".inbox-detail")?.querySelectorAll<HTMLButtonElement>("button[data-needs-text]").forEach((b) => { b.disabled = s.busy || !box.value.trim(); });
  });
  return h("article", { class: "inbox-detail", "data-inbox-item": item.id }, back, h("p", { class: "row-detail" }, `${item.project} · ${item.section}`),
    h("h2", {}, item.title), h("div", { class: "inbox-body" }, s.opened && item.actions.some((a) => a.id === "read") && !item.actions.some((a) => a.text) ? "Waiting for the details from the Mac…" : item.body),
    ...(item.actions.some((a) => a.text) ? [box] : []),
    h("div", { class: "inbox-actions" }, ...actions),
    s.notice ? h("p", { class: "inbox-notice", role: "status" }, s.notice) : null,
    s.busy && s.phase === "queued" ? button("Don't send", act.withdrawInbox, "inbox-back") : null,
  );
}

/** A changing conversation keeps its editor mounted: replacing and refocusing a
 * textarea interrupts the iPhone keyboard's composition even when its text survives. */
export function keepInboxEditor(page: Element, next: Element): boolean {
  const current = page.querySelector<HTMLElement>(".inbox-detail");
  const updated = next.querySelector<HTMLElement>(".inbox-detail");
  const box = current?.querySelector("textarea");
  const nextBox = updated?.querySelector("textarea");
  if (!current || !updated || !box || !nextBox || current.dataset.inboxItem !== updated.dataset.inboxItem) return false;
  const before = [...current.children], after = [...updated.children];
  if (before.indexOf(box) !== after.indexOf(nextBox)) return false;
  box.disabled = nextBox.disabled;
  if (box.value !== nextBox.value) box.value = nextBox.value;
  after.forEach((node, index) => {
    if (node === nextBox) return;
    const old = before[index];
    if (!old) current.append(node);
    else if (old.outerHTML !== node.outerHTML) old.replaceWith(node);
  });
  before.slice(after.length).forEach((node) => node.remove());
  return true;
}
