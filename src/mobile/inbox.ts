import { button, focusKeyed, h } from "../dom";
import type { PhoneInboxItem } from "../phoneInboxLogic";
import { canSwipe, choices, FILTERS, inboxGroups, isSwipe, rowTime, waitsOnYou, type InboxFilter, type InboxState } from "./inboxLogic";

export interface InboxActions {
  openItem(id: string): void;
  closeItem(): void;
  draft(text: string): void;
  inboxAction(action: string): void;
  /** Answer from the list, without opening the item. */
  rowAction(id: string, action: string): void;
  /** Take back an answer still on this phone: the open item's, or a row's. */
  withdrawInbox(id?: string): void;
  filterInbox(filter: InboxFilter): void;
  /** The chat an item came from, at its message. */
  openChat(project: string, message: string): void;
}

export interface InboxList {
  filter?: InboxFilter;
  /** What is on its way or was just answered, by item. */
  states?: readonly InboxState[];
  /** The projects whose chats this phone has. */
  projects?: readonly string[];
}

const NOTHING: Record<InboxFilter, string> = {
  all: "Nothing needs you right now.",
  needs: "Nothing needs you right now.",
  mentions: "No new mentions.",
  threads: "Nothing new in your threads.",
};

export function inboxView(items: readonly PhoneInboxItem[], s: InboxState, act: InboxActions, list: InboxList = {}): HTMLElement {
  return s.selected ? detail(s.selected, s, act, list) : rows(items, act, list);
}

function rows(items: readonly PhoneInboxItem[], act: InboxActions, { filter = "all", states = [] }: InboxList): HTMLElement {
  const needs = inboxGroups(items, "needs", states)[0]?.count ?? 0;
  const groups = inboxGroups(items, filter, states);
  return h("div", { class: "phone-inbox" },
    h("div", { class: "inbox-filters", role: "group", "aria-label": "Show" }, ...FILTERS.map((f) => {
      const b = button(f.id === "needs" && needs ? `${f.label} ${needs}` : f.label, () => act.filterInbox(f.id), f.id === filter ? "inbox-filter on" : "inbox-filter");
      b.setAttribute("aria-pressed", String(f.id === filter));
      return b;
    })),
    ...groups.map((g) => h("section", { class: g.title === "Needs you" ? "needs-you" : "" },
      h("h2", {}, g.count ? `${g.title} · ${g.count}` : g.title),
      h("ul", { class: "rows" }, ...g.items.map((i) => row(i, states.find((x) => x.selected?.id === i.id), act))))),
    groups.length ? null : h("p", { class: "inbox-none" }, NOTHING[filter]));
}

function row(i: PhoneInboxItem, s: InboxState | undefined, act: InboxActions): HTMLElement {
  // Only an answer shows on its row: opening an item and reading it says nothing here.
  const sending = !!s?.busy && !s.reading;
  const gone = !!s?.done && !i.actions.length;
  // Until the Mac has answered an open, it takes nothing else for this item from here.
  const opening = !!s?.busy && s.reading;
  const said = opening ? "Still opening this on the Mac…" : sending ? s!.notice : s?.done && (gone || i.settled) ? "Done" : s?.actionNotice ?? "";
  const open = button([
    h("span", { class: "row-meta" }, h("span", { class: "row-mark", "aria-hidden": "true" }, [...i.project.trim()][0]?.toUpperCase() ?? ""),
      h("span", { class: "row-where" }, [i.project, i.from].filter(Boolean).join(" · ")), i.at ? h("time", {}, rowTime(i.at)) : null),
    h("span", { class: "row-title" }, i.ask ?? i.title),
    i.line ? h("span", { class: "row-line" }, i.line) : null,
  ], () => act.openItem(i.id), "inbox-row") as HTMLButtonElement;
  // Answered, and off the Mac's list: there is nothing left to open.
  open.disabled = gone;
  const quick = sending ? [] : i.actions.filter((a) => a.quick);
  const buttons = quick.map((a, n) => button(a.label, () => act.rowAction(i.id, a.id), n || i.settled ? "row-other" : "row-answer"));
  if (opening) for (const b of buttons) b.disabled = true;
  if (waitsOnYou(i) && quick.length < 2 && !sending && !gone) buttons.push(button("Open", () => act.openItem(i.id), "row-other"));
  const el = h("li", { "data-inbox-item": i.id, class: i.settled || gone ? "settled" : "" }, open,
    said ? h("p", { class: "row-said", role: "status" }, said) : null,
    buttons.length ? h("div", { class: "row-answers" }, ...buttons) : null,
    sending && s!.phase === "queued" ? button("Don't send", () => act.withdrawInbox(i.id), "row-other") : null);
  if (canSwipe(i) && !s?.busy) swipeable(el, () => act.rowAction(i.id, "seen"));
  return el;
}

/** Opening it marks it read too, for whoever can't swipe. */
function swipeable(el: HTMLElement, away: () => void) {
  el.classList.add("swipes");
  let from: Touch | null = null;
  const to = (x: number) => { el.style.transform = x ? `translateX(${x}px)` : ""; };
  el.addEventListener("touchstart", (e) => { from = e.touches.length === 1 ? e.touches[0] : null; }, { passive: true });
  el.addEventListener("touchmove", (e) => { if (from) to(Math.min(0, e.touches[0].clientX - from.clientX)); }, { passive: true });
  el.addEventListener("touchcancel", () => { from = null; to(0); });
  el.addEventListener("touchend", (e) => {
    const t = e.changedTouches[0], was = from;
    from = null;
    to(0);
    if (!was || !isSwipe(t.clientX - was.clientX, t.clientY - was.clientY)) return;
    // The same touch must not also open the row it marked read.
    e.preventDefault();
    away();
  });
}

function detail(item: PhoneInboxItem, s: InboxState, act: InboxActions, { projects = [] }: InboxList): HTMLElement {
  const all = choices(item);
  const reply = all.find((a) => a.text);
  const box = focusKeyed(h("textarea", { rows: "2", "aria-label": "Comment", placeholder: waitsOnYou(item) ? "Or answer in your own words" : "Write a reply…" }), `phone-inbox-comment:${item.id}`);
  box.value = s.draft;
  box.disabled = s.busy && !s.reading;
  const answers = all.filter((a) => !a.text).map((a) => {
    const b = button([h("span", {}, a.label), a.recommended ? h("span", { class: "answer-note" }, "Recommended") : null], () => act.inboxAction(a.id),
      a.id === "read" ? "row-other" : a.recommended || a.id === "approve" ? "inbox-answer first" : "inbox-answer");
    b.disabled = s.busy;
    return b;
  });
  let send: HTMLButtonElement | null = null;
  if (reply) {
    send = button(reply.label, () => act.inboxAction(reply.id), "action");
    send.dataset.needsText = "true";
    send.disabled = s.busy || !s.draft.trim();
  }
  box.addEventListener("input", () => {
    act.draft(box.value);
    box.closest(".inbox-detail")?.querySelectorAll<HTMLButtonElement>("button[data-needs-text]").forEach((b) => { b.disabled = s.busy || !box.value.trim(); });
  });
  const from = item.chat && projects.includes(item.chat.project) ? item.chat : null;
  // The box keeps its place among these: `keepInboxEditor` leaves it mounted while they change.
  return h("article", { class: "inbox-detail", "data-inbox-item": item.id },
    h("h2", {}, item.ask ?? item.title), h("div", { class: "inbox-body" }, s.opened && all.some((a) => a.id === "read") && !reply ? "Waiting for the details from the Mac…" : item.body),
    h("div", { class: "inbox-actions" }, ...answers, from ? button("Open the chat it came from", () => act.openChat(from.project, from.message), "inbox-chat") : null),
    ...(reply ? [box, h("div", { class: "inbox-send" }, send)] : []),
    s.notice ? h("p", { class: "inbox-notice", role: "status" }, s.notice) : null,
    s.busy && s.phase === "queued" ? button("Don't send", () => act.withdrawInbox(), "inbox-back") : null,
  );
}

/** An open item's header: where it came from, which of its section it is, and the way back. */
export function inboxHead(items: readonly PhoneInboxItem[], item: PhoneInboxItem, act: Pick<InboxActions, "closeItem">): { back: HTMLElement; title: string; where: string } {
  const back = button("‹", act.closeItem, "inbox-back");
  back.setAttribute("aria-label", "Back to Inbox");
  const group = inboxGroups(items).find((g) => g.items.some((i) => i.id === item.id));
  const at = group?.items.findIndex((i) => i.id === item.id) ?? -1;
  return { back, title: item.from ?? item.section, where: [item.project, group && group.items.length > 1 ? `${at + 1} of ${group.items.length}` : ""].filter(Boolean).join(" · ") };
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
